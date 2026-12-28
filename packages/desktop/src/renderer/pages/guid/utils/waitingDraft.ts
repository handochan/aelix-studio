/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatFileRef } from '@/common/types/chatFile';
import { onUserChange } from '@/renderer/hooks/context/AuthContext';

/** What a user wrote on the start page and could not send yet. */
type WaitingDraft = { input: string; files: ChatFileRef[]; dir: string };

let waiting: WaitingDraft | undefined;
let userChanges = 0;

// In the WebUI another person can sign in in the same tab, and must not see it.
onUserChange(() => {
  userChanges += 1;
  waiting = undefined;
});

/** Takes the draft back. It waits for one visit of the page only. */
export function takeWaitingDraft(): WaitingDraft | undefined {
  const draft = waiting;
  waiting = undefined;
  return draft;
}

/**
 * Start this when the page opens. The returned function belongs to its closing: it lets the draft wait, unless
 * the user changed meanwhile. Signing out on the page itself tells that first and closes the page after it.
 */
export function keepDraftOnClose(current: () => WaitingDraft | undefined): () => void {
  const changesAtStart = userChanges;
  return () => {
    if (changesAtStart === userChanges) waiting = current();
  };
}
