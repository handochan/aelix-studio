/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';

type MentionAcceptOptions<T> = {
  isOpen: boolean;
  /** The text of the box and the part of it that the menu searches for, as this render knows them. */
  input: string;
  query: string | undefined;
  /** What the menu shows. `query` is the text that the items were found for. */
  list: { query: string | null; items: T[]; activeIndex: number; isComplete: boolean };
  keyOf: (item: T) => string | undefined;
  onAccept: (item: T) => void;
  /** Enter was pressed, and nothing was found for the text. */
  onNothingFound: () => void;
  /** A key waits for the list of the text. */
  onWait?: () => void;
};

/** A key press that came before the list for its text. */
type Waiting = { textarea: HTMLTextAreaElement; text: string; caret: number; isEnter: boolean; wanted?: string };

/**
 * Accept an item of a mention menu with Enter or Tab. The menu can still show the list of an older text: the search
 * starts a moment after the last key, and the last Korean syllable becomes part of the text only with this very Enter.
 * So an item counts only if it was found for exactly the text in the box. Otherwise the key waits for that list, and
 * is forgotten when the text or the caret changes, or when the menu closes.
 */
export function useMentionAccept<T>(options: MentionAcceptOptions<T>) {
  const { isOpen, query, list, keyOf, onAccept, onNothingFound, onWait } = options;
  // A text field turns every line end into this one.
  const input = options.input.replace(/\r\n?/g, '\n');
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const isListOfText = query !== undefined && list.query === query;

  // Every render can bring the text or the list that the key waits for.
  useEffect(() => {
    if (!waiting) return;
    const { textarea, text, caret, wanted, isEnter } = waiting;
    if (!isOpen || textarea.value !== text || textarea.selectionStart !== caret) return setWaiting(null);
    if (input !== text || !isListOfText || !list.isComplete) return;
    setWaiting(null);
    const item = wanted === undefined ? list.items[0] : list.items.find((candidate) => keyOf(candidate) === wanted);
    if (item !== undefined) onAccept(item);
    else if (list.items.length === 0 && isEnter) onNothingFound();
  });

  /** Returns false when the key has nothing to do with the menu. */
  return (event: React.KeyboardEvent): boolean => {
    const textarea = event.target;
    if (!(textarea instanceof HTMLTextAreaElement)) return false;
    const active = list.items[list.activeIndex];
    if (textarea.value === input && isListOfText) {
      if (active === undefined && list.isComplete) return false;
      if (active !== undefined) {
        event.preventDefault();
        setWaiting(null);
        onAccept(active);
        return true;
      }
    }
    if (event.shiftKey) return false;
    event.preventDefault();
    // A key that is held down would put the search off again and again.
    if (!event.repeat) onWait?.();
    setWaiting({
      textarea,
      text: textarea.value,
      caret: textarea.selectionStart,
      isEnter: event.key === 'Enter',
      // Who has moved in the old list wants that item, if the new list has it, too.
      wanted: list.activeIndex > 0 && active !== undefined ? keyOf(active) : undefined,
    });
    return true;
  };
}
