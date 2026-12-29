/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TMessage } from '@/common/chat/chatLib';
import type { TConversationRuntimeSummary } from '@/common/config/storage';
import { runningImagesRequestId } from '@/renderer/services/runtime/RunningInput/History/marker';
import { isChildCard } from './SubagentProgress/cardChildren';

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

/** The kinds of rows that the host has stored when no turn runs. A notice can also be one of this window. */
const STORED_TYPES = new Set<TMessage['type']>([
  'text',
  'thinking',
  'acp_tool_call',
  'tool_call',
  'tool_group',
  'plan',
]);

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

/** The host stores a notice without its `msg_id`, so only its text can be compared. */
const getListKey = (message: TMessage): string =>
  message.type === 'tips'
    ? `tips:${message.content?.supersedes_key ?? message.content?.content}`
    : getStoredRowKey(message);

/** Where each of the newest stored messages is in the list, or -1. */
export const findInList = (stored: TMessage[], list: TMessage[]): number[] => {
  const shown = new Map<string, number[]>();
  list.forEach((message, index) => {
    const key = getListKey(message);
    shown.set(key, [...(shown.get(key) ?? []), index]);
  });
  // From the end, because the same notice or tool call ID can come up again.
  const positions = stored.toReversed().map((message) => shown.get(getListKey(message))?.pop() ?? -1);
  return positions.toReversed();
};

/** The chat sorts by time, so a row with another time has another place. */
const isUnchanged = (stored: TMessage, shown: TMessage | undefined): boolean =>
  shown !== undefined && (!isReplayed(stored) || stored.created_at === shown.created_at);

const isAfter = (message: TMessage, other: TMessage): boolean => (message.created_at ?? 0) > (other.created_at ?? 0);

/** The order of the host. */
const compareStored = (a: TMessage, b: TMessage): number =>
  (a.created_at ?? 0) - (b.created_at ?? 0) || (a.id < b.id ? -1 : 1);

/** True while an event of the stream still has to settle the message. */
export const isOpen = (message: TMessage): boolean => {
  if (message.type === 'thinking') return message.content.status !== 'done';
  if (message.type === 'acp_tool_call') {
    return ['pending', 'in_progress'].includes(message.content?.update?.status ?? '');
  }
  return message.status === 'pending';
};

const hasEnded = (tool: TMessage): boolean =>
  tool.type === 'acp_tool_call' &&
  Boolean(tool.content?.update?.status) &&
  !isOpen(tool) &&
  tool.content.update.status !== 'canceled';

/** The words of a text or thinking block. */
const wordsOf = (message: TMessage): string | undefined =>
  message.type === 'text' || message.type === 'thinking' ? message.content.content : undefined;

export const isOpenStep = (message: TMessage): boolean => message.type === 'acp_tool_call' && isOpen(message);

/** The card of a delegated agent or one of its tools. Both can go on after the answer of the turn. */
const isDelegated = (message: TMessage): boolean =>
  message.type === 'acp_tool_call' &&
  (isChildCard(message.content.update.tool_call_id, message.content._meta) ||
    typeof message.content._meta?.parentToolCallId === 'string');

const isForAgent = (message: TMessage): boolean =>
  message.position === 'right' || (message.type === 'text' && Boolean(message.content.teammateMessage));

/**
 * Close the steps that nothing ends any more, because the app was quit while they ran or their turn was stopped.
 * `runtime` is what the host says after `list` was read.
 *
 * While the agent can be at work, only the older turns of Aelix are known to be over: it neither thinks nor speaks
 * before all steps of its last answer have ended. So no step still runs from before a message that has words behind it.
 */
export function closeCutOffSteps(
  current: TMessage[],
  list: TMessage[],
  { is_processing, has_task }: TConversationRuntimeSummary,
  { isAelix, worksBetweenTurns }: { isAelix: boolean; worksBetweenTurns: boolean }
): TMessage[] {
  const canWork = is_processing || (has_task && worksBetweenTurns);
  const words = isAelix ? list.findLastIndex((message) => wordsOf(message) !== undefined && !isForAgent(message)) : -1;
  const end = canWork ? list.findLastIndex((message, i) => i < words && isForAgent(message)) : list.length;
  const cutOff = new Set(
    list.filter((message, i) => i < end && isOpenStep(message) && !(has_task && isDelegated(message)))
  );
  if (cutOff.size === 0) return current;
  // A step that has reported since is another object, and stays as it is.
  return current.map((message) =>
    cutOff.has(message) && message.type === 'acp_tool_call'
      ? { ...message, content: { ...message.content, update: { ...message.content.update, status: 'canceled' } } }
      : message
  );
}

/**
 * The stored row under the ID that the list knows it by, so that an opened card
 * stays open. A notice has no `msg_id`, so an older page finds it by its stored
 * ID only. The content stays, too, if the stored one says the same: the list can
 * have the whole output of a tool. The child of a tool can also have reported
 * more since the messages were read.
 */
