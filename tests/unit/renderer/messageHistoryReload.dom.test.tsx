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
  useLoadAnchorMessageWindow,
  useLoadPreviousMessagePage,
  useMessageList,
  useMessageListLoading,
  useMessageLstCache,
  useMessagePaginationState,
  useUpdateMessageList,
} from '@/renderer/pages/conversation/Messages/hooks';
import {
  ensureConversationRuntime,
  notifyConversationRuntimeReady,
  resetEnsureConversationRuntimeStateForTests,
} from '@/renderer/pages/conversation/utils/ensureConversationRuntime';

const CONVERSATION_ID = 'conversation-1';

const text = (id: string, content = id, position: 'left' | 'right' = 'left'): IMessageText => ({
  id,
  msg_id: id,
  type: 'text',
  conversation_id: CONVERSATION_ID,
  position,
  content: { content },
});
const numbered = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => text(String(from + index)));
const range = (from: number, to: number) => numbered(from, to).map((message) => message.id);

type Query = { limit: number; before?: string; anchor_message_id?: string };

/** The host's paging over `stored`, with row IDs as cursors. */
let stored: IMessageText[] = [];
const query = ({ limit, before, anchor_message_id }: Query) => {
  const at = (id: string) => stored.findIndex((message) => message.id === id);
  const end = before ? at(before) : anchor_message_id ? at(anchor_message_id) + limit / 2 : stored.length;
  const start = Math.max(end - limit, 0);
  const items = stored.slice(start, end);
  return {
    items,
    oldest_cursor: items[0]?.id ?? null,
    newest_cursor: items.at(-1)?.id ?? null,
    has_more_before: start > 0,
    has_more_after: end < stored.length,
  };
};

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
        loadAnchor: useLoadAnchorMessageWindow(CONVERSATION_ID),
        update: useUpdateMessageList(),
      };
    },
    { wrapper }
  ).result;
type Chat = ReturnType<typeof openChat>;

const flush = () => act(async () => {});
const scrollUp = async (chat: Chat, pages: number) => {
  for (let page = 0; page < pages; page += 1) {
    // eslint-disable-next-line no-await-in-loop -- each page starts at the previous one
    await act(async () => void (await chat.current.loadPrevious()));
  }
};
const loadSession = (recovered = true) =>
  act(async () => {
    mocks.ensure.mockResolvedValueOnce({ recovered, config_options: [] });
    await ensureConversationRuntime(CONVERSATION_ID);
  });
const shown = (chat: Chat) => chat.current.messages.map((message) => (message as IMessageText).content.content);

// A turn of this app run, and the same turn after the agent replayed it.
const earlier = [text('live-question', 'Question', 'right'), text('live-answer', 'Answer')];
const replayed = [text('native-1', 'Question', 'right'), text('native-2', 'Answer')];
const terminal = [text('native-3', 'Asked in a terminal', 'right'), text('native-4', 'Answered there')];
const all = ['Question', 'Answer', 'Asked in a terminal', 'Answered there'];

