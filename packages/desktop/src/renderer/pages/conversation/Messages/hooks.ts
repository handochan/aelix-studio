/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import type { AgentStreamErrorInfo, IMessageText, IMessageTips, TMessage } from '@/common/chat/chatLib';
import {
  composeMessage,
  mergeAcpToolCallContent,
  mergeTextMessageContent,
  normalizeAgentStreamError,
  normalizeTextMessageContent,
  preferTextMessageVersion,
  sanitizeAcpToolCallContent,
} from '@/common/chat/chatLib';
import { useCallback, useEffect, useReducer, useRef } from 'react';
import { createContext } from '@renderer/utils/ui/createContext';
import { onReconnected, rereadConversation } from '@/renderer/pages/conversation/runtime/afterReconnect';
import { getConversationOrNull } from '@/renderer/pages/conversation/utils/conversationCache';
import { isConversationProcessing } from '@/renderer/pages/conversation/utils/conversationRuntime';
import {
  onConversationRuntimeReady,
  pendingConversationRuntime,
} from '@/renderer/pages/conversation/utils/ensureConversationRuntime';
import {
  closeCutOffSteps,
  countMissingMessages,
  findInList,
  getPageRowKey,
  hasNewWords,
  isOpen,
  isOpenStep,
  isStoreBehind,
  showStoredMessages,
} from './acp/storedMessages';
import {
  DEFAULT_MESSAGE_PAGE_LIMIT,
  MAX_MESSAGE_PAGE_LIMIT,
  isAgentNotRunning,
  loadConversationAnchorWindow,
  loadConversationMessagePage,
  loadLatestConversationMessages,
} from '@/renderer/utils/chat/messagePagination';

const [useMessageList, MessageListProvider, useUpdateMessageList] = createContext([] as TMessage[]);
const [useMessageListLoading, MessageListLoadingProvider, useUpdateMessageListLoading] = createContext(false);

const [useChatKey, ChatKeyProvider] = createContext('');

export type MessagePaginationState = {
  oldestCursor?: string;
  newestCursor?: string;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  isLoadingBefore: boolean;
  isLoadingAnchor: boolean;
  /** Why the last request for older messages failed. */
  beforeError?: 'agentNotRunning' | 'failed';
  /** The last row of an open search position, when messages behind it are not loaded. */
  gapAfterId?: string;
};

const EMPTY_MESSAGE_PAGINATION_STATE: MessagePaginationState = {
  hasMoreBefore: false,
  hasMoreAfter: false,
  isLoadingBefore: false,
  isLoadingAnchor: false,
};

const [useMessagePaginationState, MessagePaginationProvider, useUpdateMessagePaginationState] =
  createContext<MessagePaginationState>(EMPTY_MESSAGE_PAGINATION_STATE);

/** How many pages a refresh reads at most. */
const MAX_REFRESH_PAGES = 6;

const beforeUpdateMessageListStack: Array<(list: TMessage[]) => TMessage[]> = [];

/** Live messages wait in batches for a timer. Each entry writes one batch to its list at once. */
const waitingBatches = new Set<() => void>();

// 消息索引缓存类型定义
// Message index cache type definitions
interface MessageIndex {
  msgIdIndex: Map<string, number>; // msg_id -> index
  call_idIndex: Map<string, number>; // tool_call.call_id -> index
  tool_call_idIndex: Map<string, number>; // acp_tool_call.update.tool_call_id -> index
  permission_call_idIndex: Map<string, number>; // permission.content.call_id -> index
  terminal_idIndex: Map<string, number>; // acp_terminal_output.content.terminal_id -> index
}

function getMessageIndexKey(message: TMessage): string | undefined {
  if (!message.msg_id) return undefined;
  // Every frame of a turn shares one msg_id, so any type that needs its own
  // slot in the shared msgIdIndex must namespace its key. Without this, a plan
  // update resolves to whatever frame was appended last and rewrites it.
  if (message.type === 'thinking') return `thinking:${message.msg_id}`;
  if (message.type === 'plan') return `plan:${message.msg_id}`;
  return message.msg_id;
}

// 使用 WeakMap 缓存索引，当列表被 GC 时自动清理
// Use WeakMap to cache index, auto-cleanup when list is GC'd
const indexCache = new WeakMap<TMessage[], MessageIndex>();

export function logDroppedToolCallWithoutCallId(message: TMessage | undefined): boolean {
  if (!message) return false;
  if (message.type !== 'tool_call' || message.content?.call_id) return false;

  console.warn('[tool-call] dropped tool_call without call_id');
  return true;
}

// 构建消息索引
// Build message index
export function buildMessageIndex(list: TMessage[]): MessageIndex {
  const msgIdIndex = new Map<string, number>();
  const call_idIndex = new Map<string, number>();
  const tool_call_idIndex = new Map<string, number>();
  const permission_call_idIndex = new Map<string, number>();
  const terminal_idIndex = new Map<string, number>();

  for (let i = 0; i < list.length; i++) {
    const msg = list[i];
    const msgIndexKey = getMessageIndexKey(msg);
    if (msgIndexKey) {
      msgIdIndex.set(msgIndexKey, i);
    }
    if (msg.type === 'tool_call' && msg.content?.call_id) {
      call_idIndex.set(msg.content.call_id, i);
    }
    if (msg.type === 'acp_tool_call' && msg.content?.update?.tool_call_id) {
      tool_call_idIndex.set(msg.content.update.tool_call_id, i);
    }
    if (msg.type === 'permission' && msg.content?.call_id && !msg.isOutdated) {
      permission_call_idIndex.set(msg.content.call_id, i);
    }
    if (msg.type === 'acp_terminal_output' && msg.content?.terminal_id) {
      terminal_idIndex.set(msg.content.terminal_id, i);
    }
  }

  return { msgIdIndex, call_idIndex, tool_call_idIndex, permission_call_idIndex, terminal_idIndex };
}

// 获取或构建索引（带缓存）
// Get or build index with caching
function getOrBuildIndex(list: TMessage[]): MessageIndex {
  let cached = indexCache.get(list);
  if (!cached) {
    cached = buildMessageIndex(list);
    indexCache.set(list, cached);
  }
  return cached;
}

const sanitizeMessageForList = (message: TMessage): TMessage =>
  message.type === 'acp_tool_call'
    ? ({ ...message, content: sanitizeAcpToolCallContent(message.content) } as TMessage)
    : message;

