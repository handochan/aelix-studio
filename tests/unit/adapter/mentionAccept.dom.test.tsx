/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 *
 * Enter and Tab in the "@" menus. The search starts a moment after the last key, so the menu can still show the files
 * of an older text. A wrong file would go to the model without a word.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileSelectionItem } from '@/renderer/utils/file/fileSelection';

const { conversations } = vi.hoisted(() => ({ conversations: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
    i18n: { language: 'en-US' },
  }),
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    fs: {
      listAvailableSkills: { invoke: vi.fn().mockResolvedValue([]) },
      listWorkspaceFiles: { invoke: vi.fn().mockResolvedValue([]) },
    },
  },
}));
vi.mock('@/common/adapter/ipcBridge', () => ({ sessionMention: { list: { invoke: conversations } } }));
vi.mock('@/renderer/hooks/chat/useInputFocusRing', () => ({ useInputFocusRing: () => ({}) }));
vi.mock('@/renderer/hooks/context/ConversationContext', () => ({
  useConversationContextSafe: () => ({ conversation_id: 'chat', type: 'acp', workspace: '/work' }),
}));
vi.mock('@/renderer/hooks/context/LayoutContext', () => ({ useLayoutContext: () => ({ isMobile: false }) }));
vi.mock('@/renderer/pages/conversation/Preview', () => ({
  usePreviewContext: () => ({
    setSendBoxHandler: vi.fn(),
    domSnippets: [],
    removeDomSnippet: vi.fn(),
    clearDomSnippets: vi.fn(),
  }),
}));
vi.mock('@/renderer/pages/conversation/Messages/hooks', () => ({ useMessageList: () => [] }));
vi.mock('@/renderer/hooks/file/useConversationExport', () => ({
  useConversationExport: () => ({ isOpen: false, menuItems: [], activeIndex: 0, handleKeyDown: () => false }),
}));
vi.mock('@/renderer/components/chat/BtwOverlay/useBtwCommand', () => ({ useBtwCommand: () => ({ isOpen: false }) }));
vi.mock('@/renderer/hooks/file/useDragUpload', () => ({
  useDragUpload: () => ({ isFileDragging: false, dragHandlers: {} }),
}));
vi.mock('@/renderer/hooks/file/usePasteService', () => ({
  usePasteService: () => ({ onPaste: vi.fn(), onFocus: vi.fn() }),
}));
vi.mock('@/renderer/hooks/file/useUploadState', () => ({ useUploadState: () => ({ isUploading: false }) }));
vi.mock('@/renderer/hooks/file/useAbortUploadsOnConversationChange', () => ({
  useAbortUploadsOnConversationChange: vi.fn(),
}));
vi.mock('@/renderer/hooks/system/useLiveTranscriptInsertion', async (original) => ({
  ...(await original<typeof import('@/renderer/hooks/system/useLiveTranscriptInsertion')>()),
  useLiveTranscriptInsertion: () => ({ handleLiveTranscript: vi.fn() }),
}));
vi.mock('@/renderer/components/chat/BtwOverlay', () => ({ default: () => null }));
vi.mock('@/renderer/components/chat/SpeechInputButton', () => ({ default: () => null }));
vi.mock('@/renderer/components/media/UploadProgressBar', () => ({ default: () => null }));
const roots = [{ pe_id: 'folder', relative_path: '' }];
vi.mock('@/renderer/pages/conversation/explorer/search/useProjectSearchRoots', () => ({
  useProjectSearchRoots: () => ({ roots, peNames: {} }),
}));
vi.mock('@/renderer/pages/conversation/explorer/monitorTransport', () => ({ initExplorerRuntime: vi.fn() }));

import SendBox from '@/renderer/components/chat/SendBox';
import {
  applySearchMatch,
  cancelSearch,
  configureSearchStore,
  MENTION_SEARCH_OWNER,
  PANEL_SEARCH_OWNER,
  resetSearch,
  resetSearchStoreForTest,
  startSearch,
} from '@/renderer/pages/conversation/explorer/search/searchStore';

const FILES = ['alpha.txt', 'beta.txt', 'gamma.txt', 'gamma-old.txt', '회계 보고.txt', '회의록 최종.md'];
/** How long the Host needs for a search. */
let searchTakes = 20;

