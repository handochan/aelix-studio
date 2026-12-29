/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import { isStudioManualCallId } from '@/common/chat/chatLib';
import type { TChatConversation } from '@/common/config/storage';
import type { ToolCallUpdate } from '@/common/types/platform/acpTypes';
import { createApprovalWatch } from '@/renderer/pages/conversation/GroupedHistory/utils/approvalWatch';
import { onReconnected, rereadConversation } from '@/renderer/pages/conversation/runtime/afterReconnect';
import { isTurnRunning } from '@/renderer/pages/conversation/utils/conversationRuntime';
import { addEventListener } from '@/renderer/utils/emitter';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

/**
 * Whitelist of message types that indicate content generation is in progress.
 * Only these types should trigger the sidebar loading spinner.
 * Using a whitelist (instead of a blacklist) prevents unknown/internal message
 * types (e.g. slash_commands_updated, acp_context_usage) from falsely
 * triggering the generating state.
 */
const isGeneratingStreamMessage = (type: string): boolean => {
  return (
    type === 'content' ||
    type === 'start' ||
    type === 'thought' ||
    type === 'thinking' ||
    type === 'tool_group' ||
    // Direct-CLI (non-ACP) sessions stream individual `tool_call` frames
    // instead of `tool_group` — measured live: 31 of 34 frames in a 55s tool
    // stretch were `tool_call`. Without this, long tool runs on direct-CLI
    // backends can leave the sidebar spinner dark for the whole stretch.
    type === 'tool_call' ||
    type === 'acp_tool_call' ||
    type === 'acp_permission' ||
    type === 'permission' ||
    type === 'plan'
  );
};

const isTerminalAgentStatus = (data: unknown): boolean => {
  if (!data || typeof data !== 'object') {
    return false;
  }

  const { status } = data as { status?: string };
  return status === 'error' || status === 'disconnected';
};

/** True for stream frames that end a run (finish, error, or a terminal agent status). */
export const isTerminalStreamMessage = (message: { type: string; data: unknown }): boolean => {
  return (
    message.type === 'finish' ||
    message.type === 'error' ||
    (message.type === 'agent_status' && isTerminalAgentStatus(message.data))
  );
};

const isTerminalTurnState = (state: string): boolean => {
  return state === 'ai_waiting_input' || state === 'error' || state === 'stopped';
};

export type SidebarStreamGuardDecision = {
  markGenerating: boolean;
  clearCompleted: boolean;
  lateIgnored: boolean;
};

export const getSidebarStreamGuardDecision = ({
  type,
  completed,
  completedTurnId,
  streamTurnId,
}: {
  type: string;
  completed: boolean;
  /** Turn whose completion set the `completed` flag, when known. */
  completedTurnId?: string | null;
  /** Turn the incoming stream frame belongs to, when known. */
  streamTurnId?: string | null;
}): SidebarStreamGuardDecision => {
  if (!isGeneratingStreamMessage(type)) {
    return {
      markGenerating: false,
      clearCompleted: false,
      lateIgnored: false,
    };
  }

  if (type === 'start') {
    return {
      markGenerating: true,
      clearCompleted: true,
      lateIgnored: false,
    };
  }

  if (completed) {
    // A frame from a DIFFERENT turn than the one that completed is not late —
    // it belongs to a newer turn. codex keeps streaming after ending its
    // prompt turn (unified exec runs the command in a background PTY), so the
    // old turn's completion used to swallow the next turn's whole stream and
    // the sidebar never lit up as generating.
    const isNewerTurn =
      typeof streamTurnId === 'string' &&
      streamTurnId.length > 0 &&
      typeof completedTurnId === 'string' &&
      completedTurnId.length > 0 &&
      streamTurnId !== completedTurnId;
    if (!isNewerTurn) {
      return {
        markGenerating: false,
        clearCompleted: false,
        lateIgnored: true,
      };
    }
    return {
      markGenerating: true,
      clearCompleted: true,
      lateIgnored: false,
    };
  }

  return {
    markGenerating: true,
    clearCompleted: false,
    lateIgnored: false,
  };
};

/**
 * Stream `type` values that represent the agent blocking on the user: a tool
 * permission request (`permission` / `acp_permission`) or a structured question
 * (`ask`). These pause the turn until the user answers, so the sidebar shows a
 * distinct "needs you" icon instead of the generic generating spinner.
 */
export const isWaitingConfirmationStreamMessage = (type: string): boolean => {
  return type === 'permission' || type === 'acp_permission' || type === 'ask';
};

