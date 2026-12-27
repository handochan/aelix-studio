/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { preferTextMessageVersion, type TMessage } from '@/common/chat/chatLib';
import { runningImagesRequestId } from '@/renderer/services/runtime/RunningInput/History/marker';

/**
 * True for a row that the host wrote when the agent loaded its session. Each
 * load replaces the texts, thinking blocks and tool cards stored before it with
 * such rows. They keep their IDs in later loads, but not always their times.
 */
const isReplayed = (message: TMessage): boolean => message.id.startsWith('acp-transcript-');

/**
 * True for a row that goes when the agent loads its session again. Notices and
 * messages of teammates stay. An approval card stays in the list when it is
 * answered, so it goes with its turn.
 */
const isReplaceable = (message: TMessage): boolean =>
  !isReplayed(message) &&
  (message.type === 'thinking' ||
    message.type === 'acp_tool_call' ||
    message.type === 'acp_permission' ||
    (message.type === 'text' && !message.content.teammateMessage));

/** True for a row that the host has stored, at its own time, before the list shows it. That holds for no reply. */
const isStoredFirst = (message: TMessage): boolean =>
  isReplayed(message) || (message.type === 'text' && message.position === 'right' && isReplaceable(message));

/** The same name for a message in the live stream and in the store, which give it different IDs. */
const getStoredRowKey = (message: TMessage): string => {
  if (isReplayed(message)) return message.id;
  const toolCallId = message.type === 'acp_tool_call' && message.content?.update?.tool_call_id;
  if (toolCallId) return `tool:${toolCallId}`;
  return message.msg_id ? `${message.type}:${message.msg_id}` : `id:${message.id}`;
};

/**
 * The same name for a message of a loaded page and in the list. A load gives the row of a running image a new ID, but
 * its images still name the same submission. `findInList` must not use this: after a load, a live row is an old one.
 */
export const getPageRowKey = (message: TMessage): string => {
  const imageRequestId = runningImagesRequestId(message);
  return imageRequestId ? `running-images:${imageRequestId}` : getStoredRowKey(message);
};

/** Where each of the newest stored messages is in the list, or -1. */
export const findInList = (stored: TMessage[], list: TMessage[]): number[] => {
  // The host stores a notice without its `msg_id`.
  const getKey = (message: TMessage) =>
    message.type === 'tips'
      ? `tips:${message.content?.supersedes_key ?? message.content?.content}`
      : getStoredRowKey(message);
  const shown = new Map<string, number[]>();
  list.forEach((message, index) => {
    const key = getKey(message);
    shown.set(key, [...(shown.get(key) ?? []), index]);
  });
  // From the end, because the same notice or tool call ID can come up again.
  const positions = stored.toReversed().map((message) => shown.get(getKey(message))?.pop() ?? -1);
  return positions.toReversed();
};

/** The chat sorts by time, so a row with another time has another place. */
const isUnchanged = (stored: TMessage, shown: TMessage | undefined): boolean =>
  shown !== undefined && (!isReplayed(stored) || stored.created_at === shown.created_at);

const isAfter = (message: TMessage, other: TMessage): boolean => (message.created_at ?? 0) > (other.created_at ?? 0);

/** Requests that leave the list with an event of their own. The host never stores them. */
const isRequest = (message: TMessage): boolean => message.type === 'permission' || message.type === 'ask';