/**
 * Whether a message takes the place of the last one with its `msg_id`, which every frame of a turn shares. A notice is a
 * newer version of a notice only: the error that ends a turn comes behind its last step or its last words. A request
 * that still waits ends with the turn, so the error does take its place.
 */
const takesPlaceOf = (message: TMessage, existing: TMessage): boolean => {
  if (message.type !== 'tips' || existing.type === 'tips') return true;
  return message.content.type === 'error' && ['permission', 'acp_permission', 'ask'].includes(existing.type);
};

// 使用索引优化的消息合并函数
// Index-optimized message compose function
export function composeMessageWithIndex(
  message: TMessage | undefined,
  list: TMessage[],
  index: MessageIndex
): TMessage[] {
  if (!message) return list || [];

  if (logDroppedToolCallWithoutCallId(message)) {
    return list || [];
  }

  if (!list?.length) {
    const firstMessage = sanitizeMessageForList(message);
    // Update index when adding first message
    const msgIndexKey = getMessageIndexKey(firstMessage);
    if (msgIndexKey) {
      index.msgIdIndex.set(msgIndexKey, 0);
    }
    return [firstMessage];
  }

  const last = list[list.length - 1];

  // 对于 tool_group 类型，使用原始的 composeMessage（因为涉及内部数组匹配）
  // For tool_group type, use original composeMessage (involves inner array matching)
  // After composeMessage, the returned list may have different length/ordering,
  // so we must invalidate the index to prevent stale lookups in subsequent calls.
  if (message.type === 'tool_group') {
    const result = composeMessage(message, list);
    if (result !== list) {
      // Rebuild index maps from the new list to keep them in sync
      const rebuilt = buildMessageIndex(result);
      index.msgIdIndex = rebuilt.msgIdIndex;
      index.call_idIndex = rebuilt.call_idIndex;
      index.tool_call_idIndex = rebuilt.tool_call_idIndex;
      index.permission_call_idIndex = rebuilt.permission_call_idIndex;
    }
    return result;
  }

  // A superseding tip replaces its predecessor wherever it already sits in the
  // list instead of appending: codex reports a stalled turn as a series of retry
  // attempts ("Reconnecting... 1/5", then 2/5 …) and the user should watch one
  // card count up rather than collect ten near-identical ones. Matching on the
  // key — not msg_id, which differs per attempt — also survives other messages
  // arriving in between. Tips are rare, so the scan costs nothing.
  if (message.type === 'tips' && message.content?.supersedes_key) {
    const key = message.content.supersedes_key;
    const existingIdx = list.findIndex((item) => item.type === 'tips' && item.content?.supersedes_key === key);
    if (existingIdx >= 0) {
      const newList = list.slice();
      newList[existingIdx] = { ...list[existingIdx], ...message, content: message.content } as TMessage;
      return newList;
    }
    const newIdx = list.length;
    const msgIndexKey = getMessageIndexKey(message);
    if (msgIndexKey) index.msgIdIndex.set(msgIndexKey, newIdx);
    return list.concat(message);
  }

  // tool_call: 使用 call_idIndex 快速查找
  // tool_call: use call_idIndex for fast lookup
  if (message.type === 'tool_call' && message.content?.call_id) {
    const existingIdx = index.call_idIndex.get(message.content.call_id);
    if (existingIdx !== undefined && existingIdx < list.length) {
      const existingMsg = list[existingIdx];
      if (existingMsg.type === 'tool_call') {
        const newList = list.slice();
        const merged = { ...existingMsg.content, ...message.content };
        newList[existingIdx] = { ...existingMsg, content: merged };
        return newList;
      }
    }
    // 未找到，添加新消息并更新索引
    // A TERMINAL frame that finds no card to settle is suspicious: it means the
    // running card is somewhere else (or was never indexed), so the user is left
    // with a spinner that never stops plus a duplicate card. Codex's detached
    // exec makes this reachable — its terminal lands minutes later, under a
    // different turn. Log it so the next occurrence is diagnosable.
    const status = (message.content as { status?: string } | undefined)?.status;
    if (status === 'completed' || status === 'error' || status === 'canceled') {
      console.warn('[tool-call] terminal frame found no card to settle; appending a new one', {
        indexed_call_ids: index.call_idIndex.size,
        list_len: list.length,
      });
    }
    const newIdx = list.length;
    index.call_idIndex.set(message.content.call_id, newIdx);
    const msgIndexKey = getMessageIndexKey(message);
    if (msgIndexKey) index.msgIdIndex.set(msgIndexKey, newIdx);
    return list.concat(message);
  }

  // acp_terminal_output: one live card per terminal_id, replaced in place
  // (every frame of a turn shares msg_id, so the generic msg_id arm would
  // collapse two terminals of the same turn into one card).
  if (message.type === 'acp_terminal_output' && message.content?.terminal_id) {
    const existingIdx = index.terminal_idIndex.get(message.content.terminal_id);
    if (existingIdx !== undefined && existingIdx < list.length) {
      const existingMsg = list[existingIdx];
      if (existingMsg.type === 'acp_terminal_output') {
        const newList = list.slice();
        newList[existingIdx] = { ...existingMsg, content: message.content };
        return newList;
      }
    }
    const newIdx = list.length;
    index.terminal_idIndex.set(message.content.terminal_id, newIdx);
    return list.concat(message);
  }

  // acp_tool_call: use tool_call_idIndex for fast lookup
  if (message.type === 'acp_tool_call' && message.content?.update?.tool_call_id) {
    const existingIdx = index.tool_call_idIndex.get(message.content.update.tool_call_id);
    if (existingIdx !== undefined && existingIdx < list.length) {
      const existingMsg = list[existingIdx];
      if (existingMsg.type === 'acp_tool_call') {
        const newList = list.slice();
        const merged = mergeAcpToolCallContent(existingMsg.content, message.content);
        newList[existingIdx] = { ...existingMsg, content: merged };
        return newList;
      }
    }
    // 未找到，添加新消息并更新索引
    const newIdx = list.length;
    index.tool_call_idIndex.set(message.content.update.tool_call_id, newIdx);
    const msgIndexKey = getMessageIndexKey(message);
    if (msgIndexKey) index.msgIdIndex.set(msgIndexKey, newIdx);
    return list.concat(sanitizeMessageForList(message));
  }

  // permission: use call_id for recovery/live stream dedupe.
  if (message.type === 'permission' && message.content?.call_id) {
    const existingIdx = index.permission_call_idIndex.get(message.content.call_id);
    if (existingIdx !== undefined && existingIdx < list.length) {
      const existingMsg = list[existingIdx];
      if (existingMsg.type === 'permission') {
        const newList = list.slice();
        newList[existingIdx] = { ...existingMsg, ...message, content: message.content };
        return newList;
      }
    }
    const newIdx = list.length;
    index.permission_call_idIndex.set(message.content.call_id, newIdx);
    const msgIndexKey = getMessageIndexKey(message);
    if (msgIndexKey) index.msgIdIndex.set(msgIndexKey, newIdx);
    return list.concat(message);
  }

  // text message: merge only with the latest contiguous streaming chunk.
  // text 消息: 只与最后一条连续的流式片段合并，保留被工具/思考打断后的消息边界。
  if (message.type === 'text' && message.msg_id) {
    const existingIdx = index.msgIdIndex.get(message.msg_id);
    if (existingIdx !== undefined && existingIdx < list.length) {
      const existingMsg = list[existingIdx];
      if (existingMsg.type === 'text') {
        // User messages (right position) are complete — skip if already exists to prevent duplicates
        if (message.position === 'right') {
          return list;
        }
        // Complete teammate messages are not streaming chunks — skip if already exists
        if ((message.content as { teammateMessage?: boolean })?.teammateMessage) {
          return list;
        }
      }
    }

    if (last.type === 'text' && last.msg_id === message.msg_id) {
      const newList = list.slice();
      newList[newList.length - 1] = {
        ...last,
        content: mergeTextMessageContent(last.content, message.content),
      };
      return newList;
    }

    const newIdx = list.length;
    index.msgIdIndex.set(message.msg_id, newIdx);
    return list.concat(message);
  }

  // thinking message: merge only with the latest contiguous thinking chunk.
  // Uses "thinking:${msg_id}" key to avoid collision with text messages sharing the same msg_id.
  if (message.type === 'thinking' && message.msg_id) {
    const thinkingKey = `thinking:${message.msg_id}`;
    if (message.content.status === 'done') {
      const existingIdx = index.msgIdIndex.get(thinkingKey);
      if (existingIdx !== undefined && existingIdx < list.length) {
        const existingMsg = list[existingIdx];
        if (existingMsg.type === 'thinking') {
          const newList = list.slice();
          newList[existingIdx] = {
            ...existingMsg,
            content: {
              ...existingMsg.content,
              status: 'done' as const,
              duration: message.content.duration,
              subject: message.content.subject || existingMsg.content.subject,
            },
          };
          return newList;
        }
      }
      // The stored version has taken its place, or this window has missed the block.
      if (!message.content.content) return list;
    }

    if (last.type === 'thinking' && last.msg_id === message.msg_id) {
      const newList = list.slice();
      newList[newList.length - 1] = {
        ...last,
        content: {
          ...last.content,
          content: last.content.content + message.content.content,
          subject: message.content.subject || last.content.subject,
        },
      };
      return newList;
    }

    const newIdx = list.length;
    index.msgIdIndex.set(thinkingKey, newIdx);
    return list.concat(message);
  }

  // plan message: a full-replacement snapshot, updated in place.
  // The key is namespaced (see getMessageIndexKey) because the whole turn shares
  // one msg_id. The type guard is a second line of defence: a stale index entry
  // must never let a plan overwrite a different kind of message.
  if (message.type === 'plan' && message.msg_id) {
    const planKey = `plan:${message.msg_id}`;
    const existingIdx = index.msgIdIndex.get(planKey);
    if (existingIdx !== undefined && existingIdx < list.length) {
      const existingMsg = list[existingIdx];
      if (existingMsg.type === 'plan') {
        const newList = list.slice();
        newList[existingIdx] = { ...existingMsg, content: message.content } as TMessage;
        return newList;
      }
    }
    const newIdx = list.length;
    index.msgIdIndex.set(planKey, newIdx);
    return list.concat(message);
  }

  // agent_status / tips and other msg_id-based messages:
  // replace the existing item in place instead of appending duplicates.
  if (message.msg_id) {
    const existingIdx = index.msgIdIndex.get(message.msg_id);
    const existingMsg = existingIdx === undefined ? undefined : list[existingIdx];
    if (existingIdx !== undefined && existingMsg && takesPlaceOf(message, existingMsg)) {
      const newList = list.slice();
      newList[existingIdx] = {
        ...existingMsg,
        ...message,
        content: message.content,
      } as TMessage;
      return newList;
    }
  }

  // Other types: fallback to last message check
  // 其他类型: 回退到检查最后一条消息
  if (last.msg_id !== message.msg_id || last.type !== message.type) {
    // Add new message and update index
    const newIdx = list.length;
    const msgIndexKey = getMessageIndexKey(message);
    if (msgIndexKey) index.msgIdIndex.set(msgIndexKey, newIdx);
    return list.concat(message);
  }

  // Merge other message types with same msg_id
  const newList = list.slice();
  const lastIdx = newList.length - 1;
  newList[lastIdx] = { ...last, ...message };
  return newList;
}