/**
 * Extract the confirmation id from a waiting-confirmation stream frame, aligned
 * with the `id` the backend later carries on the `confirmation.remove` event so
 * the waiting state clears against the right pending request:
 *  - `ask`            → `request_id`
 *  - `permission`     → `call_id` (falls back to `id`)
 *  - `acp_permission` → `tool_call.tool_call_id`
 * Returns `undefined` when the frame carries no usable id.
 */
export const extractConfirmationId = (message: { type?: string; data?: unknown }): string | undefined => {
  const data = message?.data;
  if (!data || typeof data !== 'object') {
    return undefined;
  }
  const record = data as Record<string, unknown>;

  if (message.type === 'ask') {
    return typeof record.request_id === 'string' && record.request_id ? record.request_id : undefined;
  }
  if (message.type === 'permission') {
    if (typeof record.call_id === 'string' && record.call_id) {
      return record.call_id;
    }
    return typeof record.id === 'string' && record.id ? record.id : undefined;
  }
  if (message.type === 'acp_permission') {
    const toolCall = record.tool_call;
    if (toolCall && typeof toolCall === 'object') {
      const id = (toolCall as Record<string, unknown>).tool_call_id;
      return typeof id === 'string' && id ? id : undefined;
    }
    return undefined;
  }
  return undefined;
};

/**
 * The built-in Aion agent sends the request itself as `acp_permission`, without a tool call. Its
 * `id` is the one that `confirmation.remove` carries.
 */
const flatConfirmationId = ({ type, data }: { type: string; data: unknown }): string | undefined => {
  const id = type === 'acp_permission' ? (data as { id?: unknown } | null)?.id : undefined;
  return typeof id === 'string' && id ? id : undefined;
};

/** The tool call that a frame reports as over. */
const endedToolCallId = ({ type, data }: { type: string; data: unknown }): string | undefined => {
  const update = type === 'acp_tool_call' ? (data as Partial<ToolCallUpdate> | null)?.update : undefined;
  return update?.status === 'completed' || update?.status === 'failed' ? update.tool_call_id : undefined;
};

/**
 * Sentinel id standing in for a runtime-reconciled pending confirmation whose
 * concrete id is unknown (the runtime summary only reports a count). Any
 * concrete `confirmation.remove` invalidates this coarse guess (see
 * `applyWaitingConfirmationTransition`).
 */
export const RUNTIME_PENDING_CONFIRMATION_ID = '__runtime_pending__';

export type WaitingConfirmationTransition =
  | { kind: 'mark'; confirmationId: string }
  | { kind: 'unmark'; confirmationId: string }
  | { kind: 'clear' };

/**
 * Pure reducer over one conversation's pending-confirmation-id set. A non-empty
 * set means the conversation is waiting on the user. `unmark` drops the given id
 * AND the runtime sentinel — a concrete resolution invalidates the coarse
 * runtime-derived guess. Never mutates the input.
 */
export const applyWaitingConfirmationTransition = (
  current: ReadonlySet<string>,
  transition: WaitingConfirmationTransition
): Set<string> => {
  if (transition.kind === 'clear') {
    return new Set();
  }
  const next = new Set(current);
  if (transition.kind === 'mark') {
    next.add(transition.confirmationId);
    return next;
  }
  next.delete(transition.confirmationId);
  next.delete(RUNTIME_PENDING_CONFIRMATION_ID);
  return next;
};

/**
 * Pure decision helper mirroring `shouldReconcileMarkGenerating`: a runtime
 * summary lights the sidebar "waiting" icon only when it reports pending
 * confirmations. Clearing is never done via reconcile.
 */
export const shouldReconcileMarkWaiting = (pendingConfirmations: number): boolean => pendingConfirmations > 0;

/** Latest Aelix chats that a new or reconnected window reads once. */
const RECENT_CONVERSATIONS = 10;

type ConversationListSyncSnapshot = {
  conversations: TChatConversation[];
  generatingConversationIds: Set<string>;
  waitingConfirmationConversationIds: Set<string>;
  completionUnreadConversationIds: Set<string>;
  manualUnreadConversationIds: Set<string>;
};

/**
 * Renderer-local, persisted manual "mark as unread" set. Unlike the transient
 * completion-unread set (session-only, auto-cleared on open), this survives app
 * restarts so a user can deliberately flag a conversation to return to later.
 * Stored in localStorage, matching the existing collapsed-sections / workspace
 * expansion / team-pinned persistence pattern.
 */
