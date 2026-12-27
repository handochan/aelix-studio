/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { type PropsWithChildren } from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IMessageText } from '@/common/chat/chatLib';

const mocks = vi.hoisted(() => ({ ensure: vi.fn(), page: vi.fn() }));

vi.mock('@/common', () => {
  const silent = { on: () => () => {} };
  return {
    ipcBridge: {
      conversation: {
        ensureRuntime: { invoke: mocks.ensure },
        userCreated: silent,
        statusChanged: silent,
        turnCompleted: silent,
      },
      database: { getConversationMessages: { invoke: mocks.page } },
    },
  };
});

import {
  MessageListLoadingProvider,
  MessageListProvider,
  MessagePaginationProvider,
  useLoadPreviousMessagePage,
  useMessageList,
  useMessageListLoading,
  useMessageLstCache,
  useMessagePaginationState,
  useUpdateMessageList,
} from '@/renderer/pages/conversation/Messages/hooks';
import {
  ensureConversationRuntime,
  resetEnsureConversationRuntimeStateForTests,
} from '@/renderer/pages/conversation/utils/ensureConversationRuntime';

const CONVERSATION_ID = 'conversation-1';

const text = (id: string, position: 'left' | 'right', content: string, msg_id = id): IMessageText => ({
  id,
  msg_id,
  type: 'text',
  conversation_id: CONVERSATION_ID,
  position,
  content: { content },
});

const page = (items: IMessageText[], oldest_cursor = items[0]?.id ?? null) => ({
  items,
  oldest_cursor,
  newest_cursor: items.at(-1)?.id ?? null,
  has_more_before: true,
  has_more_after: false,
});

// The rows of the last app run, and the same turn after the agent replayed it
// together with a turn that a terminal client added.
const earlier = [text('live-question', 'right', 'Question'), text('live-answer', 'left', 'Answer')];
const replayed = [text('native-1', 'right', 'Question'), text('native-2', 'left', 'Answer')];
const terminal = [text('native-3', 'right', 'Asked in a terminal'), text('native-4', 'left', 'Answered there')];

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
};

const wrapper = ({ children }: PropsWithChildren): JSX.Element => (
  <MessageListLoadingProvider value={false}>
    <MessagePaginationProvider
      value={{ hasMoreBefore: false, hasMoreAfter: false, isLoadingBefore: false, isLoadingAnchor: false }}
    >
      <MessageListProvider value={[]}>{children}</MessageListProvider>
    </MessagePaginationProvider>
  </MessageListLoadingProvider>
);

const openChat = (agentKeepsHistory = true) =>
  renderHook(
    () => {
      useMessageLstCache(CONVERSATION_ID, agentKeepsHistory);
      return {
        messages: useMessageList(),
        isLoading: useMessageListLoading(),
        pagination: useMessagePaginationState(),
        loadPrevious: useLoadPreviousMessagePage(CONVERSATION_ID),
        update: useUpdateMessageList(),
      };
    },
    { wrapper }
  ).result;

const flush = () => act(async () => {});
const startAgent = (recovered = true) =>
  act(async () => {
    mocks.ensure.mockResolvedValueOnce({ recovered, config_options: [] });
    await ensureConversationRuntime(CONVERSATION_ID);
  });
const shown = (chat: ReturnType<typeof openChat>) =>
  chat.current.messages.map((message) => (message as IMessageText).content.content);

