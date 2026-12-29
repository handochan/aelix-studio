/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 *
 * A chat that is opened while a request waits for an answer. The Host's list of open requests names only the tool. The
 * card has to say what the request wants to do, and never what another call does.
 */

import { act, cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IResponseMessage } from '@/common/adapter/ipcBridge';
import { transformMessage } from '@/common/chat/chatLib';

const bridge = await vi.hoisted(async () => (await import('../_helpers/recordedBridge')).createRecordedBridge());
vi.mock('@/common', () => ({ ipcBridge: bridge.at('') }));
vi.mock('@/common/adapter/ipcBridge', () => ({ conversation: bridge.at('conversation') }));
vi.mock('@/common/adapter/httpBridge', async (original) => ({
  ...(await original<typeof import('@/common/adapter/httpBridge')>()),
  wsEmitter: (name: string) => bridge.at(name),
}));
vi.mock('react-router-dom', () => ({ useLocation: () => ({ key: 'chat', state: {} }), useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, values?: { defaultValue?: string }) => values?.defaultValue ?? key }),
}));

import MessageAcpPermission from '@/renderer/pages/conversation/Messages/acp/MessageAcpPermission';
import MessageList from '@/renderer/pages/conversation/Messages/MessageList';
import {
  MessageListLoadingProvider,
  MessageListProvider,
  MessagePaginationProvider,
  useMessageLstCache,
  useAddOrUpdateMessage,
} from '@/renderer/pages/conversation/Messages/hooks';
import { usePendingConfirmationsRecovery } from '@/renderer/pages/conversation/Messages/usePendingConfirmationsRecovery';

const PAGE = 'database.getConversationMessages';
const LIST = 'conversation.confirmation.list';
const UNKNOWN = 'messages.requestDetailsUnknown';

/** An open request as Host aelix.15 lists it. */
const request = (
  call_id: string,
  title = 'bash',
  command_type: string | null = 'execute',
  action: string | null = null
) => ({
  id: call_id,
  call_id,
  title,
  action,
  description: '',
  command_type,
  options: [
    { label: 'Allow once', value: 'allow-once', params: null },
    { label: 'Reject', value: 'reject-once', params: null },
  ],
});
/** The step of the same request as the Host stores it. */
const step = (
  tool_call_id: string,
  raw_input: Record<string, unknown> | undefined,
  { row = tool_call_id, title = 'bash', kind = 'execute', status = 'pending', stored = 'work', ...content } = {}
) => ({
  id: row,
  msg_id: row,
  conversation_id: 'chat',
  type: 'acp_tool_call',
  position: 'left',
  status: stored,
  created_at: 1,
  content: { update: { session_update: 'tool_call_update', tool_call_id, status, title, kind, raw_input }, ...content },
});
const edit = { path: 'notes.txt', edits: [{ old_text: 'old line', new_text: 'new line' }] };

/** The frames of a running agent. */
const live: { on: (handler: (frame: IResponseMessage) => void) => () => void } =
  bridge.at('conversation.responseStream');

const Chat: React.FC<{ canReuseCallIds: boolean }> = ({ canReuseCallIds }) => {
  useMessageLstCache('chat');
  usePendingConfirmationsRecovery('chat', canReuseCallIds);
  const add = useAddOrUpdateMessage();
  React.useEffect(() => live.on((frame) => add(transformMessage(frame)!)), [add]);
  // The real list, because it does not draw every change of a message.
  return <MessageList />;
};
const open = (canReuseCallIds = true) =>
  render(
    <MessageListProvider value={[]}>
      <MessageListLoadingProvider>
        <MessagePaginationProvider>
          <Chat canReuseCallIds={canReuseCallIds} />
        </MessagePaginationProvider>
      </MessageListLoadingProvider>
    </MessageListProvider>
  );