const onSend = vi.fn();
const Box: React.FC<{ draft?: string }> = ({ draft = '' }) => {
  const [text, setText] = useState(draft);
  const [files, setFiles] = useState<FileSelectionItem[]>([]);
  return (
    <>
      <SendBox
        value={text}
        onChange={setText}
        onSend={async (message) => {
          onSend(message);
          setText('');
        }}
        selectedWorkspaceItems={files}
        onSelectedWorkspaceItemsChange={(next) => setFiles(next)}
        crossSessionEnabled
        selectedSessions={[]}
        onSelectedSessionsChange={vi.fn()}
      />
      <output>{files.map((file) => (typeof file === 'string' ? file : file.name)).join()}</output>
    </>
  );
};

const box = () => screen.getByTestId<HTMLTextAreaElement>('sendbox-input');
const taken = () => screen.getByRole('status').textContent;
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const type = (text: string) => fireEvent.change(box(), { target: { value: text, selectionStart: text.length } });
const press = (key: string, more: object = {}) =>
  fireEvent.keyDown(box(), { key, keyCode: { Enter: 13, Tab: 9, ArrowDown: 40, Escape: 27 }[key], ...more });

/** Type like a Korean keyboard: the last syllable is still open, and the text of the app ends before it. */
const typeOpen = (text: string, syllable: string) => {
  type(text);
  fireEvent.compositionStart(box());
  fireEvent.compositionUpdate(box(), { data: syllable });
  fireEvent.change(box(), { target: { value: text + syllable } });
};
/** Enter while a syllable is open, in the order of each browser. */
const ENTER = {
  'Chrome on a Mac': () => {
    press('Enter', { keyCode: 229, isComposing: true });
    fireEvent.compositionEnd(box());
    press('Enter');
  },
  'Chrome on Windows': () => {
    press('Process', { keyCode: 229, isComposing: true });
    fireEvent.compositionEnd(box());
    press('Enter');
  },
  Safari: () => {
    fireEvent.compositionEnd(box());
    press('Enter', { keyCode: 229 });
    press('Enter');
  },
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  resetSearchStoreForTest();
  searchTakes = 20;
  let last = 0;
  configureSearchStore({
    search: ({ query }) => {
      const id = ++last;
      const matches = FILES.filter((name) => name.includes(query)).map((name) => ({
        pe_id: 'folder',
        relative_path: name,
        name,
      }));
      const result = new Promise<{ limit_reached: boolean; total: number }>((resolve) => {
        setTimeout(() => {
          applySearchMatch({ search_id: id, matches });
          resolve({ limit_reached: false, total: matches.length });
        }, searchTakes);
      });
      return { id, result };
    },
    cancel: vi.fn(),
    abandon: vi.fn(),
  });
  onSend.mockReset();
  conversations.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Enter and Tab in the "@" menu', () => {
  it.each(['Enter', 'Tab'])(
    '%s takes the file for the text that stands there, not one of the old list',
    async (key) => {
      render(<Box />);
      type('@');
      await wait(400);
      type('@gamma');
      press(key);
      // The key waits for the right list.
      expect(taken()).toBe('');
      await wait(400);
      expect(taken()).toBe('gamma.txt');
      expect(box().value).toBe('@gamma.txt ');
      expect(onSend).not.toHaveBeenCalled();
    }
  );

  it('takes the marked file at once when the list is the one for the text', async () => {
    render(<Box />);
    type('@gamma');
    await wait(400);
    press('ArrowDown');
    press('Enter');
    expect(taken()).toBe('gamma-old.txt');
  });

  it.each(Object.entries(ENTER))('knows the syllable that this Enter completes (%s)', async (_browser, enter) => {
    render(<Box />);
    typeOpen('@회', '의');
    await wait(400);
    enter();
    await wait(400);
    expect(taken()).toBe('회의록 최종.md');
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each(Object.entries(ENTER))('sends once when nothing is found for the text (%s)', async (_browser, enter) => {
    render(<Box />);
    typeOpen('@회', '사');
    await wait(400);
    enter();
    await wait(400);
    expect(taken()).toBe('');
    expect(onSend.mock.calls).toEqual([['@회사']]);
  });

  it('takes one file and sends nothing when Enter is pressed twice while it waits', async () => {
    searchTakes = 2_000;
    render(<Box />);
    type('@gamma');
    press('Enter');
    await wait(500);
    press('Enter');
    await wait(3_000);
    expect(taken()).toBe('gamma.txt');
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each([
    ['the text goes on', () => type('@gammax')],
    ['the menu is closed', () => press('Escape')],
  ])('forgets the key when %s', async (_case, next) => {
    render(<Box />);
    type('@gamma');
    press('Enter');
    next();
    await wait(1_000);
    expect(taken()).toBe('');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('takes the file that was marked in the old list, or none', async () => {
    render(<Box />);
    type('@');
    await wait(400);
    // alpha, beta, gamma-old, gamma: the third one is marked.
    press('ArrowDown');
    press('ArrowDown');
    fireEvent.change(box(), { target: { value: '@g' } });
    press('ArrowDown');
    press('Enter');
    await wait(400);
    expect(taken()).toBe('');
    expect(box().value).toBe('@g');
  });

  it('searches again when the search panel has taken the search meanwhile', async () => {
    render(<Box />);
    type('@gamma');
    await wait(400);
    // The panel beside the chat and the menu share one search. The menu stays open while someone types there.
    act(() => startSearch(PANEL_SEARCH_OWNER, [...roots], 'beta'));
    await wait(400);
    press('Enter');
    press('Enter');
    await wait(400);
    expect(taken()).toBe('gamma.txt');
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the panel has been cleared again',
      () => (startSearch(PANEL_SEARCH_OWNER, [...roots], 'b'), cancelSearch(PANEL_SEARCH_OWNER)),
    ],
    ['the search was reset', () => resetSearch()],
    ['another box has given the search back', () => cancelSearch(MENTION_SEARCH_OWNER)],
  ])('searches again when %s', async (_case, lose) => {
    render(<Box />);
    type('@gamma');
    await wait(400);
    act(lose);
    press('Enter');
    await wait(400);
    expect(taken()).toBe('gamma.txt');
  });

  it('takes the file with the next Enter when the search was lost while the first one waited', async () => {
    searchTakes = 300;
    render(<Box />);
    type('@gamma');
    press('Enter');
    await wait(250);
    act(() => startSearch(PANEL_SEARCH_OWNER, [...roots], 'beta'));
    await wait(1_000);
    expect(taken()).toBe('');
    press('Enter');
    await wait(1_000);
    expect(taken()).toBe('gamma.txt');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('does not wait for ever while Enter is held down', async () => {
    render(<Box />);
    type('@gamma');
    press('Enter');
    for (let n = 0; n < 20; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one repetition after the other
      await wait(30);
      if (taken()) break;
      press('Enter', { repeat: true });
    }
    expect(taken()).toBe('gamma.txt');
  });

  it('forgets the key when the caret moves to another word', async () => {
    render(<Box />);
    type('@gamma @beta');
    box().setSelectionRange(6, 6);
    fireEvent.select(box());
    press('Enter');
    box().setSelectionRange(12, 12);
    fireEvent.select(box());
    await wait(600);
    expect(taken()).toBe('');
  });

  it('works in a draft with the line ends of Windows', async () => {
    render(<Box draft={'first line\r\n@gamma'} />);
    box().setSelectionRange(box().value.length, box().value.length);
    fireEvent.select(box());
    await wait(400);
    press('Enter');
    await wait(400);
    expect(taken()).toBe('gamma.txt');
  });

  it('leaves Shift and Enter to the line break while the list is not there', () => {
    render(<Box />);
    type('@gamma');
    expect(press('Enter', { shiftKey: true })).toBe(true);
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe('Enter in the "@@" menu', () => {
  it('takes the chat for the text that stands there', async () => {
    const chats = [
      { id: 'a', name: 'alpha chat' },
      { id: 'g', name: 'gamma chat' },
    ];
    conversations.mockImplementation(async ({ q = '' }: { q?: string }) => ({
      items: chats.filter(({ name }) => name.includes(q)),
    }));
    render(<Box />);
    type('@@');
    await wait(400);
    type('@@gamma');
    press('Enter');
    expect(box().value).toBe('@@gamma');
    await wait(400);
    expect(box().value).toContain('gamma');
    expect(box().value).toContain('chat');
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe('Enter without a menu', () => {
  it('does not send when it only ends the composition, as in Japanese with Safari', async () => {
    render(<Box />);
    typeOpen('', '日本語');
    fireEvent.compositionEnd(box());
    press('Enter', { keyCode: 229 });
    await wait(100);
    expect(onSend).not.toHaveBeenCalled();
    press('Enter');
    await wait(100);
    expect(onSend.mock.calls).toEqual([['日本語']]);
  });

  it.each(Object.entries(ENTER))('sends a text once with its last syllable (%s)', async (_browser, enter) => {
    render(<Box />);
    typeOpen('안녕하세', '요');
    enter();
    await wait(100);
    expect(onSend.mock.calls).toEqual([['안녕하세요']]);
  });
});
