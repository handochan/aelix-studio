/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import { isBackendHttpError } from '@/common/adapter/httpBridge';
import { Message } from '@arco-design/web-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { requiresAgentRestart } from '../conversationRuntimeViewStore';
import type { UseConversationRuntimeViewReturn } from '../useConversationRuntimeView';

type RuntimeView = Pick<
  UseConversationRuntimeViewReturn,
  'state' | 'activeTurnId' | 'refreshRuntime' | 'markStopAcknowledged' | 'resetLocalGate'
>;

/**
 * Stop for a manual approval (#7) that no turn owns; a turn keeps its own Stop. The Host counts a waiting
 * card as busy but pushes no summary for it, so the card itself, and then its Stop, keep the composer busy.
 */
export function useManualApprovalStop({
  conversation_id,
  enabled,
  cardPending,
  runtimeView,
}: {
  conversation_id: string;
  /** False in team chats, which have their own runtime. */
  enabled: boolean;
  /** A manual approval card is waiting. Undefined while that is not known yet. */
  cardPending: boolean | undefined;
  runtimeView: RuntimeView;
}) {
  const { t } = useTranslation();
  const [stopping, setStopping] = useState(false);
  const { state, activeTurnId, refreshRuntime, markStopAcknowledged, resetLocalGate } = runtimeView;
  const withoutTurn = enabled && !activeTurnId;
  const pending = withoutTurn && (cardPending === true || stopping);
  const hostWaits = withoutTurn && state === 'waiting_confirmation';

  // A summary read while a card waited still says so after the card ends, and nothing else updates it.
  const outdated = hostWaits && cardPending === false && !stopping;
  useEffect(() => {
    if (outdated) void refreshRuntime();
  }, [outdated, refreshRuntime]);

  /** Withdraw the card and cancel the write behind it. The Host answers once ACP has settled both. */
  const stop = useCallback(async (): Promise<'done' | 'failed'> => {
    setStopping(true);
    try {
      const { runtime } = await ipcBridge.conversation.stop.invoke({ conversation_id, turn_id: '' });
      markStopAcknowledged('', runtime);
      return 'done';
    } catch (error) {
      console.warn('[ManualApproval] stop request failed');
      resetLocalGate('stop_failed');
      if (isBackendHttpError(error) && error.status === 409) {
        // The cancellation is unconfirmed. The Host now refuses prompts and writes until the agent restarts,
        // and pushes no update for it. The composer shows that state; say so here if it could not be read.
        const view = await refreshRuntime();
        if (view && !requiresAgentRestart(view)) {
          Message.error(t('conversation.agentError.codes.AIONUI_STATE_INCONSISTENT.body'));
        }
      }
      return 'failed';
    } finally {
      setStopping(false);
    }
  }, [conversation_id, markStopAcknowledged, refreshRuntime, resetLocalGate, t]);

  return {
    /** Keep the composer busy: a card, or its Stop, is waiting. */
    pending,
    /** The Host has something to stop, even if its card is not shown yet. */
    canStop: pending || hostWaits,
    stop,
  };
}
