import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { IMessageAcpToolCall } from '@/common/chat/chatLib';
import { ChildRecordsProvider } from '@/renderer/pages/conversation/Messages/acp/SubagentProgress';
import MessageToolGroupSummary from '@/renderer/pages/conversation/Messages/components/MessageToolGroupSummary';
import type { ChildRecordsTransport, HostReply } from '@/renderer/services/runtime/ChildRecords';
import { discoveryFor, hostReply, trace, type Wire } from '../../../fixtures/studio-93-s3';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en-US' },
    t: (key: string, args?: Record<string, unknown>) =>
      args
        ? `${key}(${Object.entries(args)
            .map(([name, value]) => `${name}=${String(value)}`)
            .join(',')})`
        : key,
  }),
}));
vi.mock('@/common', () => ({ ipcBridge: { database: { getConversationMessage: { invoke: vi.fn() } } } }));
vi.mock('@/renderer/components/media/LocalImageView', () => ({ default: () => null }));
vi.mock('@arco-design/web-react', async () => ({
  ...(await vi.importActual<typeof import('@arco-design/web-react')>('@arco-design/web-react')),
  Message: { useMessage: () => [{ success: vi.fn(), error: vi.fn() }, null] },
}));

const EPOCH = 'bb91de8c2a574845aefc7348cd6cf1ea';
const NEW_EPOCH = '21b911dd903b4a0581ac4abe714ecb2f';

const pageEvents = (index: number): Wire[] =>
  (trace('events-two-children').frames[index].wire.body as { data: { result: { events: Wire[] } } }).data.result
    .events as Wire[];
/** `events-two-children`: sub-a through seq 4 (one text) and sub-b through seq 6 (a text and tool t9). */
const EVENTS: Record<string, Wire[]> = {
  'sub-a': [...pageEvents(5), ...pageEvents(11)],
  'sub-b': [...pageEvents(17), ...pageEvents(23), ...pageEvents(29)],
};
const ROWS = [
  { id: 'sub-a', parentToolCallId: 'call-1', profile: 'worker', state: 'running', end: null, seq: 4, lowSeq: 1 },
  { id: 'sub-b', parentToolCallId: null, profile: 'worker', state: 'running', end: null, seq: 6, lowSeq: 1 },
];

const ok = (result: unknown): HostReply => ({ kind: 'success', data: { result } });

/**
 * A Host that answers discovery, the ACK, the list and every child read at once;
 * `failReads` answers the first reads instead.
 */
function host(
  options: {
    discovery?: Wire;
    epoch?: string;
    rows?: unknown[];
    events?: Record<string, Wire[]>;
    failReads?: HostReply[];
  } = {}
) {
  const epoch = options.epoch ?? EPOCH;
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const calls: string[] = [];
  const reads: string[] = [];
  const failures = [...(options.failReads ?? [])];
  let discoveries = 0;
  const restamp = (events: Wire[]): Wire[] =>
    events.map((event) => ({ ...event, data: { ...(event.data as Record<string, unknown>), epoch } }));
  const transport: ChildRecordsTransport = {
    discover: async () => {
      discoveries += 1;
      return hostReply(options.discovery ?? discoveryFor());
    },
    call: async (_conversationId, body) => {
      calls.push(body.method);
      if (body.method.endsWith('/children/list')) {
        return ok({ epoch, children: options.rows ?? ROWS, nextPage: null, childApprovals: true, notice: null });
      }
      reads.push(String(body.payload.childId));
      const failure = failures.shift();
      if (failure) return failure;
      const events =
        body.payload.afterSeq === undefined
          ? restamp((options.events ?? EVENTS)[String(body.payload.childId)] ?? [])
          : [];
      const last = (options.events ?? EVENTS)[String(body.payload.childId)]?.length ?? 0;
      return ok({ epoch, events, nextSeq: last + 1, lowSeq: 1, gap: false, hasMore: false });
    },
    send: (name, data) => {
      if (name === 'conversation.subscribeAcpExtensions') {
        queueMicrotask(() =>
          listeners
            .get('conversation.acpExtensionsSubscribed')
            ?.forEach((listener) => listener({ ...(data as object), relaySeq: 0 }))
        );
      }
      return true;
    },
    listen: (name, listener) => {
      const set = listeners.get(name) ?? new Set();
      set.add(listener);
      listeners.set(name, set);
      return () => set.delete(listener);
    },
  };
  return { transport, calls, reads, discoveries: () => discoveries };
}

