/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 *
 * A step that was running when the app was quit keeps `in_progress` in the Host's store for good. The chat must not
 * show it as work, and must never call a step cut off that is still alive.
 */

import { act, cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IResponseMessage } from '@/common/adapter/ipcBridge';
import { transformMessage, type IMessageText } from '@/common/chat/chatLib';

const bridge = await vi.hoisted(async () => (await import('../_helpers/recordedBridge')).createRecordedBridge());
vi.mock('@/common', () => ({ ipcBridge: bridge.at('') }));
vi.mock('@/common/adapter/ipcBridge', () => ({ conversation: bridge.at('conversation') }));
vi.mock('@/common/adapter/httpBridge', async (original) => ({
  ...(await original<typeof import('@/common/adapter/httpBridge')>()),
  wsEmitter: (name: string) => bridge.at(name),
}));
vi.mock('@/renderer/pages/conversation/Messages/components/MessageText', () => ({
  default: ({ message }: { message: IMessageText }) => <p>{message.content.content}</p>,
}));
vi.mock('react-router-dom', () => ({ useLocation: () => ({ key: 'chat', state: {} }), useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, values?: { defaultValue?: string }) => values?.defaultValue ?? key }),
}));

import {
  MessageListLoadingProvider,
  MessageListProvider,
  MessagePaginationProvider,
  useAddOrUpdateMessage,
  useMessageLstCache,
} from '@/renderer/pages/conversation/Messages/hooks';
import MessageList from '@/renderer/pages/conversation/Messages/MessageList';

const PAGE = 'database.getConversationMessages';
const CHAT = 'conversation.get';
const WORD = 'messages.canceledExecution';

const working = { state: 'running', is_processing: true, has_task: true, pending_confirmations: 0, turn_id: 'turn' };
const idle = { ...working, state: 'idle', is_processing: false, turn_id: null };
const quit = { ...idle, has_task: false };

/** Rows as the Host stores them, in the order of the chat. */
const chat = (...rows: ReturnType<typeof step>[]) => ({
  items: rows.map((row, index) => ({ ...row, conversation_id: 'chat', created_at: index + 1 })),
  has_more_before: false,
  has_more_after: false,
});
const step = (id: string, status = 'in_progress', meta?: Record<string, unknown>): Record<string, unknown> => {
  const update = { session_update: 'tool_call_update', tool_call_id: id, status, title: id, kind: 'execute' };
  const row = { completed: 'finish', failed: 'error' }[status] ?? 'work';
  return { id, msg_id: id, type: 'acp_tool_call', position: 'left', status: row, content: { update, _meta: meta } };
};
const text = (id: string, position = 'left') => ({
  id,
  msg_id: id,
  type: 'text',
  position,
  status: 'finish',
  content: { content: id },
});
const say = (id: string) => text(id, 'right');

/** The frames of a running agent. */
const live: { on: (handler: (frame: IResponseMessage) => void) => () => void } =
  bridge.at('conversation.responseStream');

type Agent = 'aelix in a team' | 'aelix with background agents' | 'other';
/** Every state in which a step has been on the screen, one after the other. */
let seen: string[] = [];
const Chat: React.FC<{ agent: Agent }> = ({ agent }) => {
  useMessageLstCache('chat', agent !== 'other', agent === 'aelix with background agents');
  const add = useAddOrUpdateMessage();
  React.useEffect(() => live.on((frame) => add(transformMessage(frame)!)), [add]);
  React.useEffect(() => {
    const watcher = new MutationObserver(() => {
      if (seen.at(-1) !== shown()) seen.push(shown());
    });
    watcher.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    return () => watcher.disconnect();
  }, []);
  return <MessageList />;
};
const open = (agent: Agent = 'aelix in a team') =>
  render(
    <MessageListProvider value={[]}>
      <MessageListLoadingProvider>
        <MessagePaginationProvider>
          <Chat agent={agent} />
        </MessagePaginationProvider>
      </MessageListLoadingProvider>
    </MessageListProvider>
  );
const settle = (ms = 30) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const spins = () => document.querySelectorAll('.tool-group-summary .arco-spin').length;
const words = () => screen.queryAllByText(WORD).length;
const shown = () => `${spins()} spinning, ${words()} cut off`;
const says = (runtime: Record<string, unknown>) =>
  bridge.replies.set(CHAT, () => ({ id: 'chat', type: 'acp', extra: {}, runtime }));
const frame = (id: string, status: string) =>
  act(async () =>
    bridge.emit('conversation.responseStream', {
      conversation_id: 'chat',
      type: 'acp_tool_call',
      msg_id: id,
      data: step(id, status).content,
    })
  );
const endTurn = () =>
  act(async () => bridge.emit('conversation.turnCompleted', { session_id: 'chat', turn_id: 'turn', runtime: idle }));

