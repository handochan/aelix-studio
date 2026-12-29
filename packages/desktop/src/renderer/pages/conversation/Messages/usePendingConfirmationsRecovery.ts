/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import { wsEmitter } from '@/common/adapter/httpBridge';
import {
  isStudioManualCallId,
  type IConfirmation,
  type IMessageAsk,
  type IMessagePermission,
  type TMessage,
} from '@/common/chat/chatLib';
import { uuid } from '@/common/utils';
import {
  extractConfirmationId,
  isWaitingConfirmationStreamMessage,
} from '@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync';
import { onReconnected } from '@/renderer/pages/conversation/runtime/afterReconnect';
import { isRecord } from '@/renderer/services/runtime/RunningInput/transport';
import { useEffect, useState } from 'react';
import { isQuestionRow } from './acp/SubagentProgress/ChildControls/QuestionRows';
import { useUpdateMessageList } from './hooks';

export const pendingConfirmationMsgId = (confirmationId: string) => `confirmation:${confirmationId}`;

export function buildPendingConfirmationMessage(
  conversation_id: string,
  confirmation: IConfirmation<unknown>
): IMessagePermission | IMessageAsk {
  // A pending AskUserQuestion carries its questions[] payload — rebuild the
  // REAL question card (title/multi-question/multiSelect/Other), answered via
  // the ask confirm contract keyed on call_id = request_id. Without this the
  // recovery degraded to a title-less permission card that could only show
  // flattened labels (user report, 2026-08-05).
  if (Array.isArray(confirmation.questions) && confirmation.questions.length > 0) {
    return {
      id: pendingConfirmationMsgId(confirmation.id),
      msg_id: pendingConfirmationMsgId(confirmation.id),
      type: 'ask',
      position: 'left',
      conversation_id,
      created_at: Date.now(),
      content: {
        session_id: conversation_id,
        request_id: confirmation.call_id,
        questions: confirmation.questions,
      },
    };
  }
  return {
    id: pendingConfirmationMsgId(confirmation.id),
    msg_id: pendingConfirmationMsgId(confirmation.id),
    type: 'permission',
    position: 'left',
    conversation_id,
    created_at: Date.now(),
    content: confirmation,
  };
}

/** The request that a card is about, or undefined for a message that is no card. */
const callIdOf = (message: TMessage): string | undefined => {
  if (message.type === 'permission') return message.content?.call_id;
  if (message.type === 'ask') return message.content?.request_id;
  // The scoped questions of Aelix have rows of their own, which stay when they are answered.
  if (message.type !== 'acp_permission' || isQuestionRow(message)) return undefined;
  // The live card of Claude, Codex and other ACP agents. After a reload the Host's list gives it as a `permission`.
  return message.content?.tool_call?.tool_call_id;
};

export function hasPermissionMessageForCallId(list: TMessage[], callId: string): boolean {
  return list.some((message) => callIdOf(message) === callId);
}

export function removePermissionMessage(list: TMessage[], target: { id?: string; call_id?: string }): TMessage[] {
  return list.filter((message) => {
    if (message.type === 'ask') {
      // A recovered ask is keyed by request_id (== call_id == confirmation id).
      if (target.id && message.content.request_id === target.id) return false;
      if (target.call_id && message.content.request_id === target.call_id) return false;
      return true;
    }
    if (message.type !== 'permission') return true;
    if (target.id && message.content.id === target.id) return false;
    if (target.call_id && message.content.call_id === target.call_id) return false;
    return true;
  });
}

type ConfirmationEvents = {
  list: (confirmations: IConfirmation<unknown>[], arrived: ReadonlySet<string>) => void;
  remove: (id: string) => void;
  arrive: (confirmation: IConfirmation<unknown>) => void;
};

/** The ids of the request that a frame brings, whichever of them the Host lists it under. */
const requestIds = ({ type, data }: { type: string; data: unknown }): string[] => {
  if (!isWaitingConfirmationStreamMessage(type) || !isRecord(data)) return [];
  return [extractConfirmationId({ type, data }), data.call_id, data.id].filter((id) => typeof id === 'string');
};

const LIST_RETRY_MS = 2_000;
const LIST_RETRY_MAX_MS = 30_000;

