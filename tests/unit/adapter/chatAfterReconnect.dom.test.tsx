/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 *
 * A chat that is open while the connection is gone. The Host pushes the end of a turn once, and nobody heard it.
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import React, { type PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bridge = await vi.hoisted(async () => (await import('../_helpers/recordedBridge')).createRecordedBridge());
vi.mock('@/common', () => ({ ipcBridge: bridge.at('') }));
vi.mock('@/common/adapter/httpBridge', async (original) => ({
  ...(await original<typeof import('@/common/adapter/httpBridge')>()),
  wsEmitter: (name: string) => bridge.at(name),
}));

import {
  MessageListLoadingProvider,
  MessageListProvider,
  MessagePaginationProvider,
  useMergeLiveMessage,
  useMessageList,
  useMessageLstCache,
} from '@/renderer/pages/conversation/Messages/hooks';
import { usePendingConfirmationsRecovery } from '@/renderer/pages/conversation/Messages/usePendingConfirmationsRecovery';
import { useAcpMessage } from '@/renderer/pages/conversation/platforms/acp/useAcpMessage';
import { useAionrsMessage } from '@/renderer/pages/conversation/platforms/aionrs/useAionrsMessage';
import { resetConversationRuntimeViewStoreForTest } from '@/renderer/pages/conversation/runtime/conversationRuntimeViewStore';
import { useConversationRuntimeView } from '@/renderer/pages/conversation/runtime/useConversationRuntimeView';

const GET = 'conversation.get';
const idle = { state: 'idle', can_send_message: true, has_task: true, is_processing: false, pending_confirmations: 0 };
const running = { ...idle, state: 'running', can_send_message: false, is_processing: true, turn_id: 'turn-1' };
let runtime: Record<string, unknown> = idle;

const wrapper = ({ children }: PropsWithChildren) => (
  <MessageListProvider value={[]}>
    <MessageListLoadingProvider>
      <MessagePaginationProvider>{children}</MessagePaginationProvider>
    </MessageListLoadingProvider>
  </MessageListProvider>
);
const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(20)));
const reconnect = () => act(async () => bridge.emit('realtime.reconnected'));
const frame = (type: string, data: unknown = '', msg_id = 'reply') =>
  act(async () => {
    const event = { conversation_id: 'chat', type, data, msg_id, turn_id: 'turn-1' };
    for (const path of ['conversation.responseStream', 'acpConversation.responseStream']) bridge.emit(path, event);
  });

const useCards = () => {
  usePendingConfirmationsRecovery('chat');
  return { list: useMessageList(), merge: useMergeLiveMessage() };
};

const card = (id: string) => ({ id, call_id: id, options: [], description: id });

const cards = (list: { type: string; content: unknown }[]) =>
  list.filter(({ type }) => type === 'permission').map(({ content }) => (content as { call_id: string }).call_id);

const stored = (content: string) => ({
  id: 'row',
  msg_id: 'reply',
  conversation_id: 'chat',
  type: 'text',
  position: 'left',
  status: 'finish',
  created_at: 1,
  content: { content },
});