describe('messages that the agent rewrites when it starts', () => {
  beforeEach(() => {
    mocks.ensure.mockReset();
    mocks.page.mockReset();
    resetEnsureConversationRuntimeStateForTests();
  });

  it('shows a turn that a terminal client added, and no message twice', async () => {
    mocks.page.mockResolvedValueOnce(page(earlier)).mockResolvedValueOnce(page([...replayed, ...terminal]));
    const chat = openChat();
    await flush();
    expect(shown(chat)).toEqual(['Question', 'Answer']);

    await startAgent();
    expect(shown(chat)).toEqual(['Question', 'Answer', 'Asked in a terminal', 'Answered there']);
    expect(chat.current.pagination.oldestCursor).toBe('native-1');
  });

  // Studio #177: the app quit before the host stored the last reply, but native had it.
  it('brings back a reply that the last app run could not store', async () => {
    const question = text('5855caed', 'right', 'Second question');
    const natives = ['Question', 'Answer', 'Second question', 'Second answer'].map((content, index) =>
      text(`acp-transcript-${index}`, index % 2 ? 'left' : 'right', content)
    );
    mocks.page.mockResolvedValueOnce(page([...earlier, question])).mockResolvedValueOnce(page(natives));
    const chat = openChat();
    await flush();
    expect(shown(chat)).toHaveLength(3);

    await startAgent();
    expect(shown(chat)).toEqual(['Question', 'Answer', 'Second question', 'Second answer']);
    expect(chat.current.messages.every((message) => message.id.startsWith('acp-transcript-'))).toBe(true);
  });

  it('does not load again when the agent was already running or keeps no history', async () => {
    mocks.page.mockResolvedValue(page(earlier));
    openChat();
    openChat(false);
    await flush();
    await startAgent(false);
    expect(mocks.page).toHaveBeenCalledTimes(2);

    resetEnsureConversationRuntimeStateForTests();
    await startAgent();
    expect(mocks.page).toHaveBeenCalledTimes(2);
  });

  it('keeps the messages of a turn that already runs', async () => {
    const reload = deferred<ReturnType<typeof page>>();
    const question = text('question-2', 'right', 'Next question');
    mocks.page.mockResolvedValueOnce(page([...earlier, question])).mockReturnValueOnce(reload.promise);
    const chat = openChat();
    await flush();
    act(() => chat.current.update((list) => [...list, text('reply-2', 'left', 'A reply that is')]));

    await startAgent();
    act(() => chat.current.update((list) => [...list, text('steer', 'right', 'Sent while loading')]));
    await act(async () => reload.resolve(page([...replayed, question])));
    expect(shown(chat)).toEqual(['Question', 'Answer', 'Next question', 'A reply that is', 'Sent while loading']);
  });

  it('stays in the loading state while the agent still has to deliver the first messages', async () => {
    const start = deferred<{ recovered: boolean }>();
    mocks.ensure.mockReturnValueOnce(start.promise);
    mocks.page.mockResolvedValueOnce(page([])).mockResolvedValueOnce(page(terminal));
    const runtime = ensureConversationRuntime(CONVERSATION_ID);
    const chat = openChat();
    await flush();
    expect(chat.current).toMatchObject({ messages: [], isLoading: true });

    await act(async () => {
      start.resolve({ recovered: true });
      await runtime;
    });
    expect(shown(chat)).toEqual(['Asked in a terminal', 'Answered there']);
    expect(chat.current.isLoading).toBe(false);
  });

  it('ends the loading state when the agent does not start', async () => {
    const start = deferred<never>();
    mocks.ensure.mockReturnValueOnce(start.promise);
    mocks.page.mockResolvedValueOnce(page([]));
    const runtime = ensureConversationRuntime(CONVERSATION_ID).catch(() => 'refused');
    const chat = openChat();
    await flush();
    await act(async () => {
      start.reject(new Error('The session is open in the CLI'));
      await runtime;
    });
    expect(chat.current).toMatchObject({ messages: [], isLoading: false });
  });

  it('ignores a first page that arrives after the new one', async () => {
    const first = deferred<ReturnType<typeof page>>();
    const reload = deferred<ReturnType<typeof page>>();
    mocks.page.mockReturnValueOnce(first.promise).mockReturnValueOnce(reload.promise);
    const chat = openChat();
    await startAgent();
    await act(async () => first.resolve(page(earlier)));
    expect(chat.current.isLoading).toBe(true);

    await act(async () => reload.resolve(page([...replayed, ...terminal])));
    expect(shown(chat)).toEqual(['Question', 'Answer', 'Asked in a terminal', 'Answered there']);
    expect(chat.current.isLoading).toBe(false);
  });

  it('ignores an older page that was requested for the replaced messages', async () => {
    const older = deferred<ReturnType<typeof page>>();
    mocks.page
      .mockResolvedValueOnce(page(earlier))
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(page(replayed));
    const chat = openChat();
    await flush();
    let loaded: Promise<boolean> | undefined;
    act(() => {
      loaded = chat.current.loadPrevious();
    });
    await startAgent();
    await act(async () => older.resolve(page([text('live-older', 'left', 'Older')])));
    expect(await loaded).toBe(false);
    expect(shown(chat)).toEqual(['Question', 'Answer']);
    expect(chat.current.pagination).toMatchObject({ oldestCursor: 'native-1', isLoadingBefore: false });
  });
});