export const useMergeLiveMessage = () => {
  const update = useUpdateMessageList();
  const pendingRef = useRef<Array<{ message: TMessage; add: boolean }>>([]);
  const rafRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = useCallback(() => {
    if (rafRef.current !== null) clearTimeout(rafRef.current);
    rafRef.current = null;
    waitingBatches.delete(flush);

    const pending = pendingRef.current;
    if (!pending.length) return;
    pendingRef.current = [];
    update((list) => {
      // 获取或构建索引用于快速查找 (O(1) instead of O(n))
      // Get or build index for fast lookup
      const index = getOrBuildIndex(list);
      let newList = list;

      for (const item of pending) {
        if (!item.message) {
          continue;
        }

        if (logDroppedToolCallWithoutCallId(item.message)) {
          continue;
        }

        if (item.add) {
          // 新增消息，更新索引
          // New message, update index
          const msg = sanitizeMessageForList(item.message);
          const newIdx = newList.length;
          const msgIndexKey = getMessageIndexKey(msg);
          if (msgIndexKey) index.msgIdIndex.set(msgIndexKey, newIdx);
          if (msg.type === 'tool_call' && msg.content?.call_id) {
            index.call_idIndex.set(msg.content.call_id, newIdx);
          }
          if (msg.type === 'acp_tool_call' && msg.content?.update?.tool_call_id) {
            index.tool_call_idIndex.set(msg.content.update.tool_call_id, newIdx);
          }
          if (msg.type === 'permission' && msg.content?.call_id) {
            index.permission_call_idIndex.set(msg.content.call_id, newIdx);
          }
          if (msg.type === 'acp_terminal_output' && msg.content?.terminal_id) {
            index.terminal_idIndex.set(msg.content.terminal_id, newIdx);
          }
          newList = newList.concat(msg);
        } else {
          // 使用索引优化的消息合并
          // Use index-optimized message compose
          newList = composeMessageWithIndex(item.message, newList, index);
        }

        while (beforeUpdateMessageListStack.length) {
          newList = beforeUpdateMessageListStack.shift()!(newList);
        }
      }
      return newList;
    });

    rafRef.current = setTimeout(flush);
  }, []);

  useEffect(() => {
    return () => {
      waitingBatches.delete(flush);
      if (rafRef.current !== null) {
        clearTimeout(rafRef.current);
      }
    };
  }, [flush]);

  return useCallback(
    (message: TMessage | undefined, add = false) => {
      if (!message) {
        return;
      }
      pendingRef.current.push({ message, add });
      waitingBatches.add(flush);
      if (rafRef.current === null) {
        rafRef.current = setTimeout(flush);
      }
    },
    [flush]
  );
};

