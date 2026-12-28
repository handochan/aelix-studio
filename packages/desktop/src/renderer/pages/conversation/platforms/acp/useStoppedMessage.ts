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

type TrackedMessage = SentMessage & { turnId: string; stopped: boolean };

const SECOND_CLICK_MS = 1_000;

/** The newest message that this window sent in each conversation. It outlives the composer, as its turn does. */
const sentMessages = new Map<string, TrackedMessage>();
/** The newest turn of each conversation whose message has an answer. */
const answeredTurns = new Map<string, string>();
let watching = false;

/**
 * Whether a tool frame shows that the message of the running turn has an answer.
 *
 * Only the start of a call does. An agent to which an earlier turn delegated goes on reporting: on the card of that turn,
 * and with cards and calls of its own. The Host sends all of it with the ID of the running turn.
 */
function showsAnswer(data: unknown): boolean {
  const { update, _meta } = data as { update?: { session_update?: string }; _meta?: Record<string, unknown> | null };
  const meta = _meta ?? {};
  const compaction = readAcpCompaction(meta);
  // The model has refused a request that was too long. The message waits for the shorter one.
  if (compaction) return compaction.reason !== 'overflow' || compaction.state === 'completed';
  return update?.session_update === 'tool_call' && !('parentToolCallId' in meta) && !('aelix/child' in meta);
}

function watchToolCalls(): void {
  if (watching) return;
  watching = true;
  ipcBridge.acpConversation.responseStream.on(({ type, conversation_id, turn_id, data }) => {
    if (type === 'acp_tool_call' && turn_id && showsAnswer(data)) answeredTurns.set(conversation_id, turn_id);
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
    if (answeredTurns.get(conversationId) !== message.turnId && giveBackRef.current(message)) setHoldsSend(true);
  }, [conversationId, giveBackRef]);

  // Before the first message is sent, because its tool call can overtake the reply that names its turn.
  useEffect(() => {
    if (enabled) watchToolCalls();
  }, [enabled]);

  useEffect(settle, [settle, activeTurnId]);

  useEffect(() => {
    if (!holdsSend) return;
    const timer = setTimeout(() => setHoldsSend(false), SECOND_CLICK_MS);
    return () => clearTimeout(timer);
  }, [holdsSend]);

  const rememberSent = useCallback(
    (turnId: string, message: SentMessage) => {
      if (enabled) sentMessages.set(conversationId, { ...message, turnId, stopped: false });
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
