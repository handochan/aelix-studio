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
import { isRecord } from '@/renderer/services/runtime/RunningInput/transport';
import { useEffect, useState } from 'react';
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

export function hasPermissionMessageForCallId(list: TMessage[], callId: string): boolean {
  return list.some(
    (message) =>
      (message.type === 'permission' && message.content?.call_id === callId) ||
      (message.type === 'ask' && message.content?.request_id === callId)
  );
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

const LIST_RETRY_MS = 2_000;
const LIST_RETRY_MAX_MS = 30_000;

/** Reconcile pending cards with the Host after mount and WebSocket reconnect. */
export function watchPendingConfirmations(conversationId: string, events: ConfirmationEvents): () => void {
  let disposed = false;
  let pending: Map<string, 'arrived' | 'removed'> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = LIST_RETRY_MS;

  const stream = ipcBridge.conversation.responseStream.on((event) => {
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
 */
export function usePendingConfirmationsRecovery(conversation_id: string): boolean | undefined {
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
          const next = messages.filter(
            (msg) =>
              msg.type !== 'permission' ||
              !isStudioManualCallId(msg.content.call_id) ||
              pending.has(msg.content.call_id)
          );
          for (const confirmation of confirmations) {
            if (!hasPermissionMessageForCallId(next, confirmation.call_id)) {
              next.push(buildPendingConfirmationMessage(conversation_id, confirmation));
            }
          }
          return next;
        });
      },
      remove: (id) => {
        setManualCards((cards) => cards?.filter((card) => card !== id));
        updateMessageList((list) => removePermissionMessage(list, { id, call_id: id }));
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

  return manualCards && manualCards.length > 0;
}
