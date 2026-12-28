/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import type { SessionRef } from '@/common/adapter/ipcBridge';
import type { ChatFileRef } from '@/common/types/chatFile';
import { useLatestRef } from '@/renderer/hooks/ui/useLatestRef';
import { readAcpCompaction } from '@/renderer/pages/conversation/Messages/acp/compaction';
import { getConversationRuntimeViewSnapshot } from '@/renderer/pages/conversation/runtime/conversationRuntimeViewStore';
import { useCallback, useEffect, useState } from 'react';

export type SentMessage = { input: string; files: ChatFileRef[]; sessions?: SessionRef[] };

type TrackedMessage = SentMessage & { turnId: string; answered: boolean; stopped: boolean };

const SECOND_CLICK_MS = 1_000;

/** The newest message that this window sent in each conversation. It outlives the composer, as its turn does. */
const sentMessages = new Map<string, TrackedMessage>();
let watching = false;

function watchToolCalls(): void {
  if (watching) return;
  watching = true;
  ipcBridge.acpConversation.responseStream.on(({ type, conversation_id, turn_id, data }) => {
    const message = sentMessages.get(conversation_id);
    if (type !== 'acp_tool_call' || !message || message.turnId !== turn_id) return;
    const compaction = readAcpCompaction((data as { _meta?: unknown } | null)?._meta);
    // The model has refused a request that was too long. The message waits for the shorter one.
    if (compaction?.reason === 'overflow' && compaction.state !== 'completed') return;
    message.answered = true;
  });
}

/**
 * Gives the message that started a turn back to the composer when the user stops the turn before it has an answer.
 *
 * Aelix then takes the message out of its session, so the agent no longer knows it (aelix-ai ADR-0286, #654). An answer
 * is a complete reply of the model or a tool result. Aelix reports what it has taken out, but for text this report does
 * not get past ACP. The sign of an answer that does reach this window is a tool call: the reply that asks for the tool
 * is complete. Without a tool call, a message can come back although its reply was complete when Stop came. That happens
 * when the turn was just about to end, or when the agent went on with a Steer or Follow-up.
 */
export function useStoppedMessage({
  conversationId,
  enabled,
  activeTurnId,
  giveBack,
}: {
  conversationId: string;
  enabled: boolean;
  activeTurnId: string | null;
  /** Returns whether the composer has taken it. */
  giveBack: (message: SentMessage) => boolean;
}) {
  const giveBackRef = useLatestRef(giveBack);
  const [holdsSend, setHoldsSend] = useState(false);

  const settle = useCallback(() => {
    const message = sentMessages.get(conversationId);
    // A tool can still be called between the click and the end of the turn.
    if (!message?.stopped || getConversationRuntimeViewSnapshot(conversationId).activeTurnId === message.turnId) return;
    sentMessages.delete(conversationId);
    if (!message.answered && giveBackRef.current(message)) setHoldsSend(true);
  }, [conversationId, giveBackRef]);

  useEffect(settle, [settle, activeTurnId]);

  useEffect(() => {
    if (!holdsSend) return;
    const timer = setTimeout(() => setHoldsSend(false), SECOND_CLICK_MS);
    return () => clearTimeout(timer);
  }, [holdsSend]);

  const rememberSent = useCallback(
    (turnId: string, message: SentMessage) => {
      if (!enabled) return;
      watchToolCalls();
      sentMessages.set(conversationId, { ...message, turnId, answered: false, stopped: false });
    },
    [conversationId, enabled]
  );

  /** The Host has stopped this turn while it was running. */
  const markStopped = useCallback(
    (turnId: string) => {
      const message = sentMessages.get(conversationId);
      if (message?.turnId !== turnId) return;
      message.stopped = true;
      settle();
    },
    [conversationId, settle]
  );

  return {
    rememberSent,
    markStopped,
    /** The Send button has just taken the place of Stop, so a second click on Stop would send the message again. */
    holdsSend,
  };
}
