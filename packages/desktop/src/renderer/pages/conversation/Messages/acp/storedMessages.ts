/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { preferTextMessageVersion, type TMessage } from '@/common/chat/chatLib';

export const getMessageMergeKey = (message: TMessage): string => {
  if (message.msg_id) return `${message.type}:${message.msg_id}`;
  return `id:${message.id}`;
};

/**
 * True for a row that the host wrote when the agent loaded its session. Each
 * load replaces the texts, thinking blocks and tool cards stored before it with
 * such rows. They keep their IDs in later loads, but not always their times.
 */
const isReplayed = (message: TMessage): boolean => message.id.startsWith('acp-transcript-');

/** True for a row that the next load replaces. Notices and messages of teammates always stay. */
const isReplaceable = (message: TMessage): boolean =>
  !isReplayed(message) &&
  (message.type === 'thinking' ||
    message.type === 'acp_tool_call' ||
    (message.type === 'text' && !message.content.teammateMessage));

/** The same name for a message in the live stream and in the store, which give it different IDs. */
export const getStoredRowKey = (message: TMessage): string => {
  if (isReplayed(message)) return message.id;
  if (message.type === 'acp_tool_call') return `tool:${message.content?.update?.tool_call_id}`;
  if (message.type === 'tips') return `tips:${message.content?.supersedes_key ?? message.content?.content}`;
  return getMessageMergeKey(message);
};

/** Where each stored message is in the list, or -1. */
const findInList = (stored: TMessage[], list: TMessage[]): number[] => {
  const shown = new Map<string, number[]>();
  list.forEach((message, index) => {
    const key = getStoredRowKey(message);
    shown.set(key, [...(shown.get(key) ?? []), index]);
  });
  // From the end, because the same tip or tool call ID can come up again.
  const positions = stored.toReversed().map((message) => shown.get(getStoredRowKey(message))?.pop() ?? -1);
  return positions.toReversed();
};

/** The chat sorts by time, so a row with another time has another place. */
const isUnchanged = (stored: TMessage, shown: TMessage | undefined): boolean =>
  shown !== undefined && (!isReplayed(stored) || stored.created_at === shown.created_at);

const isAfter = (message: TMessage, other: TMessage): boolean => (message.created_at ?? 0) > (other.created_at ?? 0);

/** Cards that ask the user. The host never stores them, and the agent waits for an answer. */
const isRequestCard = (message: TMessage): boolean =>
  message.type === 'permission' || message.type === 'acp_permission' || message.type === 'ask';

/** True while an event of the stream still has to settle the message. */
const isOpen = (message: TMessage): boolean => {
  if (message.type === 'thinking') return message.content.status !== 'done';
  if (message.type === 'acp_tool_call') {
    return ['pending', 'in_progress'].includes(message.content?.update?.status ?? '');
  }
  return message.status === 'pending';
};

/** The list is ahead of the store, unless it missed an event. Its object also keeps an opened card open. */
const pickVersion = (stored: TMessage, shown: TMessage): TMessage => {
  if (!isUnchanged(stored, shown) || (isOpen(shown) && !isOpen(stored))) return stored;
  if (stored.type === 'text' && shown.type === 'text') return preferTextMessageVersion(shown, stored);
  if (stored.type === 'thinking' && shown.type === 'thinking') {
    return stored.content.content.length > shown.content.content.length ? stored : shown;
  }
  return shown;
};

/**
 * How many messages in front of the stored ones are still needed to bring the
 * list up to date: as many as are open, unless nothing above can have changed.
 */
export function countMissingMessages(stored: TMessage[], list: TMessage[], gapAfterId?: string): number {
  const positions = findInList(stored, list);
  // Any known message tells where the ones behind a search position belong.
  if (gapAfterId && positions.some((position) => position >= 0)) return 0;
  if (positions[0] < 0) return list.length - stored.length;
  return isReplayed(stored[0]) && isUnchanged(stored[0], list[positions[0]]) ? 0 : positions[0];
}

type StoredMessagesUpdate = {
  /** The list when the stored messages were requested. */
  shownAtRequest: TMessage[];
  /** The last row of an open search position. The messages behind it are not loaded. */
  gapAfterId?: string;
  /** Older messages than the list's first one can still be opened. */
  hasMoreBefore: boolean;
  /** A turn runs, as far as this window knows. */
  isRunning: boolean;
};