describe('messages that the agent keeps', () => {
  beforeEach(() => {
    mocks.ensure.mockReset();
    mocks.page.mockReset().mockImplementation(async (params: Query) => query(params));
    resetEnsureConversationRuntimeStateForTests();
    stored = earlier;
  });

  it('shows a turn that a terminal client added, and no message twice', async () => {
    const chat = openChat();
    await flush();
    expect(shown(chat)).toEqual(['Question', 'Answer']);

    stored = [...replayed, ...terminal];
    await loadSession();
    expect(shown(chat)).toEqual(all);
    expect(chat.current.pagination).toMatchObject({ oldestCursor: 'native-1', hasMoreBefore: false });
  });

  // Studio #177: the app quit before the host stored the last reply, but native had it.
  it('brings back a reply that the last app run could not store', async () => {
    stored = [...earlier, text('5855caed', 'Second question', 'right')];
    const chat = openChat();
    await flush();
    expect(shown(chat)).toHaveLength(3);

    const contents = ['Question', 'Answer', 'Second question', 'Second answer'];
    stored = contents.map((content, index) => text(`acp-transcript-${index}`, content, index % 2 ? 'left' : 'right'));
    await loadSession();
    expect(shown(chat)).toEqual(contents);
    expect(chat.current.messages.every((message) => message.id.startsWith('acp-transcript-'))).toBe(true);
  });

  it('also looks when another client had started the agent, and after a restart', async () => {
    const chat = openChat();
    await flush();
    stored = [...replayed, ...terminal];
    await loadSession(false);
    expect(shown(chat)).toEqual(all);

    stored = [...stored, text('native-5', 'After the restart')];
    await act(async () => notifyConversationRuntimeReady(CONVERSATION_ID));
    expect(shown(chat)).toEqual([...all, 'After the restart']);
  });

  it('leaves the messages of other agents alone', async () => {
    const chat = openChat(false);
    await flush();
    stored = [...replayed, ...terminal];
    await loadSession();
    expect(shown(chat)).toEqual(['Question', 'Answer']);
    expect(mocks.page).toHaveBeenCalledTimes(1);
  });

  describe('that the user opened', () => {
    beforeEach(() => {
      stored = numbered(1, 400);
    });

    it('keeps older pages when nothing changed', async () => {
      const chat = openChat();
      await flush();
      await scrollUp(chat, 5);
      const { messages, pagination } = chat.current;
      expect(shown(chat)).toEqual(range(101, 400));

      await loadSession();
      expect(chat.current.messages).toBe(messages);
      expect(chat.current.pagination).toEqual(pagination);
    });

    it.each([
      [30, range(251, 430)],
      // More than one page behind: the row that is still shown is found further back.
      [80, range(251, 480)],
    ])('keeps older pages when a terminal client added %i messages', async (added, expected) => {
      const chat = openChat();
      await flush();
      await scrollUp(chat, 2);
      stored = numbered(1, 400 + added);
      await loadSession();
      expect(shown(chat)).toEqual(expected);

      await scrollUp(chat, 1);
      expect(shown(chat)).toEqual([...range(201, 250), ...expected]);
    });

    it('keeps a search position', async () => {
      const chat = openChat();
      await flush();
      await act(async () => void (await chat.current.loadAnchor('40')));
      const position = range(15, 64);
      expect(shown(chat)).toEqual([...position, ...range(351, 400)]);

      await loadSession();
      expect(shown(chat)).toEqual([...position, ...range(351, 400)]);
      stored = numbered(1, 401);
      await loadSession();
      expect(shown(chat)).toEqual([...position, ...range(351, 401)]);
    });

    it('keeps a search position when the new page starts in the gap behind it', async () => {
      const live = [text('live-399'), text('live-400')];
      stored = [...numbered(1, 398), ...live];
      const chat = openChat();
      await flush();
      await act(async () => void (await chat.current.loadAnchor('40')));
      stored = numbered(1, 448);
      await loadSession();
      expect(shown(chat)).toEqual([...range(15, 64), ...range(349, 448)]);
    });

    it('keeps a search position when every message got a new ID', async () => {
      const chat = openChat();
      await flush();
      await act(async () => void (await chat.current.loadAnchor('40')));
      const list = shown(chat);
      stored = stored.map((message) => text(`native-${message.id}`));
      await loadSession();
      expect(shown(chat)).toEqual(list);
    });

    it('replaces as many messages as were open when every message got a new ID', async () => {
      const chat = openChat();
      await flush();
      await scrollUp(chat, 2);
      stored = stored.map((message) => text(`native-${message.id}`));
      await loadSession();
      expect(shown(chat)).toEqual(range(251, 400).map((id) => `native-${id}`));
    });
  });

  it('keeps the messages of a turn that already runs', async () => {
    const question = text('question-2', 'Next question', 'right');
    stored = [...earlier, question];
    const chat = openChat();
    await flush();
    act(() => chat.current.update((list) => [...list, text('reply-2', 'A reply that is')]));

    stored = [...replayed, question];
    const refresh = deferred<ReturnType<typeof query>>();
    mocks.page.mockReturnValueOnce(refresh.promise);
    await loadSession();
    act(() => chat.current.update((list) => [...list, text('steer', 'Sent while loading', 'right')]));
    await act(async () => refresh.resolve(query({ limit: 50 })));
    expect(shown(chat)).toEqual(['Question', 'Answer', 'Next question', 'A reply that is', 'Sent while loading']);
  });

  it('keeps only what arrived after the request when the last stored message is new', async () => {
    const chat = openChat();
    await flush();
    stored = [...replayed, ...terminal];
    const refresh = deferred<ReturnType<typeof query>>();
    mocks.page.mockReturnValueOnce(refresh.promise);
    await loadSession();
    act(() => chat.current.update((list) => [...list, text('steer', 'Sent while loading', 'right')]));
    await act(async () => refresh.resolve(query({ limit: 50 })));
    expect(shown(chat)).toEqual([...all, 'Sent while loading']);
  });

  it('stays in the loading state while the agent still has to deliver the first messages', async () => {
    stored = [];
    const start = deferred<{ recovered: boolean }>();
    mocks.ensure.mockReturnValueOnce(start.promise);
    const runtime = ensureConversationRuntime(CONVERSATION_ID);
    const chat = openChat();
    await flush();
    expect(chat.current).toMatchObject({ messages: [], isLoading: true });

    stored = terminal;
    await act(async () => {
      start.resolve({ recovered: true });
      await runtime;
    });
    expect(shown(chat)).toEqual(['Asked in a terminal', 'Answered there']);
    expect(chat.current.isLoading).toBe(false);
  });

  it('ends the loading state when the agent does not start', async () => {
    stored = [];
    const start = deferred<never>();
    mocks.ensure.mockReturnValueOnce(start.promise);
    const runtime = ensureConversationRuntime(CONVERSATION_ID).catch(() => 'refused');
    const chat = openChat();
    await flush();
    await act(async () => {
      start.reject(new Error('The session is open in the CLI'));
      await runtime;
    });
    expect(chat.current).toMatchObject({ messages: [], isLoading: false });
  });

  describe('when requests overlap', () => {
    it('ignores a first page that arrives after the new one, and tries a failed one again', async () => {
      const first = deferred<ReturnType<typeof query>>();
      const refresh = deferred<ReturnType<typeof query>>();
      mocks.page.mockReturnValueOnce(first.promise).mockReturnValueOnce(refresh.promise);
      const chat = openChat();
      await loadSession();
      await act(async () => first.resolve(query({ limit: 50 })));
      expect(chat.current).toMatchObject({ messages: [], isLoading: true });

      stored = [...replayed, ...terminal];
      await act(async () => refresh.reject(new Error('offline')));
      expect(shown(chat)).toEqual(all);
      expect(chat.current.isLoading).toBe(false);
    });

    it('takes a first page that has just arrived for replaceable', async () => {
      const first = deferred<ReturnType<typeof query>>();
      mocks.page.mockReturnValueOnce(first.promise);
      const chat = openChat();
      const page = query({ limit: 50 });
      stored = [...replayed, ...terminal];
      // Both happen before React renders the first page.
      await act(async () => {
        first.resolve(page);
        await first.promise;
        await Promise.resolve();
        notifyConversationRuntimeReady(CONVERSATION_ID);
      });
      expect(shown(chat)).toEqual(all);
    });

    it.each(['before', 'after'])('shows no message twice when an older page arrives %s the new one', async (order) => {
      const lives = Array.from({ length: 60 }, (_, index) => text(`live-${index}`));
      stored = lives;
      const chat = openChat();
      await flush();
      const older = deferred<ReturnType<typeof query>>();
      const refresh = deferred<ReturnType<typeof query>>();
      mocks.page.mockReturnValueOnce(older.promise).mockReturnValueOnce(refresh.promise);
      const olderPage = query({ limit: 50, before: 'live-10' });
      act(() => void chat.current.loadPrevious());
      await loadSession();

      stored = lives.map((message) => text(`native-${message.id}`));
      const steps = [async () => older.resolve(olderPage), async () => refresh.resolve(query({ limit: 50 }))];
      for (const step of order === 'before' ? steps : steps.toReversed()) {
        // eslint-disable-next-line no-await-in-loop -- the order is what is tested
        await act(step);
      }
      expect(shown(chat).every((id) => id.startsWith('native-'))).toBe(true);
      await scrollUp(chat, 1);
      expect(shown(chat)).toEqual(stored.map((message) => message.id));
    });
  });
});