const card = (id: string, meta: Record<string, unknown>, title = 'agent'): IMessageAcpToolCall =>
  ({
    id,
    type: 'acp_tool_call',
    conversation_id: 'c-17',
    msg_id: id,
    content: {
      session_id: 's-42',
      _meta: meta,
      update: {
        sessionUpdate: 'tool_call_update',
        tool_call_id: id,
        title,
        kind: 'execute',
        status: 'completed',
        content: [],
      },
    },
  }) as IMessageAcpToolCall;
const progress = (...ids: string[]) => ({
  version: 1,
  children: ids.map((id) => ({ id, profile: 'worker', state: 'running' })),
});
const parentCard = (
  id = 'call-1',
  ids = ['sub-a'],
  child: Record<string, unknown> = { id: 'sub-a', epoch: EPOCH, seq: 1, event: 'state' }
) => card(id, { 'aelix/subagents': progress(...ids), 'aelix/child': child });
const childCard = card(
  'aelix-child:sub-b',
  { 'aelix/child': { id: 'sub-b', epoch: EPOCH, seq: 1, event: 'state' } },
  'agent worker'
);

const showName = /^acp\.subagents\.records\.show/;
const itemOf = (id: string): HTMLElement =>
  screen.getAllByRole('listitem').find((element) => element.getAttribute('data-subagent-id') === id)!;
const itemsOf = (id: string): HTMLElement[] =>
  screen.getAllByRole('listitem').filter((element) => element.getAttribute('data-subagent-id') === id);

function renderChat(messages: IMessageAcpToolCall[], transport: ChildRecordsTransport, enabled = true) {
  return render(
    <ChildRecordsProvider conversationId='c-17' enabled={enabled} transport={transport}>
      <MessageToolGroupSummary messages={messages} />
    </ChildRecordsProvider>
  );
}