describe('a step that nothing ends any more', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    bridge.reset();
    seen = [];
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it.each(['in_progress', 'pending'])('is cut off after a quit (%s)', async (status) => {
    says(quit);
    bridge.replies.set(PAGE, () => chat(say('one'), step('bash', status)));
    open();
    await settle();
    // A group that has not been at work is closed.
    if (status === 'pending') act(() => screen.getByText(/messages\.viewSteps/).click());
    expect(shown()).toBe('0 spinning, 1 cut off');
  });

  it('stays cut off while a new turn runs, and when the chat is read again', async () => {
    says(quit);
    bridge.replies.set(PAGE, () => chat(say('one'), step('bash')));
    open();
    await settle();
    says(working);
    await frame('next', 'in_progress');
    await settle();
    expect(shown()).toBe('1 spinning, 1 cut off');
    // The store still has the old step as running.
    bridge.replies.set(PAGE, () => chat(say('one'), step('bash'), step('next', 'completed')));
    says(idle);
    await frame('next', 'completed');
    await endTurn();
    await act(async () => bridge.emit('realtime.reconnected'));
    await settle();
    expect(shown()).toBe('0 spinning, 1 cut off');
    expect(seen).not.toContain('2 spinning, 0 cut off');
  });

  it('is cut off when its turn was stopped, also for an agent that does not say so', async () => {
    says(working);
    bridge.replies.set(PAGE, () => chat(say('one'), step('bash')));
    open('other');
    await settle();
    expect(shown()).toBe('1 spinning, 0 cut off');
    says(idle);
    await endTurn();
    await settle();
    expect(shown()).toBe('0 spinning, 1 cut off');
  });

  it('is cut off in an older turn when the chat is opened while a new one runs', async () => {
    says(working);
    bridge.replies.set(PAGE, () => chat(say('one'), step('old'), say('two'), text('words'), step('new')));
    open();
    await settle();
    expect(screen.getByText('old').parentElement?.parentElement?.textContent).toContain(WORD);
    expect(shown()).toBe('1 spinning, 1 cut off');
  });

  it.each([
    ['of the turn that runs', [say('one'), step('bash')]],
    ['that waits for an approval', [say('one'), step('bash', 'pending'), step('edit')]],
    // The agent has not answered the second message, because it takes it when the step has ended.
    ['before a message that was sent meanwhile', [say('one'), step('bash'), say('two')]],
    // The calls of one answer start one after the other, and the message came between them.
    ['of an answer with two calls', [say('one'), step('read 1'), say('two'), step('read 2', 'pending')]],
    [
      'before the next message, while only a tool of its agent goes on',
      [
        say('one'),
        step('agent', 'in_progress', { 'aelix/child': {} }),
        say('two'),
        step('child:1', 'in_progress', { parentToolCallId: 'agent' }),
      ],
    ],
  ])('leaves a step alone %s', async (_case, rows) => {
    says(working);
    bridge.replies.set(PAGE, () => chat(...rows));
    open();
    await settle();
    expect(words()).toBe(0);
    expect(spins()).toBeGreaterThan(0);
  });

  it('leaves a delegated agent alone that goes on after the answer, until its process is gone', async () => {
    says(idle);
    const rows = [
      say('one'),
      step('aelix-child:1', 'in_progress', { 'aelix/child': {} }),
      step('1:bash', 'in_progress', { parentToolCallId: 'agent' }),
      text('done'),
    ];
    bridge.replies.set(PAGE, () => chat(...rows));
    open();
    await settle();
    expect(shown()).toBe('1 spinning, 0 cut off');
    says(quit);
    await act(async () => bridge.emit('realtime.reconnected'));
    await settle();
    expect(shown()).toBe('0 spinning, 2 cut off');
  });

  it.each(['pending', 'in_progress'])(
    'leaves the step alone of a reply to a background result (%s)',
    async (status) => {
      // Aelix starts such a reply by itself. For the Host it is no turn, also while the step waits for an approval.
      says(idle);
      bridge.replies.set(PAGE, () => chat(say('one'), text('done'), step('bash', status)));
      open('aelix with background agents');
      await settle();
      if (status === 'pending') act(() => screen.getByText(/messages\.viewSteps/).click());
      expect(shown()).toBe(status === 'pending' ? '0 spinning, 0 cut off' : '1 spinning, 0 cut off');
      // Without its process, nothing is left that could go on.
      says(quit);
      await act(async () => bridge.emit('realtime.reconnected'));
      await settle();
      expect(shown()).toBe('0 spinning, 1 cut off');
    }
  );

  it('leaves the older steps of another agent alone while it works, because it can talk beside them', async () => {
    says(working);
    bridge.replies.set(PAGE, () => chat(say('one'), step('server'), say('two'), text('words')));
    open('other');
    await settle();
    expect(shown()).toBe('1 spinning, 0 cut off');
  });

  it('leaves the turn alone that another client has started', async () => {
    says(idle);
    bridge.replies.set(PAGE, () => chat(say('one'), text('done')));
    open();
    await settle();
    // Nothing tells this window that a turn runs.
    await frame('bash', 'in_progress');
    await settle(5_000);
    expect(shown()).toBe('1 spinning, 0 cut off');
  });

  it('does not flicker when the end of a step was missed in a gap', async () => {
    says(working);
    bridge.replies.set(PAGE, () => chat(say('one'), step('bash')));
    open();
    await settle();
    // Without a connection the Host says nothing.
    bridge.replies.set(CHAT, () => Promise.reject(new Error('offline')));
    await act(async () => bridge.emit('realtime.reconnected'));
    await settle(200);
    expect(shown()).toBe('1 spinning, 0 cut off');
    says(idle);
    // The Host says that nothing runs before the page with the end of the step is there.
    const ended = chat(say('one'), step('bash', 'completed'));
    bridge.replies.set(PAGE, () => new Promise((resolve) => setTimeout(resolve, 100, ended)));
    await act(async () => bridge.emit('realtime.reconnected'));
    await settle(50);
    expect(shown()).toBe('1 spinning, 0 cut off');
    await settle(200);
    expect(shown()).toBe('0 spinning, 0 cut off');
    expect(seen.join()).not.toContain('1 cut off');
  });

  it('believes the store when it knows the end after all', async () => {
    says(quit);
    bridge.replies.set(PAGE, () => chat(say('one'), step('bash')));
    open();
    await settle();
    expect(words()).toBe(1);
    bridge.replies.set(PAGE, () => chat(say('one'), step('bash', 'completed')));
    await act(async () => bridge.emit('realtime.reconnected'));
    await settle();
    expect(shown()).toBe('0 spinning, 0 cut off');
  });

  it('asks the Host only when there is an open step', async () => {
    says(idle);
    bridge.replies.set(PAGE, () => chat(say('one'), step('bash', 'completed'), text('done')));
    open('other');
    await settle();
    const before = bridge.asked(CHAT).length;
    await endTurn();
    await settle();
    expect(bridge.asked(CHAT)).toHaveLength(before);
  });
});

