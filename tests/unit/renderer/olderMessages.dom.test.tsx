/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TMessage } from '@/common/chat/chatLib';
import { useConversationExport } from '@/renderer/hooks/file/useConversationExport';
import { ConversationProvider } from '@/renderer/hooks/context/ConversationContext';
import MessageList from '@/renderer/pages/conversation/Messages/MessageList';
import {
  MessageListLoadingProvider,
  MessageListProvider,
  MessagePaginationProvider,
  useMessageLstCache,
} from '@/renderer/pages/conversation/Messages/hooks';
import { resetConversationRuntimeViewStoreForTest } from '@/renderer/pages/conversation/runtime/conversationRuntimeViewStore';
import {
  notifyConversationRuntimeReady,
  resetEnsureConversationRuntimeStateForTests,
} from '@/renderer/pages/conversation/utils/ensureConversationRuntime';

const { copied } = vi.hoisted(() => ({ copied: [] as string[] }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en-US' }, t: (key: string) => key }),
}));
vi.mock('@/renderer/utils/ui/clipboard', () => ({
  copyText: async (text: string) => {
    copied.push(text);
  },
}));
vi.mock('@/renderer/pages/conversation/Messages/components/MessageText', () => ({
  default: ({ message }: { message: TMessage }) => <p>{(message.content as { content: string }).content}</p>,
}));

const CONVERSATION_ID = 'conversation-1';
const row = (number: number, position = number % 2 ? 'right' : 'left') =>
  ({
    id: `acp-transcript-${number}`,
    msg_id: `acp-transcript-${number}`,
    conversation_id: CONVERSATION_ID,
    type: 'text',
    status: 'finish',
    position,
    content: { content: `Message ${number}` },
    created_at: number * 1_000,
  }) as TMessage;
const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => row(from + index));
const texts = (from: number, to: number) =>
  rows(from, to).map(({ content }) => (content as { content: string }).content);

/**
 * The Host of a long session, reached over HTTP. It stores the newest messages. The ones before them come from the
 * running agent, page by page, when a request asks for them.
 */
const AGENT_PAGE = 100;
let stored: TMessage[] = [];
let atAgent: TMessage[] = [];
let agentRuns = true;
/** The next page of the agent fails. */
let agentFails = false;
/** Holds the next answer back. */
let hold: Promise<void> | undefined;
let requests: URLSearchParams[] = [];
let written: string[] = [];

const refuse = (status: number, code: string) => Response.json({ success: false, code, error: code }, { status });

const answerMessages = (query: URLSearchParams): Response => {
  // A cursor is a position. It also works when its row is gone.
  const before = query.get('before')?.split('-').at(-1);
  const read = () => {
    const end = before
      ? stored.filter((message) => message.created_at! < Number(before) * 1_000).length
      : stored.length;
    const start = Math.max(end - Number(query.get('limit')), 0);
    return { items: stored.slice(start, end), hasMore: start > 0 };
  };
  let page = read();
  while (!page.hasMore && atAgent.length) {
    if (page.items.length) {
      page.hasMore = true;
      break;
    }
    if (!before || query.get('load_older') !== 'true') break;
    if (!agentRuns) return refuse(404, 'NOT_FOUND');
    if (agentFails) {
      agentFails = false;
      return refuse(502, 'BAD_GATEWAY');
    }
    stored = [...atAgent.splice(-AGENT_PAGE), ...stored];
    page = read();
  }
  const data = {
    items: page.items,
    oldest_cursor: page.items[0]?.id ?? null,
    newest_cursor: page.items.at(-1)?.id ?? null,
    has_more_before: page.hasMore,
    has_more_after: false,
  };
  return Response.json({ success: true, data });
};