export const useAddOrUpdateMessage = useMergeLiveMessage;

export const useRemoveMessageByMsgId = () => {
  const update = useUpdateMessageList();

  return useCallback(
    (msgId: string) => {
      update((list) => list.filter((message) => message.msg_id !== msgId));
    },
    [update]
  );
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseJsonRecord = (value: unknown): Record<string, unknown> | undefined => {
  if (isRecord(value)) return value;
  if (typeof value !== 'string') return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const normalizeTipType = (value: unknown, fallback: IMessageTips['content']['type']) =>
  value === 'success' || value === 'warning' || value === 'error' || value === 'info' ? value : fallback;

const normalizePersistedWorkspaceRuntimeError = (
  parsed: Record<string, unknown>,
  message: string
): AgentStreamErrorInfo | undefined => {
  if (
    parsed.code !== 'WORKSPACE_PATH_RUNTIME_UNAVAILABLE' &&
    parsed.code !== 'WORKSPACE_PATH_CONTAINS_WHITESPACE_RUNTIME_UNSUPPORTED'
  ) {
    return undefined;
  }

  const details = isRecord(parsed.details) ? parsed.details : undefined;
  const workspacePath = typeof details?.workspace_path === 'string' ? details.workspace_path : undefined;
  if (!workspacePath) {
    return undefined;
  }

  const persistedError = isRecord(parsed.error) ? parsed.error : undefined;
  const detail = typeof persistedError?.detail === 'string' ? persistedError.detail : message;

  return {
    message,
    code: 'WORKSPACE_PATH_RUNTIME_UNAVAILABLE',
    ownership: 'aionui',
    detail,
    workspacePath,
    retryable: false,
    feedback_recommended: false,
  };
};

const classifyPersistedSendFailure = (
  parsed: Record<string, unknown>,
  message: string
): AgentStreamErrorInfo | undefined => {
  if (typeof parsed.source !== 'string' && typeof parsed.code !== 'string') {
    return undefined;
  }

  const persistedCode = typeof parsed.code === 'string' ? parsed.code : undefined;
  const structuredContent = isRecord(parsed.structuredContent) ? parsed.structuredContent : undefined;
  const domainCode =
    typeof structuredContent?.domainCode === 'string'
      ? structuredContent.domainCode
      : typeof parsed.domainCode === 'string'
        ? parsed.domainCode
        : undefined;
  const effectiveCode = domainCode || persistedCode;

  if (
    effectiveCode === 'MCP_HTTP_RESPONSE_READ_FAILED' ||
    effectiveCode === 'MCP_TOOL_REMOTE_ERROR' ||
    effectiveCode === 'MCP_TOOL_RESPONSE_UNEXPECTED' ||
    effectiveCode === 'MCP_TCP_READ_FAILED' ||
    effectiveCode === 'TEAM_SERVICE_UNAVAILABLE'
  ) {
    return {
      message,
      code: effectiveCode,
      ownership: 'aionui',
      detail: message,
      retryable: true,
      feedback_recommended: true,
    };
  }

  if (
    effectiveCode === 'TEAM_ASSISTANT_ID_REQUIRED' ||
    effectiveCode === 'TEAM_ASSISTANT_NOT_FOUND' ||
    effectiveCode === 'TEAM_ASSISTANT_FIELD_UNSUPPORTED'
  ) {
    return {
      message,
      code: effectiveCode,
      ownership: 'aionui',
      detail: message,
      retryable: false,
      feedback_recommended: false,
    };
  }

  if (persistedCode === 'BAD_GATEWAY') {
    return {
      message,
      code: 'UNKNOWN_UPSTREAM_ERROR',
      ownership: 'unknown_upstream',
      detail: message,
      retryable: true,
      feedback_recommended: true,
    };
  }

  if (persistedCode === 'INTERNAL_ERROR') {
    return {
      message,
      code: 'AIONUI_INTERNAL_ERROR',
      ownership: 'aionui',
      detail: message,
      retryable: true,
      feedback_recommended: true,
    };
  }

  if (persistedCode?.startsWith('AIONUI_')) {
    return { message, code: persistedCode, ownership: 'aionui', detail: message, retryable: true };
  }
  if (persistedCode?.startsWith('USER_AGENT_')) {
    return { message, code: persistedCode, ownership: 'user_agent', detail: message, retryable: true };
  }
  if (persistedCode?.startsWith('USER_LLM_PROVIDER_')) {
    return {
      message,
      code: persistedCode,
      ownership: 'user_llm_provider',
      detail: message,
      retryable: false,
      feedback_recommended: false,
    };
  }
  if (persistedCode === 'UNKNOWN_UPSTREAM_ERROR') {
    return {
      message,
      code: persistedCode,
      ownership: 'unknown_upstream',
      detail: message,
      retryable: true,
      feedback_recommended: true,
    };
  }

  if (parsed.source === 'send_failed') {
    return {
      message,
      code: 'AIONUI_INTERNAL_ERROR',
      ownership: 'aionui',
      detail: message,
      retryable: true,
      feedback_recommended: true,
    };
  }

  return undefined;
};

const normalizeDbTipsMessage = (msg: TMessage): TMessage => {
  if (msg.type !== 'tips') return msg;
  const parsed = parseJsonRecord(msg.content);
  if (!parsed || typeof parsed.content !== 'string') return msg;

  const existingContent = isRecord(msg.content) ? msg.content : undefined;
  const fallbackType =
    existingContent?.type === 'success' ||
    existingContent?.type === 'warning' ||
    existingContent?.type === 'error' ||
    existingContent?.type === 'info'
      ? existingContent.type
      : 'error';
  const tipType = normalizeTipType(parsed.type ?? parsed.severity, fallbackType);
  const code =
    typeof parsed.code === 'string'
      ? parsed.code
      : typeof existingContent?.code === 'string'
        ? existingContent.code
        : undefined;
  const params = isRecord(parsed.params)
    ? parsed.params
    : isRecord(existingContent?.params)
      ? existingContent.params
      : undefined;
  const structuredError =
    tipType === 'error'
      ? (normalizePersistedWorkspaceRuntimeError(parsed, parsed.content) ??
        normalizeAgentStreamError(parsed.error) ??
        classifyPersistedSendFailure(parsed, parsed.content) ??
        normalizeAgentStreamError({ ...parsed, message: parsed.content }))
      : undefined;

  // The merge key has to survive the round trip: it is what tells the history
  // fold below that these rows are one card the user watched count up, not a
  // stack of separate warnings.
  const supersedesKey =
    typeof parsed.supersedes_key === 'string' && parsed.supersedes_key
      ? parsed.supersedes_key
      : typeof existingContent?.supersedes_key === 'string' && existingContent.supersedes_key
        ? existingContent.supersedes_key
        : undefined;

  return {
    ...msg,
    content: {
      content: parsed.content,
      type: tipType,
      ...(tipType !== 'error' && code ? { code } : {}),
      ...(tipType !== 'error' && params ? { params } : {}),
      ...(structuredError ? { error: structuredError } : {}),
      ...(supersedesKey ? { supersedes_key: supersedesKey } : {}),
    },
  } as IMessageTips;
};

/**
 * Collapse superseding tips loaded from history into the single card the user
 * saw live. Every retry attempt is persisted — the backend cannot know which
 * one turns out to be the last — so without this, reopening a conversation
 * re-expands "Reconnecting... 1/5" through "5/5" into a stack, even though the
 * live stream had folded them into one card counting up.
 *
 * The first occurrence keeps its position (so scroll anchors and ordering are
 * stable) and carries the newest attempt's content, which is exactly what the
 * live merge in composeMessageWithIndex produces.
 */
export function foldSupersededTips(messages: TMessage[]): TMessage[] {
  const supersedesKeyOf = (message: TMessage): string | undefined =>
    message.type === 'tips' ? message.content?.supersedes_key : undefined;

  const latestByKey = new Map<string, TMessage>();
  for (const message of messages) {
    const key = supersedesKeyOf(message);
    if (key) latestByKey.set(key, message);
  }
  if (!latestByKey.size) return messages;

  const seen = new Set<string>();
  const folded: TMessage[] = [];
  for (const message of messages) {
    const key = supersedesKeyOf(message);
    if (!key) {
      folded.push(message);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    const latest = latestByKey.get(key);
    folded.push(!latest || latest === message ? message : ({ ...message, content: latest.content } as TMessage));
  }
  return folded.length === messages.length ? messages : folded;
}

/**
 * Normalize a message loaded from backend DB into renderer runtime shape.
 */
export function normalizeDbMessage(msg: TMessage): TMessage {
  if (msg.type === 'tips') return normalizeDbTipsMessage(msg);
  if (msg.type !== 'text') return msg;

  return {
    ...msg,
    content: normalizeTextMessageContent((msg as IMessageText).content),
  };
}

const preferPersistedOrLiveMessage = (persisted: TMessage, live: TMessage): TMessage => {
  if (persisted.type === 'text' && live.type === 'text') {
    return preferTextMessageVersion(persisted, live);
  }
  // A tool can have reported more since the page was read.
  if (persisted.type === 'acp_tool_call' && live.type === 'acp_tool_call' && isOpen(persisted)) {
    return { ...persisted, content: mergeAcpToolCallContent(persisted.content, live.content) };
  }
  return persisted;
};

function mergeLoadedPageWithCurrent(conversationId: string, messages: TMessage[], currentList: TMessage[]): TMessage[] {
  if (!currentList.length) return foldSupersededTips(messages);

  const sameConversation = currentList.filter((message) => message.conversation_id === conversationId);
  if (!sameConversation.length) return foldSupersededTips(messages);

  const currentById = new Map(sameConversation.map((message) => [message.id, message]));
  const currentByKey = new Map(sameConversation.map((message) => [getPageRowKey(message), message]));
  const loadedIds = new Set(messages.map((message) => message.id));
  const loadedKeys = new Set(messages.map(getPageRowKey));

  const mergedMessages = messages.map((message) => {
    const live = currentById.get(message.id) ?? currentByKey.get(getPageRowKey(message));
    return live ? preferPersistedOrLiveMessage(message, live) : message;
  });
  const liveOnly = sameConversation.filter(
    (message) => !loadedIds.has(message.id) && !loadedKeys.has(getPageRowKey(message))
  );

  // Fold after the concat, not before: the live card and the persisted rows of
  // the same retry run reach this point as separate entries (a persisted tip has
  // no msg_id, so neither merge key matches), and only a key-based fold sees
  // that they are one card.
  return foldSupersededTips(liveOnly.length ? [...mergedMessages, ...liveOnly] : mergedMessages);
}

export function prependHistoryMessages(currentList: TMessage[], messages: TMessage[]): TMessage[] {
  if (!messages.length) return currentList;

  const currentIds = new Set(currentList.map((message) => message.id));
  const currentKeys = new Set(currentList.map(getPageRowKey));
  const uniqueHistory = messages.filter(
    (message) => !currentIds.has(message.id) && !currentKeys.has(getPageRowKey(message))
  );
  // Folding the combined list (not the page alone) also covers a retry run whose
  // attempts straddle a page boundary.
  return uniqueHistory.length ? foldSupersededTips([...uniqueHistory, ...currentList]) : currentList;
}

export const usePrependHistoryPage = () => {
  const update = useUpdateMessageList();
  return useCallback(
    (messages: TMessage[]) => {
      update((list) => prependHistoryMessages(list, messages));
    },
    [update]
  );
};

export const useReplaceWithAnchorWindow = () => {
  const update = useUpdateMessageList();
  return useCallback(
    (conversationId: string, messages: TMessage[]) => {
      update((list) => mergeLoadedPageWithCurrent(conversationId, messages, list));
    },
    [update]
  );
};

const runUpdate = (update: () => void) => update();

/**
 * Load the messages in front of the first one. When the host has stored no more, they come from the running agent,
 * which can take a while. `applyPage` runs the update of the list, so that the caller can keep its scroll position.
 */
export const useLoadPreviousMessagePage = (
  conversationId?: string,
  applyPage: (update: () => void) => void = runUpdate
) => {
  const pagination = useMessagePaginationState();
  const setPagination = useUpdateMessagePaginationState();
  const prependHistoryPage = usePrependHistoryPage();
  const oldestCursorRef = useRef(pagination.oldestCursor);
  useEffect(() => {
    oldestCursorRef.current = pagination.oldestCursor;
  }, [pagination.oldestCursor]);

  const loadPrevious = useCallback(async () => {
    if (!conversationId || !pagination.oldestCursor || !pagination.hasMoreBefore || pagination.isLoadingBefore) {
      return false;
    }

    // The list can be replaced meanwhile. Then the page no longer precedes it.
    const isStale = () => oldestCursorRef.current !== pagination.oldestCursor;
    setPagination((current) => ({ ...current, isLoadingBefore: true, beforeError: undefined }));
    try {
      const page = await loadConversationMessagePage(conversationId, {
        limit: DEFAULT_MESSAGE_PAGE_LIMIT,
        before: pagination.oldestCursor,
        contentMode: 'compact',
        loadOlder: true,
      });
      if (isStale()) return false;
      const messages = page.items.map(normalizeDbMessage);
      applyPage(() => {
        prependHistoryPage(messages);
        setPagination((current) => ({
          ...current,
          oldestCursor: page.oldest_cursor ?? current.oldestCursor,
          newestCursor: current.newestCursor ?? page.newest_cursor ?? undefined,
          hasMoreBefore: page.has_more_before,
          hasMoreAfter: current.hasMoreAfter || page.has_more_after,
          isLoadingBefore: false,
        }));
      });
      return true;
    } catch (error) {
      console.error('[useLoadPreviousMessagePage] Failed to load previous messages');
      if (isStale()) return false;
      const beforeError = isAgentNotRunning(error) ? 'agentNotRunning' : 'failed';
      setPagination((current) => ({ ...current, isLoadingBefore: false, beforeError }));
      return false;
    }
  }, [
    applyPage,
    conversationId,
    pagination.hasMoreBefore,
    pagination.isLoadingBefore,
    pagination.oldestCursor,
    prependHistoryPage,
    setPagination,
  ]);

  // The user has asked for these messages, so they follow when the agent starts.
  useEffect(() => {
    if (!conversationId || pagination.beforeError !== 'agentNotRunning') return;
    return onConversationRuntimeReady(conversationId, () => void loadPrevious());
  }, [conversationId, loadPrevious, pagination.beforeError]);

  return loadPrevious;
};

export const useLoadAnchorMessageWindow = (conversationId?: string) => {
  const setPagination = useUpdateMessagePaginationState();
  const replaceWithAnchorWindow = useReplaceWithAnchorWindow();
  const list = useMessageList();
  const listRef = useRef(list);
  useEffect(() => {
    listRef.current = list;
  }, [list]);

  return useCallback(
    async (messageId: string) => {
      if (!conversationId || !messageId) return false;

      setPagination((current) => ({ ...current, isLoadingAnchor: true }));
      try {
        const page = await loadConversationAnchorWindow(conversationId, messageId, {
          limit: DEFAULT_MESSAGE_PAGE_LIMIT,
          contentMode: 'compact',
        });
        const messages = page.items.map(normalizeDbMessage);
        const last = messages.at(-1);
        // The window reaches into the list, so there is no gap behind it.
        const joinsList = last && findInList([last], listRef.current)[0] >= 0;
        replaceWithAnchorWindow(conversationId, messages);
        setPagination({
          oldestCursor: page.oldest_cursor ?? undefined,
          newestCursor: page.newest_cursor ?? undefined,
          hasMoreBefore: page.has_more_before,
          hasMoreAfter: page.has_more_after,
          isLoadingBefore: false,
          isLoadingAnchor: false,
          gapAfterId: page.has_more_after && !joinsList ? last?.id : undefined,
        });
        return true;
      } catch {
        console.error('[useLoadAnchorMessageWindow] Failed to load anchor messages');
        setPagination((current) => ({ ...current, isLoadingAnchor: false }));
        return false;
      }
    },
    [conversationId, replaceWithAnchorWindow, setPagination]
  );
};

/**
 * Load the newest messages of a conversation and keep them up to date.
 *
 * `agentKeepsHistory`: the agent stores the conversation itself, and other
 * clients can continue it. The host rewrites the stored messages when the agent
 * loads its session, so they are read again.
 *
 * `worksBetweenTurns`: the agent answers the results of its background agents by itself. For the host that is no turn.
 */
export const useMessageLstCache = (key: string, agentKeepsHistory = false, worksBetweenTurns = false) => {
  const update = useUpdateMessageList();
  const list = useMessageList();
  const setLoading = useUpdateMessageListLoading();
  const setPagination = useUpdateMessagePaginationState();
  // Mirrors the current list into a ref so the turnCompleted handler below
  // can inspect it synchronously without re-subscribing to the WS event on
  // every list change (useState's functional updater runs asynchronously,
  // so update((list) => ...) can't be used for a synchronous read here).
  const listRef = useRef(list);
  useEffect(() => {
    listRef.current = list;
  }, [list]);
  const pagination = useMessagePaginationState();
  const paginationRef = useRef(pagination);
  useEffect(() => {
    paginationRef.current = pagination;
  }, [pagination]);
  // Settles when the first page has arrived or failed.
  const firstPageRef = useRef<Promise<unknown> | undefined>(undefined);
  // A page that was read before the messages were rewritten must not come back.
  const refreshRef = useRef(0);
  // The list can differ from what is stored. The end of the next turn puts it right.
  const isOutdatedRef = useRef(false);
  // Words of a reply have arrived, but not its end.
  const isWritingRef = useRef(false);
  const loadMessages = useCallback(async (): Promise<TMessage[]> => {
    const refresh = refreshRef.current;
    const result = await loadLatestConversationMessages(key, {
      limit: DEFAULT_MESSAGE_PAGE_LIMIT,
      contentMode: 'compact',
    });
    if (refresh !== refreshRef.current) return [];
    const messages = result?.items?.map(normalizeDbMessage);
    if (messages && Array.isArray(messages)) {
      update((currentList) => mergeLoadedPageWithCurrent(key, messages, currentList));
      setPagination({
        oldestCursor: result.oldest_cursor ?? undefined,
        newestCursor: result.newest_cursor ?? undefined,
        hasMoreBefore: result.has_more_before,
        hasMoreAfter: result.has_more_after,
        isLoadingBefore: false,
        isLoadingAnchor: false,
      });
      return messages;
    }
    return [];
  }, [key, setPagination, update]);

  /** The newest stored messages, and as many before them as the list needs to be up to date. */
  const readStoredMessages = useCallback(async () => {
    const newest = await loadLatestConversationMessages(key, {
      limit: DEFAULT_MESSAGE_PAGE_LIMIT,
      contentMode: 'compact',
    });
    let top = newest;
    let stored = newest.items.map(normalizeDbMessage);
    // The other agents never replace what is stored. So when the list knows none of these rows, more came in a gap.
    const isAllNew = (messages: TMessage[]) =>
      !agentKeepsHistory &&
      listRef.current.length > 0 &&
      findInList(messages, listRef.current).every((position) => position < 0);
    for (let page = 1; page < MAX_REFRESH_PAGES && top.has_more_before && top.oldest_cursor; page += 1) {
      const missing = isAllNew(stored)
        ? MAX_MESSAGE_PAGE_LIMIT
        : countMissingMessages(stored, listRef.current, paginationRef.current.gapAfterId);
      if (missing <= 0) break;
      // oxlint-disable-next-line no-await-in-loop -- each page starts at the previous one
      const older = await loadConversationMessagePage(key, {
        limit: Math.min(Math.max(missing, DEFAULT_MESSAGE_PAGE_LIMIT), MAX_MESSAGE_PAGE_LIMIT),
        before: top.oldest_cursor,
        contentMode: 'compact',
      });
      // Only the agent has more, so this is not the start of the conversation.
      if (!older.items.length) break;
      top = older;
      stored = top.items.map(normalizeDbMessage).concat(stored);
    }
    return { newest, top, stored: foldSupersededTips(stored) };
  }, [agentKeepsHistory, key]);

  /**
   * Put the history in front of a running turn when the chat shows nothing else: the agent of an imported session
   * delivers it together with the first turn. The turn itself stays as it is.
   */
  const addHistory = useCallback(async (): Promise<void> => {
    if (paginationRef.current.newestCursor) return;
    const refresh = refreshRef.current;
    const page = await loadLatestConversationMessages(key, {
      limit: DEFAULT_MESSAGE_PAGE_LIMIT,
      contentMode: 'compact',
    });
    if (refresh !== refreshRef.current) return;
    const messages = page.items.map(normalizeDbMessage);
    const history = listRef.current.length ? findInList(messages, listRef.current).indexOf(0) : messages.length;
    // The list starts with a message that is not stored like this any more, so it shows older turns, too.
    if (history < 0) return;
    update((current) => prependHistoryMessages(current, messages.slice(0, history)));
    setPagination((current) => ({
      ...current,
      oldestCursor: page.oldest_cursor ?? undefined,
      newestCursor: page.newest_cursor ?? undefined,
      hasMoreBefore: page.has_more_before,
      hasMoreAfter: page.has_more_after,
    }));
  }, [key, setPagination, update]);

  /**
   * Show what is stored, as if the chat had been opened again. While a turn runs or a card waits, nothing changes: what
   * the list has from the stream is ahead of the store. The end of the turn brings the rest. The same goes for a reply
   * that background results start, which is no turn for the host.
   */
  const refreshMessages = useCallback(
    async (isAfterTurn = false, readConversation = getConversationOrNull): Promise<void> => {
      isOutdatedRef.current = true;
      await firstPageRef.current;
      refreshRef.current += 1;
      const refresh = refreshRef.current;
      // Live messages that have arrived come first.
      for (const flush of waitingBatches) flush();
      let shownAtRequest = listRef.current;
      update((list) => (shownAtRequest = list));
      // This window can have missed the start or the end of a turn, so only the host knows.
      const conversation = await readConversation(key);
      if (refresh !== refreshRef.current || conversation === undefined) return;
      if (isConversationProcessing(conversation)) return addHistory();

      const { newest, top, stored } = await readStoredMessages();
      if (refresh !== refreshRef.current) return;
      if (hasNewWords(listRef.current, shownAtRequest)) return addHistory();
      // The words of the other agents are known from the stream only, so a store that is behind never replaces them.
      const canWrite = agentKeepsHistory ? isWritingRef.current && conversation?.runtime?.has_task : true;
      if (canWrite && isStoreBehind(stored, listRef.current)) return;

      const { gapAfterId, hasMoreBefore } = paginationRef.current;
      const reachesStart = !top.has_more_before;
      const show = (messages: TMessage[]) =>
        showStoredMessages(messages, stored, { shownAtRequest, gapAfterId, hasMoreBefore, reachesStart });
      update((current) => {
        // A turn that has started meanwhile brings the change when it ends.
        if (hasNewWords(current, shownAtRequest)) return current;
        const { messages, hasNews } = show(current);
        // Without news behind the end of a turn, no words of a turn that the store already has are on their way.
        if (isAfterTurn && !hasNews) isOutdatedRef.current = false;
        const isSame =
          messages.length === current.length && messages.every((message, index) => message === current[index]);
        return isSame ? current : messages;
      });
      const { keepsTop } = show(listRef.current);
      setPagination((current) => ({
        ...current,
        newestCursor: newest.newest_cursor ?? undefined,
        ...(!keepsTop && {
          oldestCursor: top.oldest_cursor ?? undefined,
          hasMoreBefore: top.has_more_before,
          hasMoreAfter: newest.has_more_after,
          isLoadingBefore: false,
        }),
      }));
    },
    [addHistory, agentKeepsHistory, key, readStoredMessages, setPagination, update]
  );

  // Counts the moments at which the list is up to date, and a turn can be over.
  const [checks, checkSteps] = useReducer((count: number) => count + 1, 0);
  const firstMessageId = list[0]?.id;
  useEffect(() => {
    const shown = listRef.current;
    if (!key || !shown.some(isOpenStep)) return;
    // Another client can have started a turn, so only the host knows. It is asked after the steps, not before them.
    void getConversationOrNull(key)
      .then((conversation) => {
        const runtime = conversation?.runtime;
        const agent = { isAelix: agentKeepsHistory, worksBetweenTurns };
        if (runtime) update((current) => closeCutOffSteps(current, shown, runtime, agent));
      })
      // Without a connection the steps stay as they are. The reconnect checks them again.
      .catch(() => {});
  }, [agentKeepsHistory, checks, firstMessageId, key, update, worksBetweenTurns]);

  const endTurn = useCallback(() => {
    isWritingRef.current = false;
    if (!isOutdatedRef.current) return checkSteps();
    void refreshMessages(true)
      .catch(() => {
        console.error('[useMessageLstCache] Failed to refresh messages after the turn ended');
      })
      .finally(checkSteps);
  }, [refreshMessages]);

  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    const refresh = refreshRef.current;
    setLoading(true);
    setPagination({ ...EMPTY_MESSAGE_PAGINATION_STATE });
    const firstPage = loadMessages();
    firstPageRef.current = firstPage.catch(() => {});
    void firstPage
      // Without stored messages, the history can only come from the agent.
      .then((messages) => (agentKeepsHistory && !messages.length ? pendingConversationRuntime(key) : undefined))
      .catch(() => {
        console.error('[useMessageLstCache] Failed to load messages from database');
      })
      .finally(() => {
        // A newer page is on its way and ends the loading state itself.
        if (!cancelled && refresh === refreshRef.current) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [agentKeepsHistory, key, loadMessages, setLoading, setPagination]);

  useEffect(() => {
    if (!key) return;
    const refresh = (readConversation?: typeof rereadConversation) => {
      void refreshMessages(false, readConversation)
        .catch(() => refreshMessages(false, readConversation))
        .catch(() => {
          console.error('[useMessageLstCache] Failed to refresh messages');
        })
        .finally(() => {
          setLoading(false);
          checkSteps();
        });
    };
    const stopReady = agentKeepsHistory ? onConversationRuntimeReady(key, () => refresh()) : undefined;
    // What was sent without a connection never reaches the list by itself, whoever keeps the history.
    const stopReconnected = onReconnected(() => refresh(rereadConversation));
    return () => {
      stopReady?.();
      stopReconnected();
    };
  }, [agentKeepsHistory, key, refreshMessages, setLoading]);

  useEffect(() => {
    if (!key || !agentKeepsHistory) return;
    return ipcBridge.conversation.responseStream.on(({ conversation_id, type }) => {
      if (conversation_id !== key) return;
      if (type === 'content' || type === 'text' || type === 'thinking') isWritingRef.current = true;
      // The only end of a reply that is no turn for the host. All its words are stored by then.
      else if (type === 'finish' || type === 'error') endTurn();
    });
  }, [agentKeepsHistory, endTurn, key]);

  useEffect(() => {
    if (!key) {
      return;
    }

    return ipcBridge.conversation.userCreated.on((payload) => {
      if (payload.conversation_id !== key) {
        return;
      }

      // The agent may have read this message in the middle of its answer. The words before it go first.
      for (const flush of waitingBatches) flush();
      update((list) => {
        const index = getOrBuildIndex(list);
        return composeMessageWithIndex(
          {
            id: payload.msg_id,
            msg_id: payload.msg_id,
            conversation_id: payload.conversation_id,
            type: 'text',
            position: payload.position,
            status: payload.status,
            hidden: payload.hidden,
            created_at: payload.created_at,
            content: {
              content: payload.content,
            },
          },
          list,
          index
        );
      });
    });
  }, [key, update]);

  useEffect(() => {
    if (!key) {
      return;
    }

    // Flips a mid-turn-delivered user message's badge from "unread" to
    // consumed once the agent actually picks it up (claude command_lifecycle
    // Started; codex synthetic receipt). Correlates by msg_id — the same
    // server-assigned id message.userCreated used to add the row — never by
    // text/time.
    return ipcBridge.conversation.statusChanged.on((payload) => {
      if (payload.conversation_id !== key) {
        return;
      }

      update((list) =>
        list.map((message) => (message.msg_id === payload.msg_id ? { ...message, status: payload.status } : message))
      );
    });
  }, [key, update]);

  useEffect(() => {
    if (!key) {
      return;
    }

    // Reconciliation backstop at every turn boundary. The live statusChanged
    // flip above is best-effort — a live window can miss the event (codex
    // ack-timeout, a WS gap, or a row left orphaned by a server restart) and
    // then never self-heal because the conversation stays mounted and never
    // reloads. The DB row is the authoritative source of truth, so once a
    // turn for this conversation finishes we re-pull the latest page if (and
    // only if) a right-position text message is still showing 'pending' —
    // loadMessages's merge (preferPersistedOrLiveMessage) lets DB truth win
    // without disturbing anything else in the list.
    return ipcBridge.conversation.turnCompleted.on((payload) => {
      if (payload.session_id !== key) {
        return;
      }

      const hasPendingDelivery = listRef.current.some(
        (message) => message.type === 'text' && message.position === 'right' && message.status === 'pending'
      );

      if (hasPendingDelivery) {
        void loadMessages().catch(() => {
          console.error('[useMessageLstCache] Failed to reconcile pending messages after turn completion');
        });
      }

      endTurn();
    });
  }, [endTurn, key, loadMessages]);
};

export const beforeUpdateMessageList = (fn: (list: TMessage[]) => TMessage[]) => {
  beforeUpdateMessageListStack.push(fn);
  return () => {
    beforeUpdateMessageListStack.splice(beforeUpdateMessageListStack.indexOf(fn), 1);
  };
};
export {
  ChatKeyProvider,
  MessagePaginationProvider,
  MessageListLoadingProvider,
  MessageListProvider,
  useChatKey,
  useMessagePaginationState,
  useMessageList,
  useMessageListLoading,
  useUpdateMessagePaginationState,
  useUpdateMessageList,
};
