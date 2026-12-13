/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import { isStudioManualCallId, type IMessagePermission } from '@/common/chat/chatLib';
import MessagePermission from '@/renderer/pages/conversation/Messages/components/MessagePermission';
import { buildPendingConfirmationMessage } from '@/renderer/pages/conversation/Messages/usePendingConfirmationsRecovery';
import { isRecord } from '@/renderer/services/runtime/RunningInput/transport';
import React, { useEffect, useState } from 'react';

/** Show the same Host-bound permission card when the project write starts from Settings. */
export default function ProjectApproval({ conversationId, active }: { conversationId: string; active: boolean }) {
  const [card, setCard] = useState<IMessagePermission>();
  useEffect(() => {
    if (!active) {
      setCard(undefined);
      return;
    }
    let live = true;
    const seen = new Set<string>();
    const stream = ipcBridge.conversation.responseStream.on((event) => {
      if (
        event.conversation_id !== conversationId ||
        event.type !== 'permission' ||
        !isRecord(event.data) ||
        !isStudioManualCallId(event.msg_id) ||
        event.data.id !== event.msg_id ||
        event.data.call_id !== event.msg_id
      )
        return;
      seen.add(event.msg_id);
      const message = buildPendingConfirmationMessage(
        conversationId,
        event.data as unknown as IMessagePermission['content']
      );
      if (message.type === 'permission') setCard(message);
    });
    const remove = ipcBridge.conversation.confirmation.remove.on((event) => {
      if (event.conversation_id !== conversationId) return;
      seen.add(event.id);
      setCard((current) => (current?.content.call_id === event.id ? undefined : current));
    });
    void ipcBridge.conversation.confirmation.list
      .invoke({ conversation_id: conversationId })
      .then((pending) => {
        if (!live) return;
        const confirmation = pending.find(
          ({ id, call_id }) => id === call_id && isStudioManualCallId(id) && !seen.has(id)
        );
        if (!confirmation) return;
        const message = buildPendingConfirmationMessage(conversationId, confirmation);
        if (message.type === 'permission') setCard((current) => current ?? message);
      })
      .catch(() => {});
    return () => {
      live = false;
      stream();
      remove();
    };
  }, [conversationId, active]);

  return active && card?.conversation_id === conversationId ? <MessagePermission message={card} /> : null;
}
