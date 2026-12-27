import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { IMessageAcpToolCall } from '@/common/chat/chatLib';
import {
  ChildRecordsProvider,
  useChildRecordsState,
} from '@/renderer/pages/conversation/Messages/acp/SubagentProgress';
import MessageToolGroupSummary from '@/renderer/pages/conversation/Messages/components/MessageToolGroupSummary';
import type { ChildRecordsTransport } from '@/renderer/services/runtime/ChildRecords';
import { trace } from '../../../../fixtures/studio-93-s3';
import {
  EPOCH,
  NEW_EPOCH,
  ROWS,
  childCard,
  createHost,
  fail,
  parentCard,
  settled,
} from '../../../../fixtures/studio-93-s3/host';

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
    const live = createHost();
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
    renderChat([parentCard()], createHost().transport);
    fireEvent.click(await screen.findByRole('button', { name: showName }));
    await within(itemOf('sub-a')).findByText('Fixture progress A');
    const kinds = within(itemOf('sub-a'))
      .getAllByRole('listitem')
      .map((element) => element.getAttribute('data-record-kind'));
    expect(kinds).toEqual(['state', 'state', 'text']);
    expect(screen.getByText('acp.subagents.records.state(state=acp.subagents.states.running)')).toBeInTheDocument();
  });

  it('collapses a child again without touching its sibling', async () => {
    renderChat([parentCard(), childCard], createHost().transport);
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

  it('shows the state the runtime reports for a child that outlived its call', async () => {
    const live = createHost();
    // The call has completed, so its last snapshot can only say that the turn ended.
    renderChat([parentCard()], live.transport);
    expect(itemOf('sub-a')).toHaveAttribute('data-subagent-state', 'ended');
    await screen.findByRole('button', { name: showName });
    expect(itemOf('sub-a')).toHaveAttribute('data-subagent-state', 'running');
    expect(within(itemOf('sub-a')).getByText('acp.subagents.states.running')).toBeInTheDocument();
    await act(async () => {
      live.notify('activity', { epoch: EPOCH, children: [{ id: 'sub-a', state: 'stopped', end: 'stopped', seq: 9 }] });
    });
    expect(itemOf('sub-a')).toHaveAttribute('data-subagent-state', 'stopped');
  });

  it('does not keep calling a child running that the runtime no longer lists', async () => {
    const live = createHost();
    renderChat([parentCard()], live.transport);
    await screen.findByRole('button', { name: showName });
    live.rows = [];
    await act(async () => {
      live.notify('activity', { epoch: EPOCH, resync: true });
      await settled();
    });
    expect(itemOf('sub-a')).toHaveAttribute('data-subagent-state', 'ended');
    expect(within(itemOf('sub-a')).getByText('acp.subagents.records.lastConfirmed')).toBeInTheDocument();
  });

  it('keeps a child on the card that launched it, not on another card listing the same ID', async () => {
    renderChat(
      [parentCard(), parentCard('call-2', ['sub-a'], { id: 'sub-a', epoch: EPOCH, seq: 1, event: 'state' })],
      createHost().transport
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
    renderChat([saved], createHost({ epoch: NEW_EPOCH, rows: [ROWS[0]] }).transport);
    await screen.findByRole('button', { name: showName });
    const [savedRow, liveRow] = itemsOf('sub-a');
    expect(within(savedRow).queryByRole('button', { name: showName })).not.toBeInTheDocument();
    expect(within(liveRow).getByRole('button', { name: showName })).toBeInTheDocument();
    expect(document.querySelector('[data-card-last-confirmed]')).toHaveTextContent(
      'acp.subagents.records.lastConfirmed'
    );
  });

  it('shows a read that cannot complete and reads it again on retry', async () => {
    const live = createHost({ failReads: [fail(400, 'EXT_INVALID')] });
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
    const live = createHost({ failReads: [fail(0)] });
    renderChat([parentCard()], live.transport);
    fireEvent.click(await screen.findByRole('button', { name: showName }));
    expect(await within(itemOf('sub-a')).findByText('acp.subagents.records.retrying')).toBeInTheDocument();
    expect(within(itemOf('sub-a')).getByText('acp.subagents.records.loading')).toBeInTheDocument();
    expect(within(itemOf('sub-a')).queryByText('acp.subagents.records.empty')).not.toBeInTheDocument();
    expect(within(itemOf('sub-a')).queryByRole('button', { name: 'acp.subagents.records.retry' })).toBeNull();
  });

  it('keeps the ordinary parent card and sends only the discovery GET when the runtime has no S3', async () => {
    const legacy = createHost({ discovery: trace('h1-request-only').frames[7].wire });
    renderChat([parentCard(), childCard], legacy.transport);
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1));
    await settled();
    expect(screen.queryByRole('button', { name: showName })).not.toBeInTheDocument();
    expect(legacy.discoveries).toBe(1);
    expect(legacy.calls).toEqual([]);
  });

  it('never gives a chat the children of the one shown before it', async () => {
    const live = createHost();
    const seen = new Set<string>();
    const Probe: React.FC<{ chat: string }> = ({ chat }) => {
      const state = useChildRecordsState();
      if (state) seen.add(`${chat} shows ${state.conversationId}`);
      return null;
    };
    const chat = (id: string) => (
      <ChildRecordsProvider conversationId={id} enabled transport={live.transport}>
        <Probe chat={id} />
      </ChildRecordsProvider>
    );
    const { rerender } = render(chat('c-17'));
    await act(settled);
    rerender(chat('c-18'));
    await act(settled);
    expect([...seen]).toEqual(['c-17 shows c-17', 'c-18 shows c-18']);
  });

  it('does not read at all when the chat is not an Aelix chat', async () => {
    const off = createHost();
    renderChat([parentCard()], off.transport, false);
    await settled();
    expect(off.discoveries).toBe(0);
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
    const legacy = createHost({ discovery: trace('h1-request-only').frames[7].wire });
    renderChat([closed], legacy.transport, enabled);
    await waitFor(() => expect(legacy.discoveries).toBe(enabled ? 1 : 0));
    await settled();
    expect(screen.getByText('acp.subagents.child(profile=worker,index=1)')).toBeInTheDocument();
    expect(document.querySelector('[data-card-last-confirmed]')).toBeNull();
  });
});