const answer = async (path: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(path, 'http://studio.test');
  if (url.pathname === `/api/conversations/${CONVERSATION_ID}/messages`) {
    requests.push(url.searchParams);
    const held = hold;
    hold = undefined;
    await held;
    return answerMessages(url.searchParams);
  }
  if (url.pathname === '/api/fs/write') {
    written.push((JSON.parse(String(init?.body)) as { data: string }).data);
    return Response.json({ success: true, data: true });
  }
  if (url.pathname === `/api/conversations/${CONVERSATION_ID}`) {
    return Response.json({
      success: true,
      data: { id: CONVERSATION_ID, name: 'Long session', type: 'acp', extra: {} },
    });
  }
  return refuse(404, 'NOT_FOUND');
};

const holdNextAnswer = () => {
  let release!: () => void;
  hold = new Promise((resolve) => (release = resolve));
  return release;
};

/** Requests that let the Host ask the agent. */
const askedForOlder = () => requests.filter((query) => query.has('load_older'));

class SilentWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readyState = SilentWebSocket.CONNECTING;
}

beforeEach(() => {
  stored = rows(101, 160);
  atAgent = rows(1, 100);
  agentRuns = true;
  agentFails = false;
  hold = undefined;
  requests = [];
  written = [];
  copied.length = 0;
  vi.stubGlobal('fetch', answer);
  vi.stubGlobal('WebSocket', SilentWebSocket);
  resetConversationRuntimeViewStoreForTest();
  resetEnsureConversationRuntimeStateForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Several rounds, because a frame can ask for another one. */
const settle = () =>
  act(async () => {
    for (let round = 0; round < 4; round += 1) {
      // eslint-disable-next-line no-await-in-loop -- one round after the other
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  });

describe('older messages in a chat', () => {
  const ROW_HEIGHT = 100;
  /** What a running reply adds below the messages. */
  let replyHeight = 0;

  const shown = () => screen.getAllByText(/^Message \d+$/).map((message) => message.textContent);
  const scroller = () => screen.getByTestId('message-list-scroller');
  const rowsInList = () => Array.from(scroller().querySelectorAll('.message-item'));
  /** The place above the first message is taller while there are older ones. */
  const topHeight = () => (screen.queryByTestId('older-messages') ? 40 : 10);
  /** How far below the upper edge of the window a message is. */
  const distanceFromTop = (index: number) => topHeight() + index * ROW_HEIGHT - scroller().scrollTop;

  const Chat = () => {
    useMessageLstCache(CONVERSATION_ID, true);
    return <MessageList />;
  };
  const openChat = async () => {
    render(
      <MemoryRouter>
        <ConversationProvider value={{ conversation_id: CONVERSATION_ID, type: 'acp' }}>
          <MessageListLoadingProvider value={false}>
            <MessagePaginationProvider
              value={{ hasMoreBefore: false, hasMoreAfter: false, isLoadingBefore: false, isLoadingAnchor: false }}
            >
              <MessageListProvider value={[]}>
                <Chat />
              </MessageListProvider>
            </MessagePaginationProvider>
          </MessageListLoadingProvider>
        </ConversationProvider>
      </MemoryRouter>
    );
    await settle();
  };
  /** Returns how far the first message moved in the window meanwhile. */
  const watchFirstMessage = async (action: () => void) => {
    const [first] = shown();
    const before = distanceFromTop(0);
    action();
    await settle();
    return distanceFromTop(shown().indexOf(first)) - before;
  };
  const scrollUp = (scrollTop = 0) => {
    fireEvent.wheel(scroller(), { deltaY: -100 });
    scroller().scrollTop = scrollTop;
    return watchFirstMessage(() => fireEvent.scroll(scroller()));
  };
  const spinner = () => document.querySelector('.arco-spin');
  const retry = () => watchFirstMessage(() => fireEvent.click(screen.getByRole('button', { name: 'common.retry' })));
  /** Open the chat at the first message that the Host has stored. */
  const openAtFrontOfStored = async () => {
    await openChat();
    await scrollUp();
    expect(shown()).toEqual(texts(101, 160));
    expect(atAgent).toHaveLength(100);
  };

  beforeEach(() => {
    replyHeight = 0;
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(
      () => topHeight() + rowsInList().length * ROW_HEIGHT + replyHeight
    );
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const index = rowsInList().indexOf(this);
      return new DOMRect(0, index < 0 ? 0 : distanceFromTop(index), 0, ROW_HEIGHT);
    });
    vi.spyOn(Element.prototype, 'scrollTo').mockImplementation(function (this: Element, options) {
      this.scrollTop = (options as ScrollToOptions).top ?? 0;
    });
  });

  it('loads only what the Host has stored when a chat opens, also for the message rail', async () => {
    await openChat();
    expect(shown()).toEqual(texts(111, 160));
    expect(screen.getAllByLabelText('messages.anchorRail.label')).toHaveLength(1);
    // The rail reads on to the first stored message.
    expect(requests.at(-1)?.get('before')).toBe('acp-transcript-101');
    expect(askedForOlder()).toEqual([]);
    expect(atAgent).toHaveLength(100);
  });

  it('shows that a page from the agent is loading, and keeps the view when it arrives', async () => {
    await openAtFrontOfStored();
    const release = holdNextAnswer();
    expect(await scrollUp(30)).toBe(0);
    expect(screen.getByRole('status')).toHaveTextContent('messages.older.loading');
    expect(spinner()).toBeInTheDocument();
    expect(shown()).toEqual(texts(101, 160));

    // The user reads on, and the agent is writing a reply meanwhile.
    scroller().scrollTop = 70;
    replyHeight = 300;
    expect(await watchFirstMessage(release)).toBe(0);
    expect(shown()).toEqual(texts(51, 160));
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('reaches the first message of the session, and has no place for more above it', async () => {
    await openAtFrontOfStored();
    expect(await scrollUp()).toBe(0);
    expect(await scrollUp()).toBe(0);
    expect(shown()).toEqual(texts(1, 160));
    expect(screen.queryByTestId('older-messages')).not.toBeInTheDocument();

    const count = requests.length;
    await scrollUp();
    expect(requests).toHaveLength(count);
  });

  it('does not jump to the end when the last message is a question of the user', async () => {
    stored = [...stored, row(161, 'right')];
    await openChat();
    expect(await scrollUp()).toBe(0);
    expect(await scrollUp()).toBe(0);
    expect(shown()).toEqual(texts(51, 161));
  });

  describe('without a running agent', () => {
    beforeEach(async () => {
      agentRuns = false;
      await openAtFrontOfStored();
      await scrollUp();
    });

    it('says when the older messages can be loaded, and stops asking', async () => {
      expect(screen.getByRole('status')).toHaveTextContent('messages.older.agentNotRunning');
      expect(spinner()).not.toBeInTheDocument();
      const count = requests.length;
      await scrollUp(20);
      await scrollUp(10);
      expect(requests).toHaveLength(count);
      expect(shown()).toEqual(texts(101, 160));
    });

    it('loads them on request once the agent runs', async () => {
      await retry();
      expect(screen.getByRole('status')).toHaveTextContent('messages.older.agentNotRunning');

      agentRuns = true;
      expect(await retry()).toBe(0);
      expect(shown()).toEqual(texts(51, 160));
      expect(screen.queryByRole('button', { name: 'common.retry' })).not.toBeInTheDocument();
    });

    it('loads them by itself when the agent starts, next to what a terminal client added', async () => {
      agentRuns = true;
      stored = [...stored, row(161), row(162)];
      expect(await watchFirstMessage(() => act(() => notifyConversationRuntimeReady(CONVERSATION_ID)))).toBe(0);
      expect(shown()).toEqual(texts(51, 162));
      expect(screen.getByRole('status')).toBeEmptyDOMElement();
    });
  });

  it('tells a failure apart, and tries again on request', async () => {
    await openAtFrontOfStored();
    agentFails = true;
    await scrollUp();
    expect(screen.getByRole('status')).toHaveTextContent('messages.older.failed');
    const count = requests.length;
    await scrollUp(20);
    expect(requests).toHaveLength(count);

    expect(await retry()).toBe(0);
    expect(shown()).toEqual(texts(51, 160));
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('pages through the stored messages of an older Host, which ignores the parameter', async () => {
    stored = rows(1, 120);
    atAgent = [];
    agentRuns = false;
    await openChat();
    await scrollUp();
    await scrollUp();
    expect(shown()).toEqual(texts(1, 120));
    expect(screen.queryByTestId('older-messages')).not.toBeInTheDocument();
  });

  describe('after the agent loaded its session again and the Host kept only a new part', () => {
    const loadAgain = async () => {
      atAgent = rows(1, 200);
      stored = rows(201, 260);
      act(() => notifyConversationRuntimeReady(CONVERSATION_ID));
      await settle();
      expect(shown()).toEqual(texts(201, 260));
    };

    it('still has older messages', async () => {
      await openAtFrontOfStored();
      await scrollUp();
      expect(shown()).toHaveLength(110);
      await loadAgain();
      await scrollUp();
      expect(shown()).toEqual(texts(151, 260));
    });

    it('says nothing about a request for the replaced messages', async () => {
      await openAtFrontOfStored();
      const release = holdNextAnswer();
      await scrollUp();
      await loadAgain();
      agentFails = true;
      release();
      await settle();
      expect(agentFails).toBe(false);
      expect(screen.getByRole('status')).toBeEmptyDOMElement();
    });
  });
});

describe('the export of a long session', () => {
  const errors: unknown[] = [];
  const renderExport = () =>
    renderHook(() =>
      useConversationExport({
        conversation_id: CONVERSATION_ID,
        workspace: '/work',
        t: (key) => key,
        messageApi: {
          error: (text) => {
            errors.push(text);
          },
        },
      })
    ).result;
  type Export = ReturnType<typeof renderExport>;
  const save = async (flow: Export) => {
    await act(() => flow.current.openExportFlow());
    if (flow.current.isOpen) await act(() => flow.current.submitFilename());
  };
  /** The menu would have read the messages already. Without it, copying reads them itself. */
  const copy = async (flow: Export) => {
    act(() => flow.current.onSelectMenuItem('copy'));
    await settle();
  };
  const messagesOf = (file: string) => file.match(/^Message \d+$/gm);

  beforeEach(() => {
    errors.length = 0;
    stored = rows(251, 700);
    atAgent = rows(1, 250);
  });

  it.each([
    ['a file', save],
    ['the clipboard', copy],
  ])('has every message once and in order in %s', async (_name, run) => {
    await run(renderExport());
    const [file] = [...written, ...copied];
    expect(messagesOf(file)).toEqual(texts(1, 700));
    expect(errors).toEqual([]);
  });

  it('reads all messages of an older Host, which ignores the parameter', async () => {
    stored = rows(1, 450);
    atAgent = [];
    agentRuns = false;
    await save(renderExport());
    expect(messagesOf(written[0])).toEqual(texts(1, 450));
  });

  describe.each([
    ['no agent runs', () => void (agentRuns = false), 'messages.export.agentNotRunning'],
    ['a page cannot be loaded', () => void (agentFails = true), 'messages.export.incomplete'],
  ])('when %s', (_name, breakIt, text) => {
    it.each([
      ['a file', save],
      ['the clipboard', copy],
    ])('says so instead of putting a part into %s', async (_target, run) => {
      breakIt();
      const flow = renderExport();
      await run(flow);
      expect(errors).toEqual([text]);
      expect([...written, ...copied]).toEqual([]);
      expect(flow.current).toMatchObject({ isOpen: false, loading: false });
    });
  });

  it('has every message after a second try', async () => {
    agentFails = true;
    const flow = renderExport();
    await act(() => flow.current.openExportFlow());
    await save(flow);
    expect(messagesOf(written[0])).toEqual(texts(1, 700));
  });
});
