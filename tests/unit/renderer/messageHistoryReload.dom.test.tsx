/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { type PropsWithChildren } from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { transformMessage, type TMessage } from '@/common/chat/chatLib';

const mocks = vi.hoisted(() => ({
  ensure: vi.fn(),
  page: vi.fn(),
  /** What the host says. A window can have missed the start or the end of a turn. */
  isRunning: false,
  hasTask: true,
  frame: undefined as undefined | ((frame: { conversation_id: string; type: string }) => void),
  reconnected: undefined as undefined | (() => void),
  userCreated: undefined as undefined | ((message: unknown) => void),
  turnCompleted: undefined as undefined | ((turn: unknown) => void),
}));

vi.mock('@/common', () => {
  const silent = { on: () => () => {} };
  return {
    ipcBridge: {
      conversation: {
        ensureRuntime: { invoke: mocks.ensure },
        get: { invoke: async () => ({ runtime: { is_processing: mocks.isRunning, has_task: mocks.hasTask } }) },
        responseStream: { on: (listener: typeof mocks.frame) => ((mocks.frame = listener), () => {}) },
        userCreated: { on: (listener: (message: unknown) => void) => ((mocks.userCreated = listener), () => {}) },
        statusChanged: silent,
        turnCompleted: { on: (listener: (turn: unknown) => void) => ((mocks.turnCompleted = listener), () => {}) },
      },
      database: { getConversationMessages: { invoke: mocks.page } },
    },
  };
});

vi.mock('@/common/adapter/httpBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/common/adapter/httpBridge')>()),
  wsEmitter: () => ({ on: (listener: () => void) => ((mocks.reconnected = listener), () => {}) }),
}));

import {
  MessageListLoadingProvider,
  MessageListProvider,
  MessagePaginationProvider,
  useLoadAnchorMessageWindow,
  useLoadPreviousMessagePage,
  useMergeLiveMessage,
  useMessageList,
  useMessageListLoading,
  useMessageLstCache,
  useMessagePaginationState,
} from '@/renderer/pages/conversation/Messages/hooks';
import {
  ensureConversationRuntime,
  notifyConversationRuntimeReady,
  resetEnsureConversationRuntimeStateForTests,
} from '@/renderer/pages/conversation/utils/ensureConversationRuntime';

const CONVERSATION_ID = 'conversation-1';
const base = { conversation_id: CONVERSATION_ID, position: 'left', status: 'finish' } as const;

// Rows as the host stores them: their `id` is also their `msg_id`.
const text = (id: string, content = id, position: 'left' | 'right' = 'left') =>
  ({ ...base, id, msg_id: id, type: 'text', position, content: { content } }) as TMessage;
const tool = (id: string, status = 'completed') => ({
  session_id: 'session',
  update: { session_update: 'tool_call', tool_call_id: id, title: id, kind: 'execute', status },
});
const toolRow = (id: string, status?: string) =>
  ({ ...base, id, msg_id: id, type: 'acp_tool_call', content: tool(id, status) }) as unknown as TMessage;
const notice = (content: string) =>
  ({ ...text(`row-${content}`), msg_id: undefined, type: 'tips', content: { content, type: 'warning' } }) as TMessage;
/** The host is still writing this row. */
const unfinished = (row: TMessage) => ({ ...row, status: 'work' }) as TMessage;
/** A row that the host wrote when the agent loaded its session. */
const replayed = (id: string | number, content = String(id), position?: 'left' | 'right') =>
  text(`acp-transcript-${id}`, content, position);
const replayedTool = (id: string) =>
  ({ ...toolRow(id), id: `acp-transcript-${id}`, msg_id: `acp-transcript-${id}` }) as TMessage;
const replayedRange = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => replayed(from + index));
const range = (from: number, to: number) => replayedRange(from, to).map(label);

const label = (message: TMessage): string => {
  if (message.type === 'text' || message.type === 'thinking' || message.type === 'tips') return message.content.content;
  return message.type === 'acp_tool_call' ? `${message.content.update.tool_call_id}` : message.type;
};

let clock = 0;
let stored: TMessage[] = [];
const store = (...rows: TMessage[]) => {
  stored = [...stored, ...rows.map((row) => ({ ...row, created_at: (clock += 1_000) }))];
};
/**
 * The agent loads its session. These rows take the place of the texts and tool cards before the last `turn` rows. As
 * in the host, all get new times within the same span, unless rows are only added or the agent knows the times.
 */
const load = (rows: TMessage[], turn = 0) => {
  const running = stored.splice(stored.length - turn);
  const notices = stored.filter((row) => row.type === 'tips');
  const old = stored.filter((row) => row.type !== 'tips');
  const isAddition = old.length > 0 && old.every((row, index) => row.id === rows[index]?.id);
  const [first, last] = [old[0]?.created_at ?? clock, old.at(-1)?.created_at ?? clock];
  const nextTime = (index: number) =>
    isAddition
      ? (old[index]?.created_at ?? last + index - old.length + 1)
      : first + ((last - first) * index) / Math.max(rows.length - 1, 1);
  const loaded = rows.map((row, index) => ({ ...row, created_at: row.created_at ?? nextTime(index) }));
  stored = [...[...loaded, ...notices].toSorted((a, b) => a.created_at! - b.created_at!), ...running];
};

const timeOf = (index: number) => ({ created_at: stored[index].created_at });

type Query = { limit: number; before?: string; anchor_message_id?: string };