describe('a chat after a gap in the connection', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    bridge.reset();
    resetConversationRuntimeViewStoreForTest();
    runtime = running;
    bridge.replies.set(GET, () => ({ id: 'chat', type: 'acp', extra: {}, runtime }));
    bridge.replies.set('conversation.confirmation.list', () => []);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('takes the next message when the answer has ended unheard, after one read for all who show the chat', async () => {
    const { result } = renderHook(() => [useConversationRuntimeView('chat'), useConversationRuntimeView('chat')]);
    await settle();
    expect(result.current[0]).toMatchObject({ isProcessing: true, canSendMessage: false });
    const before = bridge.asked(GET).length;

    runtime = idle;
    await reconnect();
    await settle();

    for (const view of result.current) expect(view).toMatchObject({ isProcessing: false, canSendMessage: true });
    expect(bridge.asked(GET)).toHaveLength(before + 1);
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(bridge.asked(GET)).toHaveLength(before + 1);
  });

  it('reads once per reconnect when the connection flaps, and believes only the newest answer', async () => {
    const { result } = renderHook(() => useConversationRuntimeView('chat'));
    await settle();
    const before = bridge.asked(GET).length;
    const answers: ((conversation: unknown) => void)[] = [];
    bridge.replies.set(GET, () => new Promise((resolve) => answers.push(resolve)));
    for (let gap = 0; gap < 3; gap += 1) act(() => bridge.emit('realtime.reconnected'));
    expect(bridge.asked(GET)).toHaveLength(before + 3);

    await act(async () => answers[2]({ id: 'chat', runtime: idle }));
    expect(result.current.isProcessing).toBe(false);
    // These were asked before the last gap.
    await act(async () => answers[0]({ id: 'chat', runtime: running }));
    await act(async () => answers[1]({ id: 'chat', runtime: running }));
    expect(result.current.isProcessing).toBe(false);
  });

  it('tries a read that failed twice more, and then waits for the next reconnect', async () => {
    const { result } = renderHook(() => useConversationRuntimeView('chat'));
    await settle();
    const before = bridge.asked(GET).length;
    bridge.replies.set(GET, () => Promise.reject(new TypeError('Failed to fetch')));
    await reconnect();
    await act(async () => void (await vi.advanceTimersByTimeAsync(600_000)));
    expect(bridge.asked(GET)).toHaveLength(before + 3);
    expect(result.current.isProcessing).toBe(true);

    bridge.replies.set(GET, () => ({ id: 'chat', runtime: idle }));
    await reconnect();
    await settle();
    expect(result.current.isProcessing).toBe(false);
  });

  it('does not take the answer over a message that was sent meanwhile', async () => {
    runtime = idle;
    const { result } = renderHook(() => useConversationRuntimeView('chat'));
    await settle();
    let answer!: (conversation: unknown) => void;
    bridge.replies.set(GET, () => new Promise((resolve) => (answer = resolve)));
    await reconnect();
    act(() => result.current.markSendStarted());
    await act(async () => answer({ id: 'chat', runtime: idle }));
    expect(result.current.isProcessing).toBe(true);
  });

  it.each([
    ['Aelix and other ACP agents', () => useAcpMessage('chat', { skipWarmup: true })],
    ['Aion CLI', () => useAionrsMessage('chat')],
  ])('ends the progress of an answer that has ended unheard: %s', async (_agent, useMessages) => {
    const { result } = renderHook(useMessages, { wrapper });
    await settle();
    await frame('start');
    expect(result.current.running).toBe(true);
    runtime = idle;
    await reconnect();
    await settle();
    expect(result.current.running).toBe(false);
    expect(result.current.turnStartedAtMs).toBeNull();
  });

  it.each([
    ['Aelix and other ACP agents', () => useAcpMessage('chat', { skipWarmup: true })],
    ['Aion CLI', () => useAionrsMessage('chat')],
  ])('shows an answer that has begun unheard, and keeps one that began meanwhile: %s', async (_agent, useMessages) => {
    runtime = idle;
    const { result } = renderHook(useMessages, { wrapper });
    await settle();
    runtime = running;
    await reconnect();
    await settle();
    expect(result.current.running).toBe(true);

    let answer!: (conversation: unknown) => void;
    bridge.replies.set(GET, () => new Promise((resolve) => (answer = resolve)));
    await reconnect();
    await frame('start');
    await act(async () => answer({ id: 'chat', runtime: idle }));
    expect(result.current.running).toBe(true);
  });

  it('does not wait for a tool of Aion CLI whose end was not heard', async () => {
    const { result } = renderHook(() => useAionrsMessage('chat'), { wrapper });
    await settle();
    await frame('tool_group', [{ call_id: 'call', name: 'shell', status: 'Executing' }]);
    await reconnect();
    await settle();
    await frame('content', 'done');
    await frame('finish');
    expect(result.current.running).toBe(false);
  });

  it('drops an approval that ended in the gap, shows one that came in it and keeps one that comes meanwhile', async () => {
    bridge.replies.set('conversation.confirmation.list', () => [card('ended'), card('open')]);
    const { result } = renderHook(useCards, { wrapper });
    await waitFor(() => expect(cards(result.current.list)).toEqual(['ended', 'open']));

    let answer!: (rows: unknown[]) => void;
    bridge.replies.set('conversation.confirmation.list', () => new Promise((resolve) => (answer = resolve)));
    await reconnect();
    await frame('permission', card('meanwhile'), 'meanwhile');
    act(() =>
      result.current.merge({
        id: 'live',
        msg_id: 'live',
        type: 'permission',
        position: 'left',
        conversation_id: 'chat',
        content: card('meanwhile') as never,
      })
    );
    await act(async () => answer([card('open'), card('came')]));
    await settle();
    expect(cards(result.current.list).toSorted()).toEqual(['came', 'meanwhile', 'open']);
  });

  it('leaves one card for each open approval of another ACP agent', async () => {
    const { result } = renderHook(useCards, { wrapper });
    await settle();
    for (const id of ['ended', 'open']) {
      act(() =>
        result.current.merge({
          id,
          type: 'acp_permission',
          position: 'left',
          conversation_id: 'chat',
          content: { tool_call: { tool_call_id: id }, options: [] } as never,
        })
      );
    }
    await settle();
    bridge.replies.set('conversation.confirmation.list', () => [card('open')]);
    await reconnect();
    await settle();
    expect(result.current.list.map(({ id }) => id)).toEqual(['open']);
  });

  it('keeps the questions of Aelix where they are, answered or not', async () => {
    const { result } = renderHook(useCards, { wrapper });
    await settle();
    for (const id of ['question:answered', 'question:open']) {
      act(() =>
        result.current.merge({
          id,
          msg_id: id,
          type: 'acp_permission',
          position: 'left',
          conversation_id: 'chat',
          content: { tool_call: { tool_call_id: 'call-' + id }, options: [] } as never,
        })
      );
    }
    await settle();
    // The Host lists a scoped question with the binding of its session.
    bridge.replies.set('conversation.confirmation.list', () => [
      { ...card('call-question:open'), bindingId: 'binding' },
    ]);
    await reconnect();
    await settle();
    expect(result.current.list.map(({ id }) => id)).toEqual(['question:answered', 'question:open']);
  });

  it('shows a whole long turn that ended in the gap, also when its last page knows nothing of the list', async () => {
    const tool = (index: number) => ({
      id: 'tool-' + index,
      msg_id: 'tool-' + index,
      conversation_id: 'chat',
      type: 'acp_tool_call',
      position: 'left',
      status: 'finish',
      created_at: 10 + index,
      content: { update: { tool_call_id: 'call-' + index, status: 'completed' } },
    });
    const rows = [
      { ...stored('question'), id: 'question', msg_id: 'question', position: 'right' },
      { ...stored('first words, and the rest'), created_at: 2 },
      ...Array.from({ length: 120 }, (_, index) => tool(index)),
    ];
    let known = 1;
    bridge.replies.set('database.getConversationMessages', ({ limit, before }: { limit: number; before?: string }) => {
      const end = before ? Number(before) : known;
      const start = Math.max(0, end - limit);
      const cursors = { oldest_cursor: String(start), newest_cursor: String(end) };
      return { items: rows.slice(start, end), ...cursors, has_more_before: start > 0, has_more_after: false };
    });
    const { result } = renderHook(
      () => {
        useMessageLstCache('chat');
        useAcpMessage('chat', { skipWarmup: true });
        return useMessageList();
      },
      { wrapper }
    );
    await settle();
    await frame('content', 'first words');
    await act(async () => void (await vi.advanceTimersByTimeAsync(200)));
    expect(result.current).toHaveLength(2);

    runtime = idle;
    known = rows.length;
    await reconnect();
    await settle();
    expect(result.current).toHaveLength(rows.length);
  });

  it('completes the words of an agent that keeps no history, after the gap and at the end of the turn', async () => {
    let rows: unknown[] = [];
    const page = 'database.getConversationMessages';
    bridge.replies.set(page, () => ({ items: rows, has_more_before: false, has_more_after: false }));
    const { result } = renderHook(
      () => {
        useMessageLstCache('chat');
        useAionrsMessage('chat');
        return useMessageList();
      },
      { wrapper }
    );
    await settle();
    const words = () => result.current.map(({ content }) => (content as { content: string }).content).join('|');
    await frame('content', 'one ');
    await act(async () => void (await vi.advanceTimersByTimeAsync(200)));
    // "two" is said in the gap. The answer goes on, so what the window has stays until the turn ends.
    await reconnect();
    await settle();
    await frame('content', 'three');
    await act(async () => void (await vi.advanceTimersByTimeAsync(200)));
    expect(words()).toBe('one three');

    runtime = idle;
    rows = [stored('one two three')];
    await act(async () =>
      bridge.emit('conversation.turnCompleted', { session_id: 'chat', turn_id: 'turn-1', runtime })
    );
    await settle();
    expect(words()).toBe('one two three');

    // The next turn begins and ends in one gap.
    rows = [stored('one two three'), { ...stored('four'), id: 'row-2', msg_id: 'reply-2', created_at: 2 }];
    await reconnect();
    await settle();
    expect(words()).toBe('one two three|four');
  });
});