/**
 * Bring the list up to date with the newest stored messages.
 *
 * After the agent has loaded its session, the messages from before have new
 * rows, and turns of other clients can be among them: the old rows must go.
 * Other rows are missing in the store because the host has not stored them yet,
 * or never does: a running reply, a thinking block, a card that waits for an
 * answer. These must stay.
 *
 * Returns undefined when the messages do not reach back to an open search
 * position, which then stays as it is. `keepsTop` is false when the list now
 * starts with the first stored message. `isIncomplete` is true while a turn
 * runs: the list can lack a part of it that only the end of the turn reveals.
 */
export function updateFromStoredMessages(
  list: TMessage[],
  stored: TMessage[],
  { shownAtRequest, gapAfterId, hasMoreBefore, isRunning }: StoredMessagesUpdate
): { messages: TMessage[]; keepsTop: boolean; isIncomplete: boolean } | undefined {
  const positions = findInList(stored, list);
  const storedAt = new Map(positions.map((position, index) => [position, index]));
  const shared = positions.findIndex((position) => position >= 0);
  const gapEnd = gapAfterId ? list.findIndex((message) => message.id === gapAfterId) + 1 : 0;
  if (shared < 0 && gapEnd) return undefined;

  // The stored messages in front of the list's first one are older, if the list has not been opened that far.
  const firstOpened = hasMoreBefore && positions[shared] === 0 ? shared : 0;
  // The agent has loaded its session since the list was read, if a replayed row is new, has moved or is gone.
  const isReloaded =
    shared < 0 ||
    stored.some(
      (message, index) => index >= firstOpened && isReplayed(message) && !isUnchanged(message, list[positions[index]])
    ) ||
    list.some((message, index) => isReplayed(message) && !storedAt.has(index) && isAfter(message, stored[shared]));
  const first = isReloaded ? 0 : firstOpened;

  // The last load would have replaced these rows, so they were stored after it. The list has followed the stream
  // since, so its rows from there on are current.
  const sinceLoad = stored.flatMap((message, index) => (index >= first && isReplaceable(message) ? [index] : []));
  const inList = sinceLoad.map((index) => positions[index]).filter((position) => position >= 0);
  const firstCurrent = Math.min(list.length, ...inList);
  // While a turn runs, nothing is taken over from there on: what the list lacks can still be on its way. For a turn
  // that another window started, only a stored row tells that the host is still writing.
  const isWriting = isRunning || sinceLoad.some((index) => stored[index].status === 'work');
  const end = isWriting && positions[sinceLoad[0]] >= 0 ? sinceLoad[0] : stored.length;
  // The rows behind this one came in while the stored messages were read.
  const requested = new Set(shownAtRequest.map((message) => message.id));
  const lastRequested = list.findLastIndex((message) => requested.has(message.id));
  const isCurrent = (message: TMessage, index: number) =>
    isRequestCard(message) || (!isReplayed(message) && (index >= firstCurrent || index > lastRequested));

  // What led to a message never changes. So the rows before a replayed one that has not moved stay.
  const continuesList = isReplayed(stored[0]) && isUnchanged(stored[0], list[positions[0]]);
  const isAbove = (message: TMessage, index: number) =>
    index < gapEnd || (continuesList && !isReplaceable(message) && isAfter(stored[0], message));

  const above = isReloaded ? list.filter((message, index) => !storedAt.has(index) && isAbove(message, index)) : [];
  const messages = [...above];
  let next = 0;
  const addListUntil = (until: number) => {
    for (; next < until; next += 1) {
      const message = list[next];
      const match = storedAt.get(next);
      if (match !== undefined) {
        messages.push(match < end ? pickVersion(stored[match], message) : message);
      } else if (!isReloaded || (isCurrent(message, next) && !isAbove(message, next))) {
        messages.push(message);
      }
    }
  };
  if (!isReloaded) addListUntil(positions[shared]);
  for (let index = first; index < end; index += 1) {
    if (positions[index] < 0) messages.push(stored[index]);
    else addListUntil(positions[index] + 1);
  }
  addListUntil(list.length);

  const keepsTop = isReloaded
    ? above.length > 0 || (positions[0] === 0 && isUnchanged(stored[0], list[0]))
    : positions[shared] > 0 || first === shared;
  return { messages, keepsTop, isIncomplete: isWriting };
}