/** The host's paging over `stored`, with row IDs as cursors. */
const query = ({ limit, before, anchor_message_id }: Query) => {
  const at = (id: string) => stored.findIndex((message) => message.id === id);
  const anchorEnd = () => Math.min(at(anchor_message_id!) + limit / 2, stored.length);
  const end = before ? at(before) : anchor_message_id ? anchorEnd() : stored.length;
  const start = Math.max(end - limit, 0);
  const items = stored.slice(start, end).map((message) => ({ ...message }));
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

const renderChat = (agentKeepsHistory = true) =>
  renderHook(
    () => {
      useMessageLstCache(CONVERSATION_ID, agentKeepsHistory);
      return {
        messages: useMessageList(),
        isLoading: useMessageListLoading(),
        pagination: useMessagePaginationState(),
        loadPrevious: useLoadPreviousMessagePage(CONVERSATION_ID),
        loadAnchor: useLoadAnchorMessageWindow(CONVERSATION_ID),
        merge: useMergeLiveMessage(),
      };
    },
    { wrapper }
  ).result;
type Chat = ReturnType<typeof renderChat>;

/** Let the batched live frames through, too. */
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 10))));
const openChat = async (agentKeepsHistory = true) => {
  const chat = renderChat(agentKeepsHistory);
  await settle();
  return chat;
};
const scrollUp = async (chat: Chat, pages: number) => {
  for (let page = 0; page < pages; page += 1) {
    // eslint-disable-next-line no-await-in-loop -- each page starts at the previous one
    await act(async () => void (await chat.current.loadPrevious()));
  }
};
const openSearchHit = (chat: Chat, id: string) => act(async () => void (await chat.current.loadAnchor(id)));
const refresh = async (recovered = false) => {
  mocks.ensure.mockResolvedValueOnce({ recovered, config_options: [] });
  await act(() => ensureConversationRuntime(CONVERSATION_ID));
  await settle();
};
/** What the user sees: the chat sorts its messages by time. */
const shown = (chat: Chat) =>
  chat.current.messages.toSorted((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0)).map(label);

/** A frame of the live stream. A turn shares one `msg_id`, except for its later texts and thinking blocks. */
const frame = (type: string, msg_id: string, data: unknown) =>
  transformMessage({
    type,
    msg_id,
    conversation_id: CONVERSATION_ID,
    data,
    created_at: (clock += 1_000),
  } as never);
const stream = async (chat: Chat, type: string, msg_id: string, data: unknown) => {
  act(() => {
    mocks.frame?.({ conversation_id: CONVERSATION_ID, type });
    chat.current.merge(frame(type, msg_id, data));
  });
  await settle();
};
/** The end of a reply. A turn of the user has another one behind it. */
const finish = async () => {
  act(() => mocks.frame?.({ conversation_id: CONVERSATION_ID, type: 'finish' }));
  await settle();
};
const reconnect = async () => {
  act(() => mocks.reconnected?.());
  await settle();
};
/** Finished tool calls of the running turn. */
const streamCalls = async (chat: Chat, count: number) => {
  const calls = Array.from({ length: count }, (_, index) => `call-${index}`);
  act(() => calls.forEach((call) => chat.current.merge(frame('acp_tool_call', 'turn', tool(call)))));
  await settle();
  store(...calls.map((call) => toolRow(call)));
  return calls;
};
/** The agent opens a tool card and asks. The approval card takes the place of the tool card. */
const askFor = async (chat: Chat, call: string, turn: string) => {
  await stream(chat, 'acp_tool_call', turn, tool(call, 'in_progress'));
  store(unfinished(toolRow(call, 'in_progress')));
  await stream(chat, 'acp_permission', turn, { tool_call: { tool_call_id: call }, options: [] });
};
/** `QuestionRows` marks the place of a child's question. */
const askForChild = (chat: Chat) => {
  const content = { session_id: '', options: [], tool_call: { tool_call_id: 'child-1:call-1' } };
  const row = { ...base, id: 'question:7', msg_id: '7', type: 'acp_permission', content, created_at: (clock += 1_000) };
  act(() => chat.current.merge(row as TMessage, true));
};
const send = async (id: string, content: string) => {
  mocks.isRunning = true;
  store(text(id, content, 'right'));
  act(() => mocks.userCreated?.({ ...base, msg_id: id, position: 'right', content, created_at: clock }));
  await settle();
};
const endTurn = async () => {
  await finish();
  mocks.isRunning = false;
  act(() => mocks.turnCompleted?.({ session_id: CONVERSATION_ID, turn_id: 'turn' }));
  await settle();
};

// A turn of this app run, and the same turn after the agent replayed it.
const earlier = [text('live-question', 'Question', 'right'), text('live-answer', 'Answer')];
const replayedEarlier = [replayed('a', 'Question', 'right'), replayed('b', 'Answer')];
const terminal = [replayed('c', 'Asked in a terminal', 'right'), replayed('d', 'Answered there')];
const all = ['Question', 'Answer', 'Asked in a terminal', 'Answered there'];