const takeOver = (stored: TMessage, shown: TMessage | undefined): TMessage => {
  if (!shown) return stored;
  const keepsContent =
    stored.type === 'acp_tool_call'
      ? !hasEnded(stored) || hasEnded(shown)
      : stored.type === 'tips' ||
        (wordsOf(stored) !== undefined && wordsOf(stored) === wordsOf(shown) && !isOpen(shown));
  const id = stored.msg_id ? shown.id : stored.id;
  const row = { ...stored, id, content: keepsContent ? shown.content : stored.content } as TMessage;
  const fields = Object.keys(row) as Array<keyof TMessage>;
  return fields.every((field) => row[field] === shown[field]) ? shown : row;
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

const findLastRequested = (list: TMessage[], shownAtRequest: TMessage[]): number => {
  const requested = new Set(shownAtRequest.map((message) => message.id));
  return list.findLastIndex((message) => requested.has(message.id));
};

/** True when the list has got new words since the request, so a turn has started or its end is still on its way. */
export function hasNewWords(list: TMessage[], shownAtRequest: TMessage[]): boolean {
  const lastRequested = findLastRequested(list, shownAtRequest);
  const before = new Map(shownAtRequest.map((message) => [message.id, wordsOf(message)]));
  return list.some((message, index) => {
    if (wordsOf(message) === undefined) return false;
    return index > lastRequested || (before.has(message.id) && before.get(message.id) !== wordsOf(message));
  });
}

/**
 * True when the store lacks words of the newest reply in the list, because the
 * host stores a text only now and then, and a thinking block at its end. If the
 * agent has loaded its session since, the reply is over and has a new row.
 */
export function isStoreBehind(stored: TMessage[], list: TMessage[]): boolean {
  const reply = list.findLast((message) => wordsOf(message) !== undefined);
  if (!reply || isReplayed(reply)) return false;
  const row = stored.find((message) => getStoredRowKey(message) === getStoredRowKey(reply));
  if (row) return row.status === 'work';
  const positions = findInList(stored, list);
  // A load since would have replaced every live row, too, and added one for the reply.
  if (stored.some((message, index) => isReplaceable(message) && positions[index] >= 0)) return true;
  const known = positions.findIndex((position) => position >= 0);
  return !stored.some((message, index) => index > known && isReplayed(message) && positions[index] < 0);
}

type StoredMessages = {
  /** The list when the host was asked whether a turn runs. */
  shownAtRequest: TMessage[];
  /** The last row of an open search position. The messages behind it are not loaded. */
  gapAfterId?: string;
  /** Older messages than the list's first one can still be opened. */
  hasMoreBefore: boolean;
  /** The stored messages begin with the first one of the conversation. */
  reachesStart: boolean;
};

/**
 * Show the newest stored messages, as if the chat had been opened again. No
 * turn runs and no card waits, so the host has stored all that it ever stores:
 * a message that is not among them any more is gone.
 *
 * Older pages and a search position stay in front. An answered card, which the
 * host never stores, stays behind the row that it follows, until the agent
 * loads its session again. A notice of this window stays, too.
 *
 * `keepsTop` is false when the list now starts with the first stored message.
 * `hasNews` is true when the list did not know all of them.
 */
export function showStoredMessages(
  list: TMessage[],
  stored: TMessage[],
  { shownAtRequest, gapAfterId, hasMoreBefore, reachesStart }: StoredMessages
): { messages: TMessage[]; keepsTop: boolean; hasNews: boolean } {
  const positions = findInList(stored, list);
  const storedAt = new Map(positions.map((position, index) => [position, index]));
  const keys = new Map(stored.map((message, index) => [getListKey(message), index]));

  // What led to a message never changes. So the rows before a replayed one that has not moved are still the same.
  const continuesList = positions[0] >= 0 && isReplayed(stored[0]) && isUnchanged(stored[0], list[positions[0]]);
  const gapEnd = gapAfterId ? list.findIndex((message) => message.id === gapAfterId) + 1 : 0;
  const isOlder = (message: TMessage, index: number) => {
    if (reachesStart || !stored.length || storedAt.has(index)) return false;
    if (isReplaceable(message)) return index < gapEnd && isAfter(stored[0], message);
    // A notice can have the same time as the message behind it.
    return (index < gapEnd || continuesList) && !isAfter(message, stored[0]);
  };
  // After search jumps they can be in another order. The chat groups tool cards that are neighbours in the list.
  const older = list.filter(isOlder).toSorted(compareStored);
  // The stored messages in front of the list's first one are older, if the list has not been opened that far.
  const top = storedAt.get(0);
  const first = hasMoreBefore && top !== undefined && isUnchanged(stored[top], list[0]) ? top : 0;

  const lastRequested = findLastRequested(list, shownAtRequest);
  const followers = new Map<number, TMessage[]>();
  const newest: TMessage[] = [];
  let previous: number | undefined;
  list.forEach((message, index) => {
    if (isOlder(message, index)) return;
    // The list can have a message in two parts or versions. The stored one takes the place of both.
    const match = storedAt.get(index) ?? keys.get(getListKey(message));
    if (match !== undefined) {
      if (isReplayed(message)) previous = undefined;
      // A stored notice stays when the rest of its turn is replaced.
      else if (isReplaceable(message) || previous !== undefined) previous = match;
    } else if (index > lastRequested) newest.push(message);
    else if (STORED_TYPES.has(message.type)) previous = undefined;
    else if (previous !== undefined) {
      // The clock of a remote window can be wrong. With the time of the row in front, it stays at its place.
      const { created_at } = stored[previous];
      const follower = message.created_at === created_at ? message : { ...message, created_at };
      followers.set(previous, [...(followers.get(previous) ?? []), follower]);
    } else if (message.type === 'tips' && (reachesStart || isAfter(message, stored[0]))) newest.push(message);
  });

  const messages = [
    ...older,
    ...stored
      .map((message, index) => [takeOver(message, list[positions[index]]), ...(followers.get(index) ?? [])])
      .slice(first)
      .flat(),
    ...newest,
  ];
  const keepsTop = older.length > 0 || first > 0 || (positions[0] === 0 && isUnchanged(stored[0], list[0]));
  return { messages, keepsTop, hasNews: positions.slice(first).some((position) => position < 0) };
}