/** Reconcile pending cards with the Host after mount and WebSocket reconnect. */
export function watchPendingConfirmations(conversationId: string, events: ConfirmationEvents): () => void {
  let disposed = false;
  let pending: Map<string, 'arrived' | 'removed'> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = LIST_RETRY_MS;

  const stream = ipcBridge.conversation.responseStream.on((event) => {
    if (event.conversation_id === conversationId) for (const id of requestIds(event)) pending?.set(id, 'arrived');
    if (
      event.conversation_id !== conversationId ||
      event.type !== 'permission' ||
      !isStudioManualCallId(event.msg_id) ||
      !isRecord(event.data) ||
      event.data.id !== event.msg_id ||
      event.data.call_id !== event.msg_id
    )
      return;
    pending?.set(event.msg_id, 'arrived');
    events.arrive(event.data as unknown as IConfirmation<unknown>);
  });
  const remove = ipcBridge.conversation.confirmation.remove.on((event) => {
    if (event.conversation_id !== conversationId) return;
    pending?.set(event.id, 'removed');
    events.remove(event.id);
  });

  const refresh = () => {
    clearTimeout(retry);
    const changes = new Map<string, 'arrived' | 'removed'>();
    pending = changes;
    void ipcBridge.conversation.confirmation.list
      .invoke({ conversation_id: conversationId })
      .then((rows) => {
        if (disposed || pending !== changes) return;
        retryDelay = LIST_RETRY_MS;
        // A row with a binding is a scoped question; the S3 model recovers those itself.
        const stillPending = (rows ?? []).filter(
          ({ id, call_id, bindingId }) =>
            !bindingId && changes.get(id) !== 'removed' && changes.get(call_id) !== 'removed'
        );
        const arrived = new Set<string>();
        for (const [id, action] of changes) {
          if (action === 'arrived') arrived.add(id);
        }
        events.list(stillPending, arrived);
      })
      .catch(() => {
        if (disposed || pending !== changes) return;
        // Only this list tells that a card ended while the socket was down.
        retry = setTimeout(refresh, retryDelay);
        retryDelay = Math.min(retryDelay * 2, LIST_RETRY_MAX_MS);
      })
      .finally(() => {
        if (pending === changes) pending = undefined;
      });
  };
  const connected = wsEmitter('realtime.connected').on(refresh);
  const reconnect = wsEmitter('realtime.reconnected').on(refresh);
  refresh();
  return () => {
    disposed = true;
    clearTimeout(retry);
    reconnect();
    connected();
    stream();
    remove();
  };
}

/**
 * Keep the pending cards in the message list. Returns whether a manual approval card is waiting, or
 * undefined until the Host's list or a live card has said so.
 *
 * With `canReuseCallIds` the agent passes on the call ids of any provider, so after a gap in the connection an id can
 * stand for another request. Then no card from before takes an answer, and the list brings each one anew.
 */
export function usePendingConfirmationsRecovery(conversation_id: string, canReuseCallIds = false): boolean | undefined {
  const updateMessageList = useUpdateMessageList();
  const [manualCards, setManualCards] = useState<readonly string[]>();

  useEffect(() => {
    setManualCards(undefined);
    if (!conversation_id) return;
    return watchPendingConfirmations(conversation_id, {
      list: (confirmations, arrived) => {
        const pending = new Set([...arrived, ...confirmations.map(({ call_id }) => call_id)]);
        setManualCards([...pending].filter(isStudioManualCallId));
        updateMessageList((messages) => {
          // Cards are not stored. One that the Host does not list has ended, and this window has missed it.
          const next = messages.filter((message) => {
            const callId = callIdOf(message);
            return callId === undefined || (pending.has(callId) && !message.isOutdated);
          });
          for (const confirmation of confirmations) {
            if (!hasPermissionMessageForCallId(next, confirmation.call_id)) {
              // With an id of its own, nothing that a card before knew gets into this one.
              next.push({ ...buildPendingConfirmationMessage(conversation_id, confirmation), id: uuid() });
            }
          }
          return next;
        });
      },
      remove: (id) => {
        setManualCards((cards) => cards?.filter((card) => card !== id));
        updateMessageList((list) =>
          removePermissionMessage(list, { id, call_id: id }).map((message) =>
            // A live card stays, with the answer that was given here.
            message.type === 'acp_permission' && callIdOf(message) === id ? { ...message, isClosed: true } : message
          )
        );
      },
      arrive: (confirmation) => {
        setManualCards((cards = []) => [...cards, confirmation.call_id]);
        updateMessageList((list) =>
          hasPermissionMessageForCallId(list, confirmation.call_id)
            ? list
            : [...list, buildPendingConfirmationMessage(conversation_id, confirmation)]
        );
      },
    });
  }, [conversation_id, updateMessageList]);

  useEffect(() => {
    if (!canReuseCallIds) return;
    return onReconnected(() =>
      updateMessageList((messages) =>
        messages.map((message) => {
          const callId = callIdOf(message);
          if (callId === undefined || message.type === 'ask' || isStudioManualCallId(callId)) return message;
          // All live requests of a turn have one `msg_id`. Without it, a new one is not merged into this card.
          const msg_id = message.type === 'acp_permission' ? undefined : message.msg_id;
          // The list draws a card again only when its id or its content is another one.
          return { ...message, id: uuid(), msg_id, isOutdated: true };
        })
      )
    );
  }, [canReuseCallIds, updateMessageList]);

  return manualCards && manualCards.length > 0;
}
