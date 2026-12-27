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
import {
  getConversationRuntimeViewSnapshot,
  refusesPrompts,
  requiresAgentRestart,
} from '../conversationRuntimeViewStore';
import type { UseConversationRuntimeViewReturn } from '../useConversationRuntimeView';

type RuntimeView = Pick<
  UseConversationRuntimeViewReturn,
  'state' | 'activeTurnId' | 'refreshRuntime' | 'markStopAcknowledged' | 'resetLocalGate'
>;

const REREAD_MS = 2_000;
const REREAD_MAX_MS = 30_000;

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
  const hostView = getConversationRuntimeViewSnapshot(conversation_id);
  const withoutTurn = enabled && !activeTurnId;
  const cardWaits = withoutTurn && cardPending === true;
  const pending = cardWaits || (withoutTurn && stopping);
  const hostWaits = withoutTurn && state === 'waiting_confirmation';
  const sendRefused = enabled && refusesPrompts(hostView);

  // A summary read while a card waited still says so after the card ends.
  const cardGone = hostWaits && cardPending === false && !stopping;
  useEffect(() => {
    if (cardGone) void refreshRuntime();
  }, [cardGone, refreshRuntime]);

  // The Host pushes a summary only when a turn completes. Whatever else keeps the composer from sending is read
  // again until it is over: a card that is gone (one read can fail, or be older than its end), a restart that
  // another window started, or a refused prompt.
  const unpushed = cardGone || sendRefused || (enabled && state === 'restarting');
  useEffect(() => {
    if (!unpushed) return;
    let timer: ReturnType<typeof setTimeout>;
    const rereadIn = (delay: number) => {
      timer = setTimeout(() => {
        void refreshRuntime();
        rereadIn(Math.min(delay * 2, REREAD_MAX_MS));
      }, delay);
    };
    rereadIn(REREAD_MS);
    return () => clearTimeout(timer);
  }, [unpushed, refreshRuntime]);

  /** Withdraw the card and cancel the write behind it. The Host answers once ACP has settled both. */
  const stop = useCallback(async (): Promise<'done' | 'failed'> => {
    setStopping(true);
    try {
      const { runtime } = await ipcBridge.conversation.stop.invoke({ conversation_id, turn_id: '' });
      // While another window restarts the agent, the Host answers at once with a state it never says is over.
      if (runtime.state !== 'restarting') markStopAcknowledged('', runtime);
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
    /** A card waits for the user's answer. */
    cardWaits,
    /** Keep the composer busy: a card, or its Stop, is waiting. */
    pending,
    /** The Host has something to stop, even if its card is not shown yet. */
    canStop: pending || hostWaits,
    stop,
    /** The Host is idle but takes no prompt, so there is nothing to stop either. */
    sendRefused,
    /** It refuses because of a Stop it could not confirm, which a restart solves. */
    restartRequired: sendRefused && requiresAgentRestart(hostView),
  };
}
