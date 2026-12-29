/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 *
 * The Host pushes most things once: the end of a turn, an approval, a change of a Team. A window without a connection
 * misses them, for example a phone that was locked. After each reconnect a chat is read once, for all who show it.
 */

import { wsEmitter } from '@/common/adapter/httpBridge';
import type { TChatConversation } from '@/common/config/storage';
import { getConversationOrNull } from '@/renderer/pages/conversation/utils/conversationCache';

/** Waits before a read that failed is tried again. A phone that wakes up can have the socket before the network. */
const RETRY_DELAYS_MS = [1_000, 4_000];

type Reread = Promise<TChatConversation | null | undefined>;

const listeners = new Set<() => void>();
const rereads = new Map<string, Reread>();
let connection = 0;
let stopListening: (() => void) | undefined;

/** Run `listener` after each reconnect; returns the unsubscribe. */
export function onReconnected(listener: () => void): () => void {
  listeners.add(listener);
  stopListening ??= wsEmitter('realtime.reconnected').on(() => {
    connection += 1;
    rereads.clear();
    for (const run of listeners) run();
  });
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    stopListening?.();
    stopListening = undefined;
  };
}

async function read(conversationId: string): Reread {
  const asked = connection;
  for (const delay of [...RETRY_DELAYS_MS, undefined]) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one try after the other
      const conversation = await getConversationOrNull(conversationId);
      // What a later gap has hidden is not in this answer, and that reconnect asks again.
      return asked === connection ? conversation : undefined;
    } catch {
      if (asked !== connection || delay === undefined) return undefined;
      // oxlint-disable-next-line no-await-in-loop -- one try after the other
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (asked !== connection) return undefined;
    }
  }
  return undefined;
}

/**
 * The chat as the Host has it since the last reconnect. All callers share one request.
 * @returns null when the chat is gone, undefined when the Host could not say or a newer reconnect asks again
 */
export function rereadConversation(conversationId: string): Reread {
  const shared = rereads.get(conversationId) ?? read(conversationId);
  rereads.set(conversationId, shared);
  return shared;
}