/** True while an event of the stream still has to settle the message. */
export const isOpen = (message: TMessage): boolean => {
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
  /** The stored messages begin with the first one of the conversation. */
  reachesStart: boolean;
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
 * Returns undefined when the list has to stay as it is: nothing is stored yet,
 * or the messages do not reach back to an open search position. `keepsTop` is
 * false when the list now starts with the first stored message. `isIncomplete`
 * is true while a turn runs: the list can lack a part of it that only the end
 * of the turn reveals.
 */
export function updateFromStoredMessages(
  list: TMessage[],
  stored: TMessage[],
  { shownAtRequest, gapAfterId, hasMoreBefore, reachesStart, isRunning }: StoredMessagesUpdate
): { messages: TMessage[]; keepsTop: boolean; isIncomplete: boolean } | undefined {
  const positions = findInList(stored, list);
  const storedAt = new Map(positions.map((position, index) => [position, index]));
  const shared = positions.findIndex((position) => position >= 0);
  const gapEnd = gapAfterId ? list.findIndex((message) => message.id === gapAfterId) + 1 : 0;
  // The rows behind this one came in while the stored messages were read.
  const requested = new Set(shownAtRequest.map((message) => message.id));
  const lastRequested = list.findLastIndex((message) => requested.has(message.id));
  // Older rows than the ones read can still be stored. But a load replaces all questions before its rows.
  const lastReplayed = stored.findLast(isReplayed);
  const isGone = (message: TMessage) =>
    shared < 0 ||
    reachesStart ||
    isAfter(message, stored[shared]) ||
    (lastReplayed !== undefined && !isReplayed(message) && isAfter(lastReplayed, message));
  const hasGone = list.some(
    (message, index) => index <= lastRequested && isStoredFirst(message) && !storedAt.has(index) && isGone(message)
  );
  if (shared < 0 && (gapEnd || (!stored.length && !hasGone))) return undefined;

  // The stored messages in front of the list's first one are older, if the list has not been opened that far.
  const firstOpened = hasMoreBefore && positions[shared] === 0 ? shared : 0;
  // The agent has loaded its session since the list was read, if a replayed row is new or has moved, or if a row is
  // gone that was stored before.
  const isReloaded =
    shared < 0 ||
    hasGone ||
    stored.some(
      (message, index) => index >= firstOpened && isReplayed(message) && !isUnchanged(message, list[positions[index]])
    );
  const first = isReloaded ? 0 : firstOpened;

  // The last load would have replaced these rows, so they were stored after it.
  const sinceLoad = stored.flatMap((message, index) => (index >= first && isReplaceable(message) ? [index] : []));
  // While a turn runs, nothing is taken over from there on: what the list lacks can still be on its way. For a turn
  // that another window started, only a stored row tells that the host is still writing.
  const isWriting = isRunning || sinceLoad.some((index) => stored[index].status === 'work');
  const hasStart = positions[sinceLoad[0]] >= 0;
  const end = isWriting && hasStart ? sinceLoad[0] : stored.length;

  // What led to a message never changes. So the rows before a replayed one that has not moved stay.
  const continuesList = positions[0] >= 0 && isReplayed(stored[0]) && isUnchanged(stored[0], list[positions[0]]);
  const isAbove = (message: TMessage, index: number) =>
    index < gapEnd || (continuesList && !isReplaceable(message) && isAfter(stored[0], message));

  const above = isReloaded ? list.filter((message, index) => !storedAt.has(index) && isAbove(message, index)) : [];
  const messages = [...above];
  let next = 0;
  // An unstored row belongs to the turn of the stored one before it: a running reply stays, and an answered card goes
  // with its turn. When the list lacks the start of a running turn, the row can be of that turn, too.
  let isInCurrentTurn = isWriting && !hasStart;
  const addListUntil = (until: number) => {
    for (; next < until; next += 1) {
      const message = list[next];
      const match = storedAt.get(next);
      if (match !== undefined) {
        messages.push(match < end ? pickVersion(stored[match], message) : message);
        if (isReplayed(message)) isInCurrentTurn = isWriting && !hasStart;
        else if (isReplaceable(message)) isInCurrentTurn = true;
      } else if (!isReloaded) {
        messages.push(message);
      } else if (isStoredFirst(message) && next <= lastRequested) {
        isInCurrentTurn = false;
      } else if ((isInCurrentTurn || next > lastRequested || isRequest(message)) && !isAbove(message, next)) {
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