describe('S3 child records panel', () => {
  it('reads and shows only the records a user opens, one child at a time', async () => {
    const live = host();
    renderChat([parentCard(), childCard], live.transport);
    await waitFor(() => expect(screen.getAllByRole('button', { name: showName })).toHaveLength(2));
    expect(live.reads).toEqual([]);
    fireEvent.click(within(itemOf('sub-a')).getByRole('button', { name: showName }));
    expect(within(itemOf('sub-a')).getByText('acp.subagents.records.loading')).toBeInTheDocument();
    expect(await within(itemOf('sub-a')).findByText('Fixture progress A')).toBeInTheDocument();
    expect(live.reads).toEqual(['sub-a']);
    expect(screen.queryByText('Fixture progress B')).not.toBeInTheDocument();
    fireEvent.click(within(itemOf('sub-b')).getByRole('button', { name: showName }));
    const records = within(itemOf('sub-b'));
    expect(await records.findByText('Fixture progress B')).toBeInTheDocument();
    expect(live.reads).toEqual(['sub-a', 'sub-b']);
    expect(
      records.getByText('acp.subagents.records.tool(name=write,status=acp.subagents.records.toolStatus.ok)')
    ).toBeInTheDocument();
    expect(within(itemOf('sub-a')).queryByText(/records\.tool\(/)).not.toBeInTheDocument();
  });

  it('shows the state changes once each, in seq order', async () => {
    renderChat([parentCard()], host().transport);
    fireEvent.click(await screen.findByRole('button', { name: showName }));
    await within(itemOf('sub-a')).findByText('Fixture progress A');
    const kinds = within(itemOf('sub-a'))
      .getAllByRole('listitem')
      .map((element) => element.getAttribute('data-record-kind'));
    expect(kinds).toEqual(['state', 'state', 'text']);
    expect(screen.getByText('acp.subagents.records.state(state=acp.subagents.states.running)')).toBeInTheDocument();
  });

  it('collapses a child again without touching its sibling', async () => {
    renderChat([parentCard(), childCard], host().transport);
    await waitFor(() => expect(screen.getAllByRole('button', { name: showName })).toHaveLength(2));
    fireEvent.click(within(itemOf('sub-a')).getByRole('button', { name: showName }));
    fireEvent.click(within(itemOf('sub-b')).getByRole('button', { name: showName }));
    await screen.findByText('Fixture progress A');
    await screen.findByText('Fixture progress B');
    const hide = within(itemOf('sub-a')).getByRole('button', { name: /^acp\.subagents\.records\.hide/ });
    expect(hide).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(hide);
    expect(screen.queryByText('Fixture progress A')).not.toBeInTheDocument();
    expect(screen.getByText('Fixture progress B')).toBeInTheDocument();
  });

  it('keeps a child on the card that launched it, not on another card listing the same ID', async () => {
    renderChat(
      [parentCard(), parentCard('call-2', ['sub-a'], { id: 'sub-a', epoch: EPOCH, seq: 1, event: 'state' })],
      host().transport
    );
    await screen.findByRole('button', { name: showName });
    const [onFirst, onSecond] = itemsOf('sub-a');
    expect(within(onFirst).getByRole('button', { name: showName })).toBeInTheDocument();
    expect(within(onSecond).queryByRole('button', { name: showName })).not.toBeInTheDocument();
  });

  it('keeps a saved card of a replaced worker apart from the new child with the same ID', async () => {
    const saved = parentCard('call-1', ['sub-a'], {
      id: 'sub-a',
      epoch: EPOCH,
      seq: 5,
      event: 'state',
      end: 'stopped',
      closedBy: 'adapter',
    });
    renderChat([saved], host({ epoch: NEW_EPOCH, rows: [ROWS[0]] }).transport);
    await screen.findByRole('button', { name: showName });
    const [savedRow, liveRow] = itemsOf('sub-a');
    expect(within(savedRow).queryByRole('button', { name: showName })).not.toBeInTheDocument();
    expect(within(liveRow).getByRole('button', { name: showName })).toBeInTheDocument();
    expect(document.querySelector('[data-card-last-confirmed]')).toHaveTextContent(
      'acp.subagents.records.lastConfirmed'
    );
  });

  it('shows a read that cannot complete and reads it again on retry', async () => {
    const live = host({ failReads: [{ kind: 'failure', status: 400, code: 'EXT_INVALID' }] });
    renderChat([parentCard()], live.transport);
    fireEvent.click(await screen.findByRole('button', { name: showName }));
    expect(await within(itemOf('sub-a')).findByText('acp.subagents.records.failed')).toBeInTheDocument();
    expect(screen.queryByText('Fixture progress A')).not.toBeInTheDocument();
    fireEvent.click(within(itemOf('sub-a')).getByRole('button', { name: 'acp.subagents.records.retry' }));
    expect(await within(itemOf('sub-a')).findByText('Fixture progress A')).toBeInTheDocument();
    expect(screen.queryByText('acp.subagents.records.failed')).not.toBeInTheDocument();
    expect(live.reads).toEqual(['sub-a', 'sub-a']);
  });

  it('says a lost read is being retried instead of showing no records', async () => {
    const live = host({ failReads: [{ kind: 'failure', status: 0 }] });
    renderChat([parentCard()], live.transport);
    fireEvent.click(await screen.findByRole('button', { name: showName }));
    expect(await within(itemOf('sub-a')).findByText('acp.subagents.records.retrying')).toBeInTheDocument();
    expect(within(itemOf('sub-a')).getByText('acp.subagents.records.loading')).toBeInTheDocument();
    expect(within(itemOf('sub-a')).queryByText('acp.subagents.records.empty')).not.toBeInTheDocument();
    expect(within(itemOf('sub-a')).queryByRole('button', { name: 'acp.subagents.records.retry' })).toBeNull();
  });

  it('keeps the ordinary parent card and sends only the discovery GET when the runtime has no S3', async () => {
    const legacy = host({ discovery: trace('h1-request-only').frames[7].wire });
    renderChat([parentCard(), childCard], legacy.transport);
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole('button', { name: showName })).not.toBeInTheDocument();
    expect(legacy.discoveries()).toBe(1);
    expect(legacy.calls).toEqual([]);
  });

  it('does not read at all when the chat is not an Aelix chat', async () => {
    const off = host();
    renderChat([parentCard()], off.transport, false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(off.discoveries()).toBe(0);
    expect(off.calls).toEqual([]);
    expect(screen.getByText('acp.subagents.child(profile=worker,index=1)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: showName })).not.toBeInTheDocument();
  });

  it.each([
    ['the runtime has no S3', true],
    ['the chat is not an Aelix chat', false],
  ])('does not tag a stored adapter-closed card as last confirmed when %s', async (_name, enabled) => {
    const closed = parentCard('call-1', ['sub-a'], {
      id: 'sub-a',
      epoch: EPOCH,
      seq: 5,
      event: 'state',
      end: 'stopped',
      closedBy: 'adapter',
    });
    const legacy = host({ discovery: trace('h1-request-only').frames[7].wire });
    renderChat([closed], legacy.transport, enabled);
    await waitFor(() => expect(legacy.discoveries()).toBe(enabled ? 1 : 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText('acp.subagents.child(profile=worker,index=1)')).toBeInTheDocument();
    expect(document.querySelector('[data-card-last-confirmed]')).toBeNull();
  });
});