const MANUAL_UNREAD_STORAGE_KEY = 'conversation-manual-unread-ids';

const readStoredManualUnread = (): Set<string> => {
  try {
    const raw = localStorage.getItem(MANUAL_UNREAD_STORAGE_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw) as unknown;
    return new Set(Array.isArray(arr) ? arr.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
};

const persistManualUnread = () => {
  try {
    localStorage.setItem(MANUAL_UNREAD_STORAGE_KEY, JSON.stringify([...manualUnreadConversationIdsState]));
  } catch {
    // ignore
  }
};

const listeners = new Set<() => void>();

let isStoreInitialized = false;
let conversationsState: TChatConversation[] = [];
let generatingConversationIdsState = new Set<string>();
// Per-conversation set of pending confirmation ids (permission / acp_permission
// / ask). A conversation with a non-empty set is "waiting on the user" and gets
// the distinct sidebar icon. Kept separate from the derived id set below so
// multiple concurrent confirmations clear correctly one at a time.
let waitingConfirmationIdsByConversationState = new Map<string, Set<string>>();
let waitingConfirmationConversationIdsState = new Set<string>();
// How many requests wait in each chat. The row of a Team adds up its members, which have no row.
let waitingConfirmationCountsState: ReadonlyMap<string, number> = new Map();
// Those of them that only a Team list told of, see `noteListedConfirmations`.
const listedConfirmationCounts = new Map<string, number>();
// Chats whose requests this window has heard of since it connected.
const heardConfirmationConversationIds = new Set<string>();
// Chats that have shown since then, by a frame, that they run.
const streamedConversationIds = new Set<string>();
// Chats with an open scoped question: from their S3 model while they are open (Studio #93),
// from `approvalWatch` otherwise (Studio #193). A turn's end does not settle a background
// child's question, so stream frames never change this set.
const openQuestionConversationIds = new Set<string>();
let completionUnreadConversationIdsState = new Set<string>();
let manualUnreadConversationIdsState = readStoredManualUnread();
let completedConversationIdsState = new Set<string>();
let conversation_idsState = new Set<string>();
// The standalone Aelix chats among them, newest first.
let aelixConversationIdsState = new Set<string>();
// Full id → owning project_id map over ALL loaded conversations (incl. the team
// member rows filtered out of `conversationsState`). Every row from
// GET /api/conversations carries project_id, so this lets the route publish the
// active project synchronously on switch — no waiting for the per-conversation
// `conversation.get` to resolve (that async lag painted the previous project's
// tree). `null` = known conversation with no project (or project_id not yet
// backfilled); a missing key = not loaded yet (caller placeholders).
let projectIdByIdState = new Map<string, string | null>();
let activeConversationIdState: string | null = null;
let snapshotState: ConversationListSyncSnapshot = {
  conversations: conversationsState,
  generatingConversationIds: generatingConversationIdsState,
  waitingConfirmationConversationIds: waitingConfirmationConversationIdsState,
  completionUnreadConversationIds: completionUnreadConversationIdsState,
  manualUnreadConversationIds: manualUnreadConversationIdsState,
};

const emitStoreChange = () => {
  snapshotState = {
    conversations: conversationsState,
    generatingConversationIds: generatingConversationIdsState,
    waitingConfirmationConversationIds: waitingConfirmationConversationIdsState,
    completionUnreadConversationIds: completionUnreadConversationIdsState,
    manualUnreadConversationIds: manualUnreadConversationIdsState,
  };
  listeners.forEach((listener) => listener());
};

const subscribeConversationListSync = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const getConversationListSyncSnapshot = (): ConversationListSyncSnapshot => snapshotState;

/**
 * Synchronous lookup of a conversation's owning project id from the in-memory
 * list snapshot (loaded once via GET /api/conversations, every row carrying
 * project_id). Returns the project id string, `null` when the conversation is
 * known but has no project (or its project_id has not been backfilled yet), or
 * `undefined` when the conversation is not in the snapshot yet (brand-new /
 * not-loaded — the caller should placeholder rather than paint a stale project).
 */
export const getSnapshotConversationProjectId = (conversation_id: string): string | null | undefined => {
  if (!projectIdByIdState.has(conversation_id)) return undefined;
  return projectIdByIdState.get(conversation_id) ?? null;
};

/** Test hook: seed the id → project_id map so the sync lookup can be exercised. */
export const setConversationProjectMapForTest = (entries: Array<[string, string | null]>): void => {
  projectIdByIdState = new Map(entries);
};

/**
 * Synchronous lookup of a conversation's display name from the in-memory list
 * snapshot. Used by the turn-completed notification to name the originating
 * conversation. Returns the trimmed name, or `undefined` when the conversation
 * is not loaded yet or has no (non-empty) name — callers fall back to a generic
 * message.
 */
export const getSnapshotConversationName = (conversation_id: string): string | undefined => {
  const conversation = conversationsState.find((item) => item.id === conversation_id);
  const name = conversation?.name?.trim();
  return name ? name : undefined;
};

const refreshConversations = (keepWhenUnreachable = false) => {
  void ipcBridge.database.getUserConversations
    .invoke({ limit: 10000 })
    .then((result) => {
      const items = result?.items;
      if (items && Array.isArray(items)) {
        const filteredData = items.filter((conv) => {
          // Legacy rows from the pre-provider-probe health check flow are hidden
          // from normal history. New health checks must not create conversations.
          const extra = conv.extra as { is_health_check?: boolean; team_id?: string; teamId?: string } | undefined;
          return extra?.is_health_check !== true && !extra?.team_id && !extra?.teamId;
        });
        conversationsState = filteredData;
        const isFirstList = conversation_idsState.size === 0;
        aelixConversationIdsState = new Set(
          filteredData.filter(({ type, extra }) => type === 'acp' && extra?.backend === 'aelix').map(({ id }) => id)
        );
        // Use ALL conversation IDs (including team/legacy health-check rows) so the
        // responseStream listener recognises them as known and doesn't
        // trigger an infinite refreshConversations loop.
        conversation_idsState = new Set(items.map((conversation) => conversation.id));
        // Map ALL rows (unfiltered) so a team member conversation's project_id is
        // resolvable too — the team route looks up its leader conversation here.
        projectIdByIdState = new Map(items.map((conversation) => [conversation.id, conversation.project_id ?? null]));
        emitStoreChange();
        if (isFirstList) watchRecentConversations();
        return;
      }

      conversationsState = [];
      conversation_idsState = new Set();
      projectIdByIdState = new Map();
      emitStoreChange();
    })
    .catch(() => {
      console.error('[WorkspaceGroupedHistory] Failed to load conversations');
      if (keepWhenUnreachable) return;
      conversationsState = [];
      conversation_idsState = new Set();
      projectIdByIdState = new Map();
      emitStoreChange();
    });
};

/** Source of a generating-state transition, logged for field diagnosis. */
type GeneratingTransitionSource = 'stream' | 'reconcile' | 'terminal' | 'turnCompleted' | 'deleted';

const logGeneratingTransition = (conversation_id: string, next: boolean, source: GeneratingTransitionSource) => {
  void ipcBridge.application.writeRendererLog
    .invoke({
      level: 'info',
      tag: 'conversationListSync',
      message: next ? 'sidebar_generating_on' : 'sidebar_generating_off',
      data: {
        conversation_id,
        source,
      },
    })
    .catch(() => {});
};

const markGenerating = (conversation_id: string, source: GeneratingTransitionSource = 'stream') => {
  if (generatingConversationIdsState.has(conversation_id)) {
    return;
  }

  generatingConversationIdsState = new Set(generatingConversationIdsState).add(conversation_id);
  logGeneratingTransition(conversation_id, true, source);
  emitStoreChange();
};

const clearGenerating = (conversation_id: string, source: GeneratingTransitionSource = 'terminal') => {
  if (!generatingConversationIdsState.has(conversation_id)) {
    return;
  }

  const next = new Set(generatingConversationIdsState);
  next.delete(conversation_id);
  generatingConversationIdsState = next;
  logGeneratingTransition(conversation_id, false, source);
  emitStoreChange();
};

/**
 * Pure decision helper: whether a runtime summary's `is_processing` bit
 * should light the sidebar spinner. Clearing is intentionally NOT handled
 * here (and never by this reconcile path) — an idle-looking runtime summary
 * must not fight a live background stream that's still mid-flight; only
 * terminal stream frames / turn.completed are allowed to clear the flag.
 */
export const shouldReconcileMarkGenerating = (isProcessing: boolean): boolean => isProcessing === true;

/**
 * Reconciles the sidebar spinner with authoritative runtime state (e.g. a
 * per-conversation hydrate or send-accepted response). Call this whenever a
 * runtime summary's `is_processing` bit is in hand for a conversation — it
 * covers the case where a WS stream frame was missed (window reload/reconnect
 * race) and the store would otherwise never know the turn is still running.
 */
export const reconcileGeneratingFromRuntime = (conversation_id: string, isProcessing: boolean): void => {
  if (!conversation_id) {
    return;
  }
  if (shouldReconcileMarkGenerating(isProcessing)) {
    markGenerating(conversation_id, 'reconcile');
  }
};

/**
 * Apply a waiting-confirmation transition to a single conversation and, when the
 * waiting boolean flips, refresh the derived id set and notify subscribers. The
 * icon only depends on the boolean, so intra-set churn (a second pending id
 * arriving, one of several clearing) does not emit.
 */
const applyWaitingConfirmation = (conversation_id: string, transition: WaitingConfirmationTransition) => {
  const current = waitingConfirmationIdsByConversationState.get(conversation_id) ?? new Set<string>();
  const next = applyWaitingConfirmationTransition(current, transition);

  const nextMap = new Map(waitingConfirmationIdsByConversationState);
  if (next.size === 0) {
    nextMap.delete(conversation_id);
  } else {
    nextMap.set(conversation_id, next);
  }
  waitingConfirmationIdsByConversationState = nextMap;
  // The sentinel is only a guess. Everything else is news about the requests of this chat.
  if (transition.kind === 'clear' || transition.confirmationId !== RUNTIME_PENDING_CONFIRMATION_ID) {
    heardConfirmationConversationIds.add(conversation_id);
    if (transition.kind === 'clear') listedConfirmationCounts.delete(conversation_id);
    else if (transition.kind === 'unmark' && !current.has(transition.confirmationId)) {
      const listed = listedConfirmationCounts.get(conversation_id) ?? 0;
      listedConfirmationCounts.set(conversation_id, Math.max(0, listed - 1));
    }
  }
  publishWaitingCount(conversation_id);
  publishWaiting(conversation_id);
};

/** Requests that reached this window by a frame of their own. */
const countHeardConfirmations = (conversation_id: string): number => {
  const ids = waitingConfirmationIdsByConversationState.get(conversation_id);
  return ids ? ids.size - (ids.has(RUNTIME_PENDING_CONFIRMATION_ID) ? 1 : 0) : 0;
};

const publishWaitingCount = (conversation_id: string) => {
  const count = countHeardConfirmations(conversation_id) + (listedConfirmationCounts.get(conversation_id) ?? 0);
  if (count === (waitingConfirmationCountsState.get(conversation_id) ?? 0)) {
    return;
  }

  const counts = new Map(waitingConfirmationCountsState);
  if (count > 0) {
    counts.set(conversation_id, count);
  } else {
    counts.delete(conversation_id);
  }
  waitingConfirmationCountsState = counts;
  listeners.forEach((listener) => listener());
};

/** After a reconnect, what was heard before the connection broke is either in the number that the Host gives or over. */
const forgetHeardConfirmations = (conversation_id: string) => {
  const ids = new Map(waitingConfirmationIdsByConversationState);
  ids.delete(conversation_id);
  waitingConfirmationIdsByConversationState = ids;
  publishWaitingCount(conversation_id);
  publishWaiting(conversation_id);
};

/**
 * Take over how many requests a Team list counts for a member. That matters for those from before
 * this window opened, or from while it was offline. Once the window has heard of the member's
 * requests itself, a list adds nothing: it counts the same ones again, or some that were settled
 * while it was on its way.
 */
export const noteListedConfirmations = (conversation_id: string, count: number): void => {
  if (heardConfirmationConversationIds.has(conversation_id)) {
    return;
  }
  listedConfirmationCounts.set(conversation_id, count);
  forgetHeardConfirmations(conversation_id);
};

const publishWaiting = (conversation_id: string) => {
  const isWaiting =
    waitingConfirmationIdsByConversationState.has(conversation_id) || openQuestionConversationIds.has(conversation_id);
  if (waitingConfirmationConversationIdsState.has(conversation_id) === isWaiting) {
    return;
  }

  const derived = new Set(waitingConfirmationConversationIdsState);
  if (isWaiting) {
    derived.add(conversation_id);
  } else {
    derived.delete(conversation_id);
  }
  waitingConfirmationConversationIdsState = derived;
  emitStoreChange();
};

const markWaitingConfirmation = (conversation_id: string, confirmationId: string) => {
  applyWaitingConfirmation(conversation_id, { kind: 'mark', confirmationId });
};

const clearWaitingConfirmationById = (conversation_id: string, confirmationId: string) => {
  applyWaitingConfirmation(conversation_id, { kind: 'unmark', confirmationId });
};

const clearAllWaitingConfirmation = (conversation_id: string) => {
  applyWaitingConfirmation(conversation_id, { kind: 'clear' });
};

/**
 * Reconciles the sidebar "waiting" icon with authoritative runtime state on a
 * per-conversation hydrate/send-accepted response. Mirrors
 * `reconcileGeneratingFromRuntime`: it only ever marks (using a sentinel id, as
 * the runtime summary reports a count, not ids) so a stale idle summary can't
 * fight a live stream; clearing stays with `confirmation.remove` / terminal
 * frames. Covers the window-reload case where the mark stream frame was missed.
 */
export const reconcileWaitingConfirmationFromRuntime = (
  conversation_id: string,
  pendingConfirmations: number
): void => {
  if (!conversation_id) {
    return;
  }
  if (shouldReconcileMarkWaiting(pendingConfirmations)) {
    markWaitingConfirmation(conversation_id, RUNTIME_PENDING_CONFIRMATION_ID);
  }
};

/**
 * What this window knows about the scoped questions of an Aelix chat. The Host sends their
 * frames, and their removal, only to windows subscribed to that chat, so its S3 model reports
 * them instead of the stream (Studio #93), and `approvalWatch` while the chat is not open.
 * @param open - whether one waits for the user, or null when the chat has no S3 model (any more)
 */
export const syncOpenQuestions = (conversation_id: string, open: boolean | null): void => {
  if (open) openQuestionConversationIds.add(conversation_id);
  else openQuestionConversationIds.delete(conversation_id);
  // The model has read the pending list itself, so the runtime summary's count adds nothing.
  if (open !== null) clearWaitingConfirmationById(conversation_id, RUNTIME_PENDING_CONFIRMATION_ID);
  publishWaiting(conversation_id);
};

const backgroundApprovalListeners = new Set<(conversation_id: string) => void>();

/** Run `listener` for each new approval request of an Aelix chat that is not open in this window. */
export const onBackgroundApproval = (listener: (conversation_id: string) => void): (() => void) => {
  backgroundApprovalListeners.add(listener);
  return () => {
    backgroundApprovalListeners.delete(listener);
  };
};

const approvalWatch = createApprovalWatch({
  // Agents of a team ask through the team, and those of other backends ask every window.
  concerns: (id) => aelixConversationIdsState.has(id) || (conversation_idsState.has(id) ? false : undefined),
  heard: countHeardConfirmations,
  isWaiting: (id) => waitingConfirmationConversationIdsState.has(id),
  setWaiting: syncOpenQuestions,
  announce: (id) => backgroundApprovalListeners.forEach((listener) => listener(id)),
});

/** Tell the list that this window shows an Aelix chat, until the returned function is called. */
export const showAelixConversation = approvalWatch.show;

/**
 * A chat sends nothing while it waits, and its list row does not say that it runs. So a window
 * that may have missed the start asks for the latest chats once.
 */
const watchRecentConversations = () => {
  for (const id of [...aelixConversationIdsState].slice(0, RECENT_CONVERSATIONS)) approvalWatch.add(id);
};

const markCompletionUnread = (conversation_id: string) => {
  if (completionUnreadConversationIdsState.has(conversation_id)) {
    return;
  }

  completionUnreadConversationIdsState = new Set(completionUnreadConversationIdsState).add(conversation_id);
  emitStoreChange();
};

const clearCompletionUnreadState = (conversation_id: string) => {
  if (!completionUnreadConversationIdsState.has(conversation_id)) {
    return;
  }

  const next = new Set(completionUnreadConversationIdsState);
  next.delete(conversation_id);
  completionUnreadConversationIdsState = next;
  emitStoreChange();
};

const markManualUnreadState = (conversation_id: string) => {
  if (manualUnreadConversationIdsState.has(conversation_id)) {
    return;
  }

  manualUnreadConversationIdsState = new Set(manualUnreadConversationIdsState).add(conversation_id);
  persistManualUnread();
  emitStoreChange();
};

const clearManualUnreadState = (conversation_id: string) => {
  if (!manualUnreadConversationIdsState.has(conversation_id)) {
    return;
  }

  const next = new Set(manualUnreadConversationIdsState);
  next.delete(conversation_id);
  manualUnreadConversationIdsState = next;
  persistManualUnread();
  emitStoreChange();
};

/** Turn id that put a conversation into the `completed` set (for turn-aware
 *  late-frame detection). */
const completedTurnIdByConversation = new Map<string, string | null>();

const markCompleted = (conversation_id: string, turn_id?: string | null) => {
  completedConversationIdsState = new Set(completedConversationIdsState).add(conversation_id);
  completedTurnIdByConversation.set(conversation_id, turn_id ?? null);
};

const clearCompleted = (conversation_id: string) => {
  if (!completedConversationIdsState.has(conversation_id)) {
    return;
  }

  const next = new Set(completedConversationIdsState);
  next.delete(conversation_id);
  completedConversationIdsState = next;
  completedTurnIdByConversation.delete(conversation_id);
};

const logLateStreamIgnored = (conversation_id: string, type: string) => {
  void ipcBridge.application.writeRendererLog
    .invoke({
      level: 'warn',
      tag: 'conversationRuntimeView',
      message: 'late_stream_ignored_for_runtime',
      data: {
        conversation_id,
        stream_type: type,
      },
    })
    .catch(() => {});
};

/**
 * After a reconnect: a chat that ended while this window could not hear it loses its marks, and one that came to wait
 * for the user gets its mark. Only marked chats are read. A chat that started meanwhile is marked by its next frame,
 * and the requests of a Team's members come with the Team list, see `noteListedConfirmations`.
 */
const rereadMarkedConversations = () => {
  for (const { id } of conversationsState) {
    if (!generatingConversationIdsState.has(id) && !waitingConfirmationIdsByConversationState.has(id)) continue;
    void rereadConversation(id).then((conversation) => {
      if (conversation === undefined) return;
      const runtime = conversation?.runtime;
      if (!streamedConversationIds.has(id) && !(runtime && isTurnRunning(runtime))) {
        const wasGenerating = generatingConversationIdsState.has(id);
        if (wasGenerating && conversation && activeConversationIdState !== id) markCompletionUnread(id);
        clearGenerating(id, 'reconcile');
      }
      // What was heard since the reconnect is newer than this answer.
      if (heardConfirmationConversationIds.has(id)) return;
      forgetHeardConfirmations(id);
      reconcileWaitingConfirmationFromRuntime(id, runtime?.pending_confirmations ?? 0);
    });
  }
};

const setActiveConversationState = (conversation_id: string | null) => {
  activeConversationIdState = conversation_id;
};

const initializeConversationListSyncStore = () => {
  if (isStoreInitialized) {
    return;
  }

  isStoreInitialized = true;
  refreshConversations();

  addEventListener('chat.history.refresh', () => refreshConversations());
  ipcBridge.conversation.listChanged.on((event) => {
    if (event.action === 'deleted') {
      clearGenerating(event.conversation_id, 'deleted');
      approvalWatch.remove(event.conversation_id);
      openQuestionConversationIds.delete(event.conversation_id);
      clearAllWaitingConfirmation(event.conversation_id);
      clearCompletionUnreadState(event.conversation_id);
      clearManualUnreadState(event.conversation_id);
      clearCompleted(event.conversation_id);
    }
    refreshConversations();
  });
  ipcBridge.conversation.confirmation.remove.on((event) => {
    if (!event?.conversation_id || !event.id) {
      return;
    }
    clearWaitingConfirmationById(event.conversation_id, event.id);
  });
  ipcBridge.conversation.responseStream.on((message) => {
    const conversation_id = message.conversation_id;
    if (!conversation_id) {
      return;
    }

    if (!conversation_idsState.has(conversation_id)) {
      refreshConversations();
    }

    if (isTerminalStreamMessage(message)) {
      const wasGenerating = generatingConversationIdsState.has(conversation_id);
      if (wasGenerating && activeConversationIdState !== conversation_id) {
        markCompletionUnread(conversation_id);
      }
      clearGenerating(conversation_id, 'terminal');
      clearAllWaitingConfirmation(conversation_id);
      return;
    }

    // A tool that has ended asks for nothing any more. That is how the agent gives up on a request
    // after five minutes, but Host aelix.15 holds it back until someone answers or stops the run.
    const endedCallId = endedToolCallId(message);
    if (endedCallId && waitingConfirmationIdsByConversationState.get(conversation_id)?.has(endedCallId)) {
      clearWaitingConfirmationById(conversation_id, endedCallId);
    }

    // The chat's S3 model reports its scoped questions (see `syncOpenQuestions`), and output
    // outside any turn, such as a background child's, does not mean the parent is running.
    if (message.bindingId && (message.type === 'acp_permission' || message.turn_id === '')) {
      return;
    }

    // A permission/acp_permission/ask frame pauses the turn on the user — light
    // the distinct "waiting" icon. This is independent of the generating guard
    // (an `ask` frame is not in the generating whitelist, and waiting takes
    // display precedence over the spinner regardless).
    if (isWaitingConfirmationStreamMessage(message.type)) {
      const confirmationId = extractConfirmationId(message) ?? flatConfirmationId(message);
      if (confirmationId) {
        markWaitingConfirmation(conversation_id, confirmationId);
      }
    }
    // A manual approval belongs to no turn, so no turn.completed would end a generating mark.
    if (isStudioManualCallId(message.msg_id)) return;

    const decision = getSidebarStreamGuardDecision({
      type: message.type,
      completed: completedConversationIdsState.has(conversation_id),
      completedTurnId: completedTurnIdByConversation.get(conversation_id) ?? null,
      streamTurnId: message.turn_id ?? null,
    });
    if (decision.clearCompleted) {
      clearCompleted(conversation_id);
    }
    if (decision.lateIgnored) {
      logLateStreamIgnored(conversation_id, message.type);
      return;
    }
    if (decision.markGenerating) {
      streamedConversationIds.add(conversation_id);
      markGenerating(conversation_id, 'stream');
      approvalWatch.add(conversation_id);
    }
  });
  onReconnected(() => {
    heardConfirmationConversationIds.clear();
    streamedConversationIds.clear();
    approvalWatch.resume();
    watchRecentConversations();
    rereadMarkedConversations();
    // New, renamed and deleted chats.
    refreshConversations(true);
  });
  ipcBridge.conversation.turnCompleted.on((event) => {
    if (isTerminalTurnState(event.state) && activeConversationIdState !== event.session_id) {
      markCompletionUnread(event.session_id);
    }
    markCompleted(event.session_id, event.turn_id);
    clearGenerating(event.session_id, 'turnCompleted');
    refreshConversations();
  });
};

/**
 * How many requests and questions wait in the chat of each Team member that has any. The scoped
 * questions of standalone Aelix chats are not in here, see `syncOpenQuestions`.
 */
export const useWaitingConfirmationCounts = (): ReadonlyMap<string, number> =>
  useSyncExternalStore(subscribeConversationListSync, () => waitingConfirmationCountsState);

export const useConversationListSync = () => {
  useEffect(() => {
    initializeConversationListSyncStore();
    // This hook lives as long as the signed-in layout.
    approvalWatch.start();
    watchRecentConversations();
    return approvalWatch.stop;
  }, []);

  const {
    conversations,
    generatingConversationIds,
    waitingConfirmationConversationIds,
    completionUnreadConversationIds,
    manualUnreadConversationIds,
  } = useSyncExternalStore(
    subscribeConversationListSync,
    getConversationListSyncSnapshot,
    getConversationListSyncSnapshot
  );

  const clearCompletionUnread = useCallback((conversation_id: string) => {
    clearCompletionUnreadState(conversation_id);
  }, []);

  const markManualUnread = useCallback((conversation_id: string) => {
    markManualUnreadState(conversation_id);
  }, []);

  const clearManualUnread = useCallback((conversation_id: string) => {
    clearManualUnreadState(conversation_id);
  }, []);

  const setActiveConversation = useCallback((conversation_id: string | null) => {
    setActiveConversationState(conversation_id);
  }, []);

  const isConversationGenerating = useCallback(
    (conversation_id: string) => {
      return generatingConversationIds.has(conversation_id);
    },
    [generatingConversationIds]
  );

  const isConversationWaitingConfirmation = useCallback(
    (conversation_id: string) => {
      return waitingConfirmationConversationIds.has(conversation_id);
    },
    [waitingConfirmationConversationIds]
  );

  const hasCompletionUnread = useCallback(
    (conversation_id: string) => {
      return completionUnreadConversationIds.has(conversation_id);
    },
    [completionUnreadConversationIds]
  );

  const isManualUnread = useCallback(
    (conversation_id: string) => {
      return manualUnreadConversationIds.has(conversation_id);
    },
    [manualUnreadConversationIds]
  );

  return {
    conversations,
    isConversationGenerating,
    isConversationWaitingConfirmation,
    hasCompletionUnread,
    clearCompletionUnread,
    isManualUnread,
    markManualUnread,
    clearManualUnread,
    setActiveConversation,
  };
};
