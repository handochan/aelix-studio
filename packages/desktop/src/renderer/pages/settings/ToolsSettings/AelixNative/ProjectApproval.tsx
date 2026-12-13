/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { isStudioManualCallId, type IConfirmation, type IMessagePermission } from '@/common/chat/chatLib';
import MessagePermission from '@/renderer/pages/conversation/Messages/components/MessagePermission';
import {
  buildPendingConfirmationMessage,
  watchPendingConfirmations,
} from '@/renderer/pages/conversation/Messages/usePendingConfirmationsRecovery';
import React, { useEffect, useState } from 'react';

/** Show the same Host-bound permission card when the project write starts from Settings. */
export default function ProjectApproval({ conversationId, active }: { conversationId: string; active: boolean }) {
  const [card, setCard] = useState<IMessagePermission>();
  useEffect(() => {
    if (!active) {
      setCard(undefined);
      return;
    }
    const buildCard = (confirmation: IConfirmation<unknown>) => {
      const message = buildPendingConfirmationMessage(conversationId, confirmation);
      return message.type === 'permission' ? message : undefined;
    };
    return watchPendingConfirmations(conversationId, {
      list: (rows, arrived) => {
        const current = rows.find(({ id, call_id }) => id === call_id && isStudioManualCallId(id));
        setCard((previous) =>
          previous && arrived.has(previous.content.call_id) ? previous : current ? buildCard(current) : undefined
        );
      },
      remove: (id) => setCard((current) => (current?.content.call_id === id ? undefined : current)),
      arrive: (confirmation) => setCard(buildCard(confirmation)),
    });
  }, [conversationId, active]);

  return active && card?.conversation_id === conversationId ? <MessagePermission message={card} /> : null;
}