describe('messages that the agent keeps', () => {
  beforeEach(() => {
    mocks.ensure.mockReset();
    mocks.page.mockReset().mockImplementation(async (params: Query) => query(params));
    resetEnsureConversationRuntimeStateForTests();
    mocks.isRunning = false;
    mocks.hasTask = true;
    clock = 0;
    stored = [];
    store(...earlier);
  });

  it('shows a turn that a terminal client added, and no message twice', async () => {
    const chat = await openChat();
    expect(shown(chat)).toEqual(['Question', 'Answer']);

    load([...replayedEarlier, ...terminal]);
    await refresh(true);
    expect(shown(chat)).toEqual(all);
    expect(chat.current.pagination).toMatchObject({ oldestCursor: 'acp-transcript-a', hasMoreBefore: false });
  });

  // Studio #177: the app quit before the host stored the last reply, but native had it.
  it('brings back a reply that the last app run could not store', async () => {
    store(text('5855caed', 'Second question', 'right'));
    const chat = await openChat();
    expect(shown(chat)).toHaveLength(3);

    load([...replayedEarlier, replayed('e', 'Second question', 'right'), replayed('f', 'Second answer')]);
    await refresh(true);
    expect(shown(chat)).toEqual(['Question', 'Answer', 'Second question', 'Second answer']);
  });

  it('also looks when another client had started the agent, and after a restart', async () => {
    const chat = await openChat();
    load([...replayedEarlier, ...terminal]);
    await refresh();
    expect(shown(chat)).toEqual(all);

    load([...stored, replayed('e', 'After the restart')]);
    act(() => notifyConversationRuntimeReady(CONVERSATION_ID));
    await settle();
    expect(shown(chat)).toEqual([...all, 'After the restart']);
  });

  it.each([
    ['and took another branch', [replayed('e', 'Another branch')]],
    ['and added nothing', []],
  ])('leaves out the turns that a terminal client went back from %s', async (_name, added) => {
    load([...replayedEarlier, ...terminal]);
    const chat = await openChat();
    load([...replayedEarlier, ...added]);
    await refresh(true);
    expect(shown(chat)).toEqual(['Question', 'Answer', ...added.map(label)]);
  });

  it.each([
    ['and the others keep their times', (rows: TMessage[]) => rows.map((row, index) => ({ ...row, ...timeOf(index) }))],
    ['and the others get new times', (rows: TMessage[]) => rows],
  ])('leaves out a turn of this app run that a terminal client took back, %s', async (_name, withTimes) => {
    stored = [];
    store(...replayedEarlier);
    const chat = await openChat();
    await send('question-2', 'Taken back');
    await stream(chat, 'content', 'turn', 'Gone, too');
    store(text('turn', 'Gone, too'));
    await endTurn();
    expect(shown(chat)).toEqual(['Question', 'Answer', 'Taken back', 'Gone, too']);

    load(withTimes(replayedEarlier));
    await refresh(true);
    expect(shown(chat)).toEqual(['Question', 'Answer']);
  });

  it('empties the chat when a terminal client took back its only turn', async () => {
    stored = [];
    const chat = await openChat();
    await send('question', 'Taken back');
    await stream(chat, 'content', 'turn', 'Gone, too');
    await endTurn();
    stored = [];
    await refresh(true);
    expect(shown(chat)).toEqual([]);
  });

  it('leaves them out below a notice, too, which the host never replaces', async () => {
    store(notice('Almost out of credit'), text('live-question-2', 'Second question', 'right'), text('live-answer-2'));
    const chat = await openChat();
    load(replayedEarlier.map((row, index) => ({ ...row, ...timeOf(index) })));
    await refresh(true);
    expect(shown(chat)).toEqual(['Question', 'Answer', 'Almost out of credit']);
  });

  it('does not repeat a notice, which the host stores under another ID', async () => {
    const chat = await openChat();
    await send('question-2', 'Do it');
    await stream(chat, 'tips', 'turn', { content: 'Out of credit', type: 'warning' });
    store(notice('Out of credit'));
    await refresh();
    await endTurn();
    expect(shown(chat)).toEqual(['Question', 'Answer', 'Do it', 'Out of credit']);
  });

  it('leaves an old notice to its own page when many messages were added', async () => {
    stored = [];
    store(notice('Old notice'), ...range(1, 60).map((content) => text(content)));
    const chat = await openChat();
    await scrollUp(chat, 1);
    expect(shown(chat)).toEqual(['Old notice', ...range(1, 60)]);

    load(replayedRange(1, 200));
    await refresh();
    const list = shown(chat);
    expect(list).toEqual(range(201 - list.length, 200));
    await scrollUp(chat, 3);
    expect(shown(chat)).toEqual(['Old notice', ...range(1, 200)]);
  });

  it('leaves the messages of other agents alone', async () => {
    const chat = await openChat(false);
    load([...replayedEarlier, ...terminal]);
    await refresh(true);
    expect(shown(chat)).toEqual(['Question', 'Answer']);
    expect(mocks.page).toHaveBeenCalledTimes(1);
  });

  describe('while a turn runs', () => {
    const cards = [
      ['permission', { id: 'call-1', call_id: 'call-1', options: [], description: 'Allow?' }],
      ['acp_permission', { id: 'call-1', call_id: 'call-1', options: [], description: 'Allow?' }],
      ['ask', { session_id: 'session', request_id: 'request-1', questions: [] }],
    ] as const;
    /** A finished tool, one that asks, and one behind the card. The host stores neither cards nor running thinking. */
    const startTurn = async (chat: Chat, [type, content]: (typeof cards)[number]) => {
      await send('question-2', 'Do it');
      await stream(chat, 'acp_tool_call', 'turn', tool('call-0'));
      act(() => chat.current.merge(frame(type, 'turn', content), true));
      await stream(chat, 'acp_tool_call', 'turn', tool('call-1', 'in_progress'));
      store(toolRow('call-0'), unfinished(toolRow('call-1', 'in_progress')));
      return ['Do it', 'call-0', type, 'call-1'];
    };

    it.each(cards)('keeps a waiting %s card, and the list as it is', async (...card) => {
      const chat = await openChat();
      const turn = await startTurn(chat, card as (typeof cards)[number]);
      const { messages } = chat.current;
      expect(shown(chat)).toEqual(['Question', 'Answer', ...turn]);
      await refresh();
      expect(chat.current.messages).toBe(messages);
    });

    it.each(cards)('keeps a waiting %s card, and shows older news when the turn ends', async (...card) => {
      const chat = await openChat();
      const turn = await startTurn(chat, card as (typeof cards)[number]);
      load([...replayedEarlier, ...terminal], 3);
      const { messages } = chat.current;
      await refresh();
      expect(chat.current.messages).toBe(messages);
      await endTurn();
      expect(shown(chat)).toEqual([...all, ...turn]);
    });

    it.each([
      ['a reply', 'content', 'The answer is ', '42.'],
      ['a thinking block', 'thinking', { content: 'The answer is ', status: 'thinking' }, { content: '42.' }],
    ])('does not cut off the start of %s', async (_name, type, start, rest) => {
      const chat = await openChat();
      const turn = await startTurn(chat, cards[0]);
      await stream(chat, type, 'segment-2', start);
      load(replayedEarlier, 3);
      await refresh();
      await stream(chat, type, 'segment-2', rest);
      expect(shown(chat)).toEqual(['Question', 'Answer', ...turn, 'The answer is 42.']);
    });

    it('finds what a terminal client did before a long turn of another client', async () => {
      const chat = await openChat();
      await send('question-2', 'Do it');
      const calls = await streamCalls(chat, 60);
      load([...replayedEarlier, ...terminal], 61);
      await refresh();
      await endTurn();
      expect(shown(chat)).toEqual([...all, 'Do it', ...calls]);

      // The next turn's end finds nothing new. From then on, the end of a turn reads nothing.
      await endTurn();
      mocks.page.mockClear();
      await endTurn();
      expect(mocks.page).not.toHaveBeenCalled();
    });

    it.each([
      ['when the turn ends', endTurn],
      ['when the connection is back', async () => ((mocks.isRunning = false), reconnect())],
    ])('adds what a lost connection swallowed %s', async (_name, comeBack) => {
      const chat = await openChat();
      await send('question-2', 'Do it');
      await stream(chat, 'thinking', 'turn', { content: 'Compare', status: 'thinking' });
      await stream(chat, 'acp_tool_call', 'turn', tool('call-0', 'in_progress'));
      const thinking = { ...text('turn'), type: 'thinking', content: { content: 'Compare both.', status: 'done' } };
      store(thinking as TMessage, toolRow('call-0'), toolRow('call-1'), text('segment-2', 'Done.'));
      const { messages } = chat.current;
      await refresh();
      expect(chat.current.messages).toBe(messages);

      await comeBack();
      expect(shown(chat)).toEqual(['Question', 'Answer', 'Do it', 'Compare both.', 'call-0', 'call-1', 'Done.']);
      expect(chat.current.messages[4]).toMatchObject({ content: { update: { status: 'completed' } } });
    });

    it('adds no empty block when a thinking block ends after its turn was replaced', async () => {
      const chat = await openChat();
      await send('question-2', 'Do it');
      await stream(chat, 'thinking', 'turn', { content: 'Compare', status: 'thinking' });
      mocks.isRunning = false;
      load([...replayedEarlier, replayed('e', 'Do it', 'right'), replayed('f', 'Done.')]);
      await reconnect();
      const list = ['Question', 'Answer', 'Do it', 'Done.'];
      expect(shown(chat)).toEqual(list);
      await stream(chat, 'thinking', 'turn', { content: '', status: 'done', duration: 5 });
      expect(shown(chat)).toEqual(list);
    });

    it('does not keep words twice that arrive behind the stored ones', async () => {
      const chat = await openChat();
      await send('question-2', 'Do it');
      await stream(chat, 'content', 'turn', 'The answer is ');
      store(text('turn', 'The answer is 42.'));
      // For the host, the turn has ended. Its last words and its end are still on their way to this window.
      mocks.isRunning = false;
      await refresh();
      await stream(chat, 'content', 'turn', '42.');
      await endTurn();
      expect(shown(chat)).toEqual(['Question', 'Answer', 'Do it', 'The answer is 42.']);
    });

    it('does not keep them twice when the store was ahead by a whole turn', async () => {
      const chat = await openChat();
      await send('question-2', 'Do it');
      await refresh();
      store(text('reply-2', 'Done.'), text('question-3', 'And this', 'right'), text('reply-3', 'Yes.'));
      await endTurn();
      const list = ['Question', 'Answer', 'Do it', 'Done.', 'And this', 'Yes.'];
      expect(shown(chat)).toEqual(list);
      await stream(chat, 'content', 'reply-3', 'Yes.');
      await endTurn();
      expect(shown(chat)).toEqual(list);
    });

    it('shows the messages before it when the chat is opened meanwhile, and completes it at its end', async () => {
      store(text('question-2', 'Do it', 'right'), unfinished(toolRow('call-0', 'in_progress')));
      store(unfinished(text('segment-2', 'The answer')));
      mocks.isRunning = true;
      const first = deferred<ReturnType<typeof query>>();
      mocks.page.mockReturnValueOnce(first.promise);
      const chat = await openChat();
      await stream(chat, 'content', 'segment-2', ' is');
      await stream(chat, 'acp_permission', 'turn', { tool_call: { tool_call_id: 'call-0' }, options: [] });
      await refresh();
      await act(async () => first.resolve(query({ limit: 50 })));
      expect(shown(chat)).toEqual(['Question', 'Answer', 'Do it', 'call-0', 'The answer', 'acp_permission']);

      stored = [...stored.slice(0, -1), { ...stored.at(-1)!, ...text('segment-2', 'The answer is 42.') }];
      await endTurn();
      expect(shown(chat)).toContain('The answer is 42.');
    });

    it('keeps a waiting approval card when the chat missed the question of its turn', async () => {
      const chat = await openChat();
      await send('question-2', 'Do it');
      await stream(chat, 'content', 'reply-2', 'Done.');
      store(text('reply-2', 'Done.'));
      await endTurn();
      // Another window sends the next question while this one is offline, and the agent loads its session for it.
      store(text('question-3', 'And this', 'right'));
      mocks.isRunning = true;
      load([...replayedEarlier, replayed('e', 'Do it', 'right'), replayed('f', 'Done.')], 1);
      await askFor(chat, 'call-3', 'turn-3');
      await refresh();
      expect(shown(chat).at(-1)).toBe('acp_permission');
      await endTurn();
      const list = ['Question', 'Answer', 'Do it', 'Done.', 'And this', 'call-3'];
      expect(shown(chat)).toEqual(list);
    });

    it('shows no message twice when the chat was opened in the middle of a turn and missed its end', async () => {
      const calls = Array.from({ length: 60 }, (_, index) => `call-${index}`);
      store(text('question-2', 'Do it', 'right'), ...calls.map((call) => toolRow(call)));
      mocks.isRunning = true;
      const chat = await openChat();
      expect(shown(chat)).toEqual(calls.slice(10));

      mocks.isRunning = false;
      load([...replayedEarlier, replayed('e', 'Do it', 'right'), ...calls.map(replayedTool), replayed('f', 'Done.')]);
      await refresh();
      expect(shown(chat)).toEqual([...calls.slice(11), 'Done.']);
    });

    it('waits for the end of a turn that starts while the stored messages are read', async () => {
      const chat = await openChat();
      load([...replayedEarlier, ...terminal]);
      const page = deferred<ReturnType<typeof query>>();
      mocks.page.mockReturnValueOnce(page.promise);
      const before = query({ limit: 50 });
      await refresh(true);
      await send('question-2', 'Draft');
      await act(async () => page.resolve(before));
      expect(shown(chat)).toEqual(['Question', 'Answer', 'Draft']);
      await endTurn();
      expect(shown(chat)).toEqual([...all, 'Draft']);
    });

    it('shows a reply once that a question had cut in two', async () => {
      const chat = await openChat();
      await send('question-2', 'Do it');
      const start = (clock += 1_000);
      await stream(chat, 'content', 'turn', 'First I look. ');
      askForChild(chat);
      await stream(chat, 'content', 'turn', 'Then I fix them.');
      expect(shown(chat).slice(3)).toEqual(['First I look. ', 'acp_permission', 'Then I fix them.']);
      stored = [...stored, { ...text('turn', 'First I look. Then I fix them.'), created_at: start }];
      await refresh();
      await endTurn();
      expect(shown(chat).slice(3)).toEqual(['First I look. Then I fix them.', 'acp_permission']);
    });
  });

  describe('while the agent answers to background results, which is no turn for the host', () => {
    const thinking = (content: string, status: string) =>
      ({ ...text('notice'), type: 'thinking', content: { content, status } }) as TMessage;

    it.each([
      [
        'a reply',
        'content',
        'Both are done.',
        [unfinished(text('notice', 'Both'))],
        text('notice', 'Both are done. Next?'),
      ],
      ['the start of a reply', 'content', 'Both', [], text('notice', 'Both are done.')],
      [
        'a thinking block',
        'thinking',
        { content: 'Compare', status: 'thinking' },
        [],
        thinking('Compare both.', 'done'),
      ],
    ])(
      'keeps %s when the connection is back, and completes it at its end',
      async (_name, type, words, partly, whole) => {
        const chat = await openChat();
        await stream(chat, type, 'notice', words);
        store(...partly);
        const { messages } = chat.current;
        await reconnect();
        expect(chat.current.messages).toBe(messages);

        stored = stored.slice(0, earlier.length);
        store(whole);
        await finish();
        expect(shown(chat)).toEqual(['Question', 'Answer', label(whole)]);
      }
    );

    it('keeps the start of a reply when another client had started the agent before', async () => {
      load(replayedEarlier);
      const chat = await openChat();
      load([...replayedEarlier, ...terminal]);
      await send('question-2', 'Do it');
      await endTurn();
      await stream(chat, 'content', 'notice', 'Both');
      const { messages } = chat.current;
      await reconnect();
      expect(chat.current.messages).toBe(messages);

      store(text('notice', 'Both are done.'));
      await finish();
      expect(shown(chat)).toEqual([...all, 'Do it', 'Both are done.']);
    });

    it('keeps the start of a reply that is the first message of its chat', async () => {
      stored = [];
      const chat = await openChat();
      await stream(chat, 'content', 'notice', 'Both');
      const { messages } = chat.current;
      await reconnect();
      expect(chat.current.messages).toBe(messages);
    });

    it('shows the whole reply when the chat has missed its end', async () => {
      const chat = await openChat();
      await stream(chat, 'content', 'notice', 'Both');
      store(text('notice', 'Both are done.'));
      await reconnect();
      expect(shown(chat)).toEqual(['Question', 'Answer', 'Both are done.']);
    });

    it.each([
      ['for the first time', []],
      ['again', replayedEarlier],
    ])('shows it once when the agent has loaded its session %s since', async (_name, before) => {
      if (before.length) load(before);
      const chat = await openChat();
      await stream(chat, 'content', 'notice', 'Both');
      load([...replayedEarlier, replayed('e', 'Both are done.')]);
      await reconnect();
      expect(shown(chat)).toEqual(['Question', 'Answer', 'Both are done.']);
    });

    it('shows what is stored when the agent is gone', async () => {
      const chat = await openChat();
      await stream(chat, 'content', 'notice', 'Both are');
      store(unfinished(text('notice', 'Both')));
      mocks.hasTask = false;
      await reconnect();
      expect(shown(chat)).toEqual(['Question', 'Answer', 'Both']);
    });
  });

  it('shows a turn once in which the agent read images', async () => {
    const images = `[[AELIX_RUNNING_IMAGES]]\n${JSON.stringify({
      v: 1,
      requestId: '0197a000-0000-7000-8000-000000000001',
      images: [{ mimeType: 'image/png', width: 2, height: 1, bytes: 9 }],
    })}\n[[/AELIX_RUNNING_IMAGES]]`;
    const chat = await openChat();
    await send('question-2', 'Look');
    await stream(chat, 'content', 'reply-1', 'I see.');
    await send('images', images);
    await stream(chat, 'content', 'reply-2', 'Now I see both.');
    store(text('reply-1', 'I see.'), text('reply-2', 'Now I see both.'));
    const turn = ['Look', 'I see.', images, 'Now I see both.'];
    expect(shown(chat)).toEqual(['Question', 'Answer', ...turn]);

    await endTurn();
    load([
      ...replayedEarlier,
      ...turn.map((content, index) => replayed(`turn-${index}`, content, index % 2 ? 'left' : 'right')),
    ]);
    await refresh(true);
    expect(shown(chat)).toEqual(['Question', 'Answer', ...turn]);
    expect(chat.current.messages.every(({ id }) => id.startsWith('acp-transcript-'))).toBe(true);
  });

  it('keeps an answered approval card at its place until its turn is replaced', async () => {
    const chat = await openChat();
    await send('question-2', 'Do it');
    await askFor(chat, 'call-2', 'turn-2');
    await stream(chat, 'acp_tool_call', 'turn-2', tool('call-2'));
    stored = [...stored.slice(0, -1), { ...toolRow('call-2'), ...timeOf(stored.length - 1) }];
    askForChild(chat);
    await refresh();
    await endTurn();
    expect(shown(chat)).toEqual(['Question', 'Answer', 'Do it', 'acp_permission', 'call-2', 'acp_permission']);

    load([...replayedEarlier, replayed('e', 'Do it', 'right'), replayedTool('call-2')]);
    await refresh();
    expect(shown(chat)).toEqual(['Question', 'Answer', 'Do it', 'call-2']);
  });

  it('changes nothing while a card waits between two turns', async () => {
    const chat = await openChat();
    await stream(chat, 'acp_permission', 'none', { tool_call: { tool_call_id: 'management-1' }, options: [] });
    // The host counts a waiting card as work of the agent.
    mocks.isRunning = true;
    load([...replayedEarlier, ...terminal]);
    const { messages } = chat.current;
    await refresh();
    expect(chat.current.messages).toBe(messages);
  });

  it('keeps the notice of a message that could not be sent', async () => {
    const chat = await openChat();
    const failed = { ...notice('Not sent'), msg_id: 'notice', created_at: (clock += 1_000) };
    act(() => chat.current.merge(failed, true));
    load([...replayedEarlier, ...terminal].map((row, index) => ({ ...row, created_at: index })));
    await refresh();
    expect(shown(chat)).toEqual([...all, 'Not sent']);
  });

  describe('that the user opened', () => {
    beforeEach(() => {
      stored = [];
      store(...replayedRange(1, 400));
    });

    it('keeps older pages when nothing changed', async () => {
      const chat = await openChat();
      await scrollUp(chat, 5);
      const { messages, pagination } = chat.current;
      expect(shown(chat)).toEqual(range(101, 400));

      mocks.page.mockClear();
      await refresh();
      expect(chat.current.messages).toBe(messages);
      expect(chat.current.pagination).toEqual(pagination);
      expect(mocks.page).toHaveBeenCalledTimes(1);
    });

    it('keeps a notice with the same time as the first message of the newest page', async () => {
      stored = [];
      store(...replayedRange(1, 350), notice('Out of credit'));
      clock -= 1_000;
      store(...replayedRange(351, 400));
      const chat = await openChat();
      await scrollUp(chat, 1);
      const { messages } = chat.current;
      expect(shown(chat)).toEqual([...range(302, 350), 'Out of credit', ...range(351, 400)]);
      await refresh();
      expect(chat.current.messages).toBe(messages);
    });

    it('puts older messages in order after search jumps', async () => {
      const chat = await openChat();
      await openSearchHit(chat, replayed(200).id);
      await openSearchHit(chat, replayed(100).id);
      await openSearchHit(chat, replayed(240).id);
      const loaded = [...range(75, 124), ...range(175, 264), ...range(351, 400)];
      expect(shown(chat)).toEqual(loaded);
      expect(chat.current.messages.map(label)).not.toEqual(loaded);
      await refresh();
      expect(chat.current.messages.map(label)).toEqual(loaded);
    });

    it('shows a notice once after a search jump to it', async () => {
      const chat = await openChat();
      await send('question-2', 'Do it');
      await stream(chat, 'tips', 'turn', { content: 'Out of credit', type: 'warning' });
      store(notice('Out of credit'));
      await endTurn();
      await openSearchHit(chat, 'row-Out of credit');
      await refresh();
      expect(shown(chat).slice(-3)).toEqual(['400', 'Do it', 'Out of credit']);
    });

    it('shows a notice once when a search jump brings it again later', async () => {
      const chat = await openChat();
      await send('question-2', 'Do it');
      await stream(chat, 'tips', 'turn', { content: 'Out of credit', type: 'warning' });
      store(notice('Out of credit'));
      await endTurn();
      const turn = [...replayedRange(1, 400), replayed('e', 'Do it', 'right')];
      load(turn);
      await refresh();
      load([...turn, ...replayedRange(401, 460).map((row) => ({ ...row, created_at: (clock += 1_000) }))]);
      await refresh();
      await openSearchHit(chat, 'row-Out of credit');
      await refresh();
      expect(shown(chat).slice(-62)).toEqual(['Do it', 'Out of credit', ...range(401, 460)]);
    });

    it('keeps a long list that this app run produced', async () => {
      const chat = await openChat();
      await send('question-2', 'Do it');
      await streamCalls(chat, 300);
      await stream(chat, 'permission', 'turn-2', { id: 'call-1', call_id: 'call-1', options: [] });
      await endTurn();
      const ids = () => chat.current.messages.map((message) => message.id);
      const before = ids();
      expect(before).toHaveLength(50 + 302);
      await refresh();
      // The same IDs also keep an opened tool card open.
      expect(ids()).toEqual(before);
      const { messages } = chat.current;
      await refresh();
      expect(chat.current.messages).toBe(messages);
    });

    it.each([
      [30, range(251, 430)],
      // More than one page behind: the row that is still shown is found further back.
      [80, range(251, 480)],
    ])('keeps older pages when a terminal client added %i messages', async (added, expected) => {
      const chat = await openChat();
      await scrollUp(chat, 2);
      load(replayedRange(1, 400 + added));
      await refresh();
      expect(shown(chat)).toEqual(expected);

      await scrollUp(chat, 1);
      expect(shown(chat)).toEqual([...range(201, 250), ...expected]);
    });

    it('keeps the order when the host gives all messages new times', async () => {
      const chat = await openChat();
      await scrollUp(chat, 1);
      clock += 10;
      await send('question-2', 'Next question');
      // Many messages of a short time move those before them to an earlier time.
      load([...replayedRange(1, 400), replayed('e', 'Next question', 'right'), ...replayedRange(501, 580)]);
      const labels = stored.map(label);
      await endTurn();
      await refresh();
      expect(shown(chat).length).toBeGreaterThan(100);
      expect(shown(chat)).toEqual(labels.slice(-shown(chat).length));

      await scrollUp(chat, 8);
      expect(shown(chat)).toEqual(labels);
    });

    it('keeps a search position', async () => {
      const chat = await openChat();
      await openSearchHit(chat, replayed(40).id);
      expect(shown(chat)).toEqual([...range(15, 64), ...range(351, 400)]);

      await refresh();
      expect(shown(chat)).toEqual([...range(15, 64), ...range(351, 400)]);
      load(replayedRange(1, 480));
      await refresh();
      expect(shown(chat)).toEqual([...range(15, 64), ...range(351, 480)]);
    });

    it('shows every message once after a search jump into a turn of this app run', async () => {
      stored = [];
      store(...replayedRange(1, 60));
      const chat = await openChat();
      await scrollUp(chat, 1);
      await send('question-2', 'Do it');
      const calls = await streamCalls(chat, 90);
      const list = [...range(1, 60), 'Do it', ...calls];
      await openSearchHit(chat, 'call-70');
      expect(shown(chat)).toEqual(list);
      await scrollUp(chat, 1);
      expect(shown(chat)).toEqual(list);

      await endTurn();
      load([...replayedRange(1, 60), replayed('e', 'Do it', 'right'), ...calls.map(replayedTool), ...terminal]);
      await refresh();
      expect(shown(chat)).toEqual([...list, 'Asked in a terminal', 'Answered there']);
    });

    it('shows every message once after a search jump over messages that the chat does not know yet', async () => {
      const chat = await openChat();
      await send('question-2', 'Do it');
      await stream(chat, 'content', 'reply-2', 'Done.');
      store(text('reply-2', 'Done.'));
      await endTurn();
      const newer = replayedRange(401, 460).map((row, index) => ({ ...row, created_at: clock + index + 1 }));
      const turn = [replayed('e', 'Do it', 'right'), replayed('f', 'Done.')];
      load([...stored.slice(0, 400), ...turn.map((row, index) => ({ ...row, ...timeOf(400 + index) })), ...newer]);
      await openSearchHit(chat, replayed(450).id);
      await refresh();
      await scrollUp(chat, 1);
      expect(shown(chat)).toEqual([...range(351, 400), 'Do it', 'Done.', ...range(401, 460)]);
    });

    it('shows the first message of a chat once, too', async () => {
      stored = [];
      const chat = await openChat();
      await send('question-1', 'First question');
      await stream(chat, 'content', 'reply-1', 'First answer');
      store(text('reply-1', 'First answer'));
      await send('question-2', 'Second question');
      // Its replacement has the same time.
      load([replayed('e', 'First question', 'right'), replayed('f', 'First answer')], 1);
      await openSearchHit(chat, replayed('e').id);
      await refresh();
      await endTurn();
      expect(shown(chat)).toEqual(['First question', 'First answer', 'Second question']);
    });

    it('keeps a card that asks after a search jump, and shows no message twice', async () => {
      const chat = await openChat();
      await send('question-2', 'Do it');
      await stream(chat, 'content', 'reply-2', 'Done.');
      store(text('reply-2', 'Done.'));
      await send('question-3', 'And this');
      // The agent loads its session for this turn. The chat does not know yet that the messages have new IDs.
      load([...replayedRange(1, 400), replayed('e', 'Do it', 'right'), replayed('f', 'Done.')], 1);
      await stream(chat, 'acp_tool_call', 'turn-3', tool('call-3', 'in_progress'));
      store(unfinished(toolRow('call-3', 'in_progress')));
      await openSearchHit(chat, replayed('e').id);
      act(() => chat.current.merge(frame('acp_permission', 'turn-3', { options: [] }), true));
      await refresh();
      expect(shown(chat)).toContain('acp_permission');
      await endTurn();
      expect(shown(chat).slice(-5)).toEqual(['400', 'Do it', 'Done.', 'And this', 'call-3']);
    });

    it('keeps what a tool reported while the search position was read', async () => {
      const chat = await openChat();
      await send('question-2', 'Do it');
      await stream(chat, 'acp_tool_call', 'turn', tool('call-0', 'in_progress'));
      store(unfinished(toolRow('call-0', 'in_progress')));
      const page = deferred<ReturnType<typeof query>>();
      mocks.page.mockReturnValueOnce(page.promise);
      const before = query({ limit: 50, anchor_message_id: 'call-0' });
      act(() => void chat.current.loadAnchor('call-0'));
      await stream(chat, 'acp_tool_call', 'turn', tool('call-0'));
      await act(async () => page.resolve(before));
      const cards = chat.current.messages.filter((message) => message.type === 'acp_tool_call');
      expect(cards).toMatchObject([{ id: 'call-0', content: { update: { status: 'completed' } } }]);
    });

    describe('and that all got a new ID', () => {
      beforeEach(() => {
        stored = [];
        store(...range(1, 400).map((content) => text(content)));
      });

      it('replaces as many messages as were open', async () => {
        const chat = await openChat();
        await scrollUp(chat, 2);
        load(replayedRange(1, 410));
        await refresh();
        expect(shown(chat)).toEqual(range(261, 410));
        await scrollUp(chat, 1);
        expect(shown(chat)).toEqual(range(211, 410));
      });

      it('keeps a search position', async () => {
        const chat = await openChat();
        await openSearchHit(chat, '40');
        expect(shown(chat)).toEqual([...range(15, 64), ...range(351, 400)]);
        load(replayedRange(1, 400));
        await refresh();
        expect(shown(chat)).toEqual([...range(15, 64), ...range(301, 400)]);
      });

      it('shows no message twice when the search position reaches into the newest page', async () => {
        const chat = await openChat();
        await openSearchHit(chat, '340');
        expect(shown(chat)).toEqual(range(315, 400));
        load(replayedRange(1, 400));
        await send('question-2', 'Next question');
        await refresh();
        await endTurn();
        expect(shown(chat)).toEqual([...range(302, 400), 'Next question']);
      });
    });
  });

  it('stays in the loading state while the agent still has to deliver the first messages', async () => {
    stored = [];
    const start = deferred<{ recovered: boolean }>();
    mocks.ensure.mockReturnValueOnce(start.promise);
    const runtime = ensureConversationRuntime(CONVERSATION_ID);
    const chat = await openChat();
    expect(chat.current).toMatchObject({ messages: [], isLoading: true });

    load(terminal);
    await act(async () => {
      start.resolve({ recovered: true });
      await runtime;
    });
    expect(shown(chat)).toEqual(['Asked in a terminal', 'Answered there']);
    expect(chat.current.isLoading).toBe(false);
  });

  it('shows the history of the agent above a message that the user sends before it arrives', async () => {
    stored = [];
    const chat = await openChat();
    await send('question', 'Go on');
    load(
      terminal.map((row, index) => ({ ...row, created_at: index })),
      1
    );
    await refresh(true);
    expect(shown(chat)).toEqual(['Asked in a terminal', 'Answered there', 'Go on']);
  });

  it('shows the history of the agent above a message that the user sends while it is read', async () => {
    stored = [];
    const chat = await openChat();
    load(terminal.map((row, index) => ({ ...row, created_at: index })));
    const page = deferred<ReturnType<typeof query>>();
    mocks.page.mockReturnValueOnce(page.promise);
    const before = query({ limit: 50 });
    await refresh(true);
    await send('question', 'Go on');
    await act(async () => page.resolve(before));
    await settle();
    expect(shown(chat)).toEqual(['Asked in a terminal', 'Answered there', 'Go on']);
  });

  it('leaves the first turn of a chat alone, also its notices', async () => {
    stored = [];
    const chat = await openChat();
    await send('question', 'Go on');
    await stream(chat, 'tips', 'turn', { content: 'Out of credit', type: 'warning' });
    store(notice('Out of credit'));
    const { messages } = chat.current;
    await refresh();
    expect(chat.current.messages).toBe(messages);
    expect(shown(chat)).toEqual(['Go on', 'Out of credit']);
  });

  it('adds no history to a chat that already shows an older turn', async () => {
    stored = [];
    const chat = await openChat();
    await send('question', 'Go on');
    await stream(chat, 'content', 'reply', 'Done.');
    store(text('reply', 'Done.'));
    await endTurn();
    // The agent loads its session for the next turn, so the first one has new IDs in the store.
    await send('question-2', 'And this');
    load([replayed('e', 'Go on', 'right'), replayed('f', 'Done.')], 1);
    await refresh();
    expect(shown(chat)).toEqual(['Go on', 'Done.', 'And this']);
    await endTurn();
    expect(shown(chat)).toEqual(['Go on', 'Done.', 'And this']);
  });

  it('ends the loading state when the agent does not start', async () => {
    stored = [];
    const start = deferred<never>();
    mocks.ensure.mockReturnValueOnce(start.promise);
    const runtime = ensureConversationRuntime(CONVERSATION_ID).catch(() => 'refused');
    const chat = await openChat();
    await act(async () => {
      start.reject(new Error('The session is open in the CLI'));
      await runtime;
    });
    expect(chat.current).toMatchObject({ messages: [], isLoading: false });
  });

  describe('when requests overlap', () => {
    it('waits for a late first page, and tries a failed refresh again', async () => {
      const first = deferred<ReturnType<typeof query>>();
      const second = deferred<ReturnType<typeof query>>();
      mocks.page.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const chat = renderChat();
      const page = query({ limit: 50 });
      load([...replayedEarlier, ...terminal]);
      await refresh(true);
      expect(chat.current).toMatchObject({ messages: [], isLoading: true });
      await act(async () => first.resolve(page));
      await settle();
      expect(shown(chat)).toEqual(['Question', 'Answer']);

      await act(async () => second.reject(new Error('offline')));
      await settle();
      expect(shown(chat)).toEqual(all);
      expect(chat.current.isLoading).toBe(false);
    });

    it('shows the messages when only the first page fails', async () => {
      mocks.page.mockRejectedValueOnce(new Error('offline'));
      const chat = await openChat();
      expect(shown(chat)).toEqual([]);
      await refresh();
      expect(shown(chat)).toEqual(['Question', 'Answer']);
    });

    it('takes a first page that has just arrived for replaceable', async () => {
      const first = deferred<ReturnType<typeof query>>();
      mocks.page.mockReturnValueOnce(first.promise);
      const chat = renderChat();
      const page = query({ limit: 50 });
      load([...replayedEarlier, ...terminal]);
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
      stored = [];
      store(...lives);
      const chat = await openChat();
      const older = deferred<ReturnType<typeof query>>();
      const newer = deferred<ReturnType<typeof query>>();
      mocks.page.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
      const olderPage = query({ limit: 50, before: 'live-10' });
      act(() => void chat.current.loadPrevious());
      await refresh(true);

      load(lives.map((message) => replayed(message.id)));
      const steps = [async () => older.resolve(olderPage), async () => newer.resolve(query({ limit: 50 }))];
      for (const step of order === 'before' ? steps : steps.toReversed()) {
        // eslint-disable-next-line no-await-in-loop -- the order is what is tested
        await act(step);
      }
      expect(chat.current.messages.every((message) => message.id.startsWith('acp-transcript-'))).toBe(true);
      await scrollUp(chat, 1);
      expect(shown(chat)).toEqual(stored.map(label));
    });
  });
});