/** A live request for `bash`, as Aelix sends it. */
const ask = (tool_call_id: string, command: string) => {
  const options = request('').options.map(({ label, value }) => ({
    name: label,
    option_id: value,
    kind: value.replace('-', '_'),
  }));
  const tool_call = { tool_call_id, title: 'bash', kind: 'execute', raw_input: { command } };
  const data = { session_id: '', options, tool_call };
  bridge.emit('conversation.responseStream', { conversation_id: 'chat', type: 'acp_permission', msg_id: 'turn', data });
};
const settle = (ms = 20) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const page = (...items: unknown[]) => ({ items, has_more_before: false, has_more_after: false });
const cards = () => screen.queryAllByTestId(/^message-(acp-)?permission-card$/).map((card) => card.textContent ?? '');
const answers = () => screen.queryAllByTestId(/^message-(acp-)?permission-option-/).length;

describe('the card of a request that came while the chat was closed', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    bridge.reset();
    // The turn runs as long as its request waits.
    const runtime = { state: 'running', is_processing: true, has_task: true };
    bridge.replies.set('conversation.get', () => ({ id: 'chat', type: 'acp', extra: {}, runtime }));
    bridge.replies.set(LIST, () => [request('call')]);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it.each([
    ['a command', request('call'), step('call', { command: 'rm notes.txt', timeout: 900 })],
    ['a change of a file', request('call', 'edit', 'edit'), step('call', edit, { title: 'edit', kind: 'edit' })],
  ])('says the same as the live card for %s', async (_case, listed, waiting) => {
    const { title, kind, raw_input, tool_call_id } = waiting.content.update;
    const options = listed.options.map(({ label, value }) => ({
      name: label,
      option_id: value,
      kind: value.replace('-', '_'),
    }));
    const live = { session_id: '', options, tool_call: { tool_call_id, title, kind, raw_input } };
    render(
      <MessageAcpPermission
        message={{ id: 'live', type: 'acp_permission', conversation_id: 'chat', content: live } as never}
      />
    );
    const expected = screen.getByTestId('message-acp-permission-card').textContent;
    cleanup();

    bridge.replies.set(LIST, () => [listed]);
    bridge.replies.set(PAGE, () => page(waiting));
    open();
    await settle();
    expect(cards()).toEqual([expected]);
    expect(expected).toContain('notes.txt');
    expect(answers()).toBe(2);
  });

  it.each([
    ['the messages', PAGE, LIST],
    ['the list of requests', LIST, PAGE],
  ])('shows its answers only once it is complete, also when %s come last', async (_case, late) => {
    bridge.replies.set(PAGE, () => page(step('call', { command: 'rm notes.txt' })));
    const reply = bridge.replies.get(late)!;
    const waiting: (() => void)[] = [];
    bridge.replies.set(late, (asked: never) => new Promise((resolve) => waiting.push(() => resolve(reply(asked)))));
    open();
    await settle(2_000);
    expect(answers()).toBe(0);

    // One answer of the Host after the other. The buttons come with the details, and stay where they are.
    const seen: string[] = [];
    while (waiting.length > 0) {
      act(waiting.shift()!);
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other
      await settle();
      if (answers() > 0) seen.push(cards().join());
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen).size).toBe(1);
    expect(seen[0]).toContain('rm notes.txt');
    expect(cards()).toHaveLength(1);
  });

  it.each([
    ['is not stored', []],
    ['has no input', [step('call', undefined)]],
    ['belongs to another call', [step('other', { command: 'WRONG' })]],
    ['is about another tool', [step('call', { command: 'WRONG' }, { title: 'write', kind: 'edit' })]],
    // The Host keeps the state of the first call when an id comes again.
    [
      'has the id of a call that is over',
      [step('call', { command: 'WRONG' }, { status: 'completed', stored: 'finish' })],
    ],
    // A call that a restart has interrupted. The Host has read it from the transcript.
    [
      'is only known from the transcript',
      [step('call', { command: 'WRONG' }, { row: 'acp-transcript-1', status: 'in_progress' })],
    ],
  ])('says that the details are not known when its step %s', async (_case, items) => {
    bridge.replies.set(PAGE, () => page(...items));
    open();
    await settle();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toContain(UNKNOWN);
    expect(cards()[0]).not.toContain('WRONG');
    // The kind of the tool is no command.
    expect(cards()[0]).not.toContain('messages.command');
    expect(answers()).toBe(2);
  });

  it('does not call the details unknown when the tool takes no input', async () => {
    bridge.replies.set(PAGE, () => page(step('call', {})));
    open();
    await settle();
    expect(cards()[0]).not.toContain(UNKNOWN);
    expect(answers()).toBe(2);
  });

  it('shows the details for an agent that does not name the kind of the tool', async () => {
    bridge.replies.set(LIST, () => [request('call', 'bash', null)]);
    bridge.replies.set(PAGE, () => page(step('call', { command: 'rm notes.txt' })));
    open();
    await settle();
    expect(cards()[0]).toContain('rm notes.txt');
  });

  it('asks the Host once more when it could not say what the request is about', async () => {
    let asked = 0;
    bridge.replies.set(PAGE, () => {
      // The first one is the chat itself, the second one is the card.
      if (++asked === 2) throw new Error('offline');
      return page(step('call', { command: 'rm notes.txt' }));
    });
    open();
    await settle();
    expect(asked).toBe(3);
    expect(cards()[0]).toContain('rm notes.txt');
  });

  it('can be answered when the Host does not say what the request is about, and does not change after that', async () => {
    let answer!: (reply: unknown) => void;
    bridge.replies.set(PAGE, () => new Promise((resolve) => (answer = resolve)));
    open();
    await settle();
    await settle(9_900);
    expect(answers()).toBe(0);
    await settle(200);
    expect(answers()).toBe(2);
    expect(cards()[0]).toContain(UNKNOWN);
    await act(async () => answer(page(step('call', { command: 'rm notes.txt' }))));
    await settle();
    expect(cards()[0]).toContain(UNKNOWN);
  });

  it('reads a long step in full', async () => {
    const short = step(
      'call',
      { path: 'notes.txt', content: 'begin\n...[truncated]' },
      { title: 'write', kind: 'edit' }
    );
    const long = step('call', { path: 'notes.txt', content: 'begin and THE_END' }, { title: 'write', kind: 'edit' });
    Object.assign(short.content, { _compact: { truncated: true } });
    bridge.replies.set(LIST, () => [request('call', 'write', 'edit')]);
    bridge.replies.set(PAGE, ({ content_mode }: { content_mode: string }) =>
      page(content_mode === 'full' ? long : short)
    );
    open();
    await settle();
    expect(cards()[0]).toContain('THE_END');
    expect(cards()[0]).not.toContain('truncated');
  });

  describe('the answers', () => {
    const ONCE = 'acp.subagents.approval.options.allowOnce';
    const REJECT = 'acp.subagents.approval.options.reject';
    const answerTexts = () => screen.queryAllByTestId(/^message-(acp-)?permission-option-/).map((o) => o.textContent);
    const draw = (...options: { name: string; kind: string }[]) => {
      const content = {
        session_id: '',
        tool_call: { tool_call_id: 'call', title: 'bash' },
        options: options.map((option) => ({ ...option, option_id: option.name })),
      };
      render(<MessageAcpPermission message={{ id: 'live', type: 'acp_permission', content } as never} />);
    };

    it('are in the language of the window on a card from the list', async () => {
      bridge.replies.set(PAGE, () => page(step('call', { command: 'rm notes.txt' })));
      open();
      await settle();
      expect(answerTexts()).toEqual([ONCE, REJECT]);
    });

    it('are in the language of the window for each kind that is known', () => {
      draw(
        { name: 'Allow once', kind: 'allow_once' },
        { name: 'Always Allow', kind: 'allow_always' },
        { name: 'Reject', kind: 'reject_once' },
        { name: 'Always reject', kind: 'reject_always' }
      );
      expect(answerTexts()).toEqual([
        ONCE,
        'codex.permissions.allow_always',
        REJECT,
        'codex.permissions.reject_always',
      ]);
    });

    it('keep the words of the agent when these say more than the kind', () => {
      draw({ name: 'Yes, and auto-accept edits', kind: 'allow_always' }, { name: 'Ask me later', kind: 'later' });
      expect(answerTexts()).toEqual(['Yes, and auto-accept edits', 'Ask me later']);
    });
  });

  describe('when the request is over', () => {
    const OVER = 'acp.subagents.approval.result.closed';
    /** A frame of the step that asks. */
    const report = (status: string) =>
      act(async () => {
        const data = {
          update: { session_update: 'tool_call_update', tool_call_id: 'call', status, title: 'bash', kind: 'execute' },
        };
        bridge.emit('conversation.responseStream', {
          conversation_id: 'chat',
          type: 'acp_tool_call',
          msg_id: 'call',
          data,
        });
      });
    const show = async (kind: string) => {
      bridge.replies.set(PAGE, () => page(step('call', { command: 'rm notes.txt' })));
      if (kind === 'live') bridge.replies.set(LIST, () => []);
      open();
      await settle();
      if (kind === 'live') await act(async () => ask('call', 'rm notes.txt'));
      await settle();
      expect(answers()).toBe(2);
    };

    it.each(['rebuilt', 'live'])('says so and takes no answer once its step has ended (%s card)', async (kind) => {
      await show(kind);
      // Stopped, or refused because nobody answered in time.
      await report('failed');
      await settle();
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toContain(OVER);
      expect(answers()).toBe(0);
    });

    it('says so for Aion CLI, whose steps are of another type', async () => {
      const listed = { ...request('call', 'exec wants to use: bash', 'exec', 'bash'), id: 'own', description: 'rm' };
      bridge.replies.set(LIST, () => [listed]);
      bridge.replies.set(PAGE, () => page());
      open();
      await settle();
      expect(answers()).toBe(2);
      const data = { call_id: 'aionrs-call', name: 'bash', status: 'error', args: {} };
      await act(async () =>
        bridge.emit('conversation.responseStream', { conversation_id: 'chat', type: 'tool_call', msg_id: 'turn', data })
      );
      await settle();
      expect(cards()[0]).toContain(OVER);
      expect(answers()).toBe(0);
    });

    it('says so when it was answered in another window', async () => {
      await show('live');
      await act(async () => bridge.emit('conversation.confirmation.remove', { conversation_id: 'chat', id: 'call' }));
      expect(cards()[0]).toContain(OVER);
      expect(answers()).toBe(0);
    });

    it.each([
      ['another step', 'next'],
      ['the same step once more', 'call'],
    ])('takes an answer for the next request of the turn, about %s', async (_case, id) => {
      await show('live');
      // Answered in another window, and the step has ended. The next request comes with the `msg_id` of the turn, too.
      await act(async () => bridge.emit('conversation.confirmation.remove', { conversation_id: 'chat', id: 'call' }));
      await report('failed');
      await settle();
      expect(answers()).toBe(0);
      await act(async () => ask(id, 'touch two.txt'));
      await settle();
      expect(cards().at(-1)).toContain('touch two.txt');
      expect(cards().at(-1)).not.toContain(OVER);
      expect(answers()).toBe(2);
    });

    it('takes an answer for the second of two calls of one answer', async () => {
      await show('live');
      await act(async () => bridge.emit('conversation.confirmation.remove', { conversation_id: 'chat', id: 'call' }));
      // No step comes in between, because both were named before the first request.
      await act(async () => ask('next', 'touch two.txt'));
      await settle();
      expect(cards().at(-1)).toContain('touch two.txt');
      expect(cards().at(-1)).not.toContain(OVER);
      expect(answers()).toBe(2);
    });

    it('keeps the answer that was given here', async () => {
      await show('live');
      await act(async () => screen.getByTestId('message-acp-permission-option-allow-once').click());
      await act(async () => bridge.emit('conversation.confirmation.remove', { conversation_id: 'chat', id: 'call' }));
      await report('completed');
      await settle();
      expect(cards()[0]).toContain('messages.responseSentSuccessfully');
      expect(cards()[0]).not.toContain(OVER);
    });

    it('takes an answer when an agent asks once more about a step that has ended', async () => {
      bridge.replies.set(PAGE, () => page(step('call', { command: 'rm' }, { status: 'failed', stored: 'error' })));
      bridge.replies.set(LIST, () => []);
      open();
      await settle();
      await act(async () => ask('call', 'rm without a sandbox'));
      await settle();
      expect(answers()).toBe(2);
    });
  });

  describe('after a gap in the connection', () => {
    /** The card of a request that came before the gap: from the Host's list, or live. */
    const before = async (kind: string, canReuseCallIds?: boolean) => {
      const isLive = kind === 'live';
      bridge.replies.set(PAGE, () => page(...(isLive ? [] : [step('call', { command: 'touch one.txt' })])));
      if (isLive) bridge.replies.set(LIST, () => []);
      open(canReuseCallIds);
      await settle();
      if (isLive) {
        await act(async () => ask('call', 'touch one.txt'));
        await settle();
      }
      expect(cards().join()).toContain('touch one.txt');
      expect(answers()).toBe(2);
    };

    it.each(['rebuilt', 'live'])('shows the same request again, once, when it still waits (%s card)', async (kind) => {
      await before(kind);
      const [shown] = cards();
      bridge.replies.set(LIST, () => [request('call')]);
      bridge.replies.set(PAGE, () => page(step('call', { command: 'touch one.txt' })));
      await act(async () => bridge.emit('realtime.reconnected'));
      await settle();
      expect(cards()).toEqual([shown]);
      expect(answers()).toBe(2);
    });

    it('never shows it for another request with its id when the Host answers at once', async () => {
      await before('rebuilt');
      bridge.replies.set(PAGE, () =>
        page(step('call', { command: 'touch two.txt' }, { status: 'completed', stored: 'finish' }))
      );
      await act(async () => bridge.emit('realtime.reconnected'));
      await settle();
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toContain(UNKNOWN);
    });

    it('shows a new live request of the same turn that comes before the list', async () => {
      await before('live');
      let answerList!: () => void;
      bridge.replies.set(LIST, () => new Promise((resolve) => (answerList = () => resolve([]))));
      await act(async () => bridge.emit('realtime.reconnected'));
      // The first one was answered elsewhere. All requests of a turn have one `msg_id`. The list was made before.
      await act(async () => ask('next', 'touch two.txt'));
      await settle();
      await act(async () => answerList());
      await settle();
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toContain('touch two.txt');
      expect(answers()).toBe(2);
    });

    it('leaves the card of an agent alone whose ids are its own', async () => {
      // Claude Code asks with the id of the request, so no step has it.
      await before('live', false);
      const shown = cards();
      bridge.replies.set(LIST, () => [request('call', 'bash', null)]);
      await act(async () => bridge.emit('realtime.reconnected'));
      expect(answers()).toBe(2);
      await settle();
      expect(cards()).toEqual(shown);
      expect(answers()).toBe(2);
    });

    it.each(['rebuilt', 'live'])('never shows it for another request with its id (%s card)', async (kind) => {
      await before(kind);
      // It was answered elsewhere, and the next call has the same id. This is what the Host stores then.
      bridge.replies.set(LIST, () => [request('call', 'write', 'edit')]);
      let answerPage!: () => void;
      bridge.replies.set(
        PAGE,
        () =>
          new Promise((resolve) => {
            answerPage = () =>
              resolve(
                page(
                  step(
                    'call',
                    { command: 'touch one.txt', path: 'c.txt' },
                    { title: 'write', kind: 'edit', status: 'completed', stored: 'finish' }
                  )
                )
              );
          })
      );
      let answerList!: () => void;
      const list = bridge.replies.get(LIST)!;
      bridge.replies.set(LIST, (asked) => new Promise((resolve) => (answerList = () => resolve(list(asked)))));

      // Nothing can be allowed until the Host has said what waits now.
      await act(async () => bridge.emit('realtime.reconnected'));
      await settle(3_000);
      expect(answers()).toBe(0);
      await act(async () => answerList());
      await settle(3_000);
      expect(answers()).toBe(0);
      expect(cards().join()).not.toContain('one.txt');
      await act(async () => answerPage());
      await settle();
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toContain('write');
      expect(cards()[0]).toContain(UNKNOWN);
      expect(cards()[0]).not.toContain('one.txt');
      expect(answers()).toBe(2);
    });
  });

  it('shows a text as it is when an agent sends no object', () => {
    const live = {
      session_id: '',
      options: [],
      tool_call: { tool_call_id: 'call', title: 'shell', raw_input: 'ls -la' },
    };
    render(<MessageAcpPermission message={{ id: 'live', type: 'acp_permission', content: live } as never} />);
    expect(screen.getByTestId('message-acp-permission-card').textContent).toContain('ls -la');
  });

  it.each([
    [
      'Aelix',
      'acp_permission',
      { session_id: '', tool_call: { tool_call_id: 'call', title: 'bash', raw_input: { command: 'touch two.txt' } } },
    ],
    [
      'Aion CLI',
      'permission',
      { ...request('call', 'exec wants to use: bash', 'exec', 'bash'), id: 'next', description: 'touch two.txt' },
    ],
  ])('shows a request of %s that comes between the end of a gap and the list', async (_agent, type, data) => {
    const first = {
      ...request('call', 'bash', 'execute', type === 'permission' ? 'bash' : null),
      description: 'touch one.txt',
    };
    bridge.replies.set(LIST, () => [first]);
    bridge.replies.set(PAGE, () => page());
    open();
    await settle();
    let answerList!: () => void;
    bridge.replies.set(LIST, () => new Promise((resolve) => (answerList = () => resolve([]))));
    await act(async () => bridge.emit('realtime.reconnected'));
    // The same id again. The list was made before.
    const options = first.options.map(({ label, value }) => ({
      label,
      value,
      name: label,
      option_id: value,
      kind: '',
    }));
    await act(async () =>
      bridge.emit('conversation.responseStream', {
        conversation_id: 'chat',
        type,
        msg_id: 'turn',
        data: { ...data, options },
      })
    );
    await settle();
    await act(async () => answerList());
    await settle();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toContain('touch two.txt');
    expect(answers()).toBe(2);
  });

  it('takes the cards of Aion CLI as they are in the list, also after a gap', async () => {
    const listed = {
      ...request('call', 'exec wants to use: bash', 'exec', 'bash'),
      id: 'own',
      description: 'touch one.txt',
    };
    bridge.replies.set(LIST, () => [listed]);
    bridge.replies.set(PAGE, () => page());
    open();
    await settle();
    expect(cards()[0]).toContain('touch one.txt');
    expect(cards()[0]).not.toContain(UNKNOWN);
    expect(answers()).toBe(2);
    // Only the chat itself has read its messages.
    expect(bridge.asked(PAGE)).toHaveLength(1);

    bridge.replies.set(LIST, () => [{ ...listed, id: 'next', description: 'touch two.txt' }]);
    await act(async () => bridge.emit('realtime.reconnected'));
    await settle();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toContain('touch two.txt');
    expect(answers()).toBe(2);
  });
});