describe('the end of a turn that fails', () => {
  const CARD = 'conversation.agentError.codes.USER_AGENT_TURN_FAILED_AFTER_DISPATCH.causes.unknown.title';
  /** The Host gives every frame of a turn the same `msg_id`, the error at its end, too. */
  const send = (type: string, data: unknown) =>
    act(async () => {
      bridge.emit('conversation.responseStream', { conversation_id: 'chat', type, msg_id: 'turn', data });
      await vi.advanceTimersByTimeAsync(5);
    });
  const fail = () =>
    send('error', {
      message: 'The turn failed after the Agent accepted it',
      protocol_code: -33002,
      data: {
        kind: 'turn_failed_after_dispatch',
        retryable: false,
        cause: { kind: 'unknown', retryable: false },
      },
      code: 'USER_AGENT_TURN_FAILED_AFTER_DISPATCH',
      ownership: 'user_agent',
      detail: 'ACP request failed',
      retryable: false,
      feedback_recommended: false,
    });
  const steps = () => document.querySelectorAll('.tool-group-summary').length;
  /** What the open page shows, without a new read from the store. */
  const page = () => document.body.textContent ?? '';

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    bridge.reset();
    says(working);
    bridge.replies.set(PAGE, () => chat(say('question')));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it.each<Agent>(['aelix in a team', 'other'])('keeps the step that has run (%s)', async (agent) => {
    open(agent);
    await settle();
    for (const status of ['pending', 'in_progress', 'completed']) {
      await send('acp_tool_call', step('bash', status).content);
    }
    expect(steps()).toBe(1);
    await fail();
    expect(steps()).toBe(1);
    expect(screen.getAllByText(CARD)).toHaveLength(1);
    // The card asks to check the step, so it comes behind it.
    const [group, card] = [document.querySelector('.tool-group-summary')!, screen.getByText(CARD)];
    expect(group.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps the step of Aion CLI', async () => {
    open('other');
    await settle();
    for (const status of ['running', 'completed']) await send('tool_call', { call_id: 'one', name: 'bash', status });
    await fail();
    expect(steps()).toBe(1);
    expect(screen.getAllByText(CARD)).toHaveLength(1);
  });

  it('keeps the words that were already there', async () => {
    open();
    await settle();
    await send('content', 'half an answer');
    await fail();
    expect(page()).toContain('half an answer');
    expect(screen.getAllByText(CARD)).toHaveLength(1);
  });

  it('settles a step that reports after the error, and shows no second one', async () => {
    open();
    await settle();
    await send('acp_tool_call', step('bash').content);
    await fail();
    expect(shown()).toBe('1 spinning, 0 cut off');
    await send('acp_tool_call', step('bash', 'completed').content);
    expect(steps()).toBe(1);
    expect(shown()).toBe('0 spinning, 0 cut off');
  });

  it('still shows one card when the same notice comes twice', async () => {
    open();
    await settle();
    await send('acp_tool_call', step('bash', 'completed').content);
    await fail();
    await fail();
    expect(steps()).toBe(1);
    expect(screen.getAllByText(CARD)).toHaveLength(1);
  });
});
