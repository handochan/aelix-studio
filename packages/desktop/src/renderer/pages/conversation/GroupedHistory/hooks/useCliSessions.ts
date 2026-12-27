/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import type { TChatConversation } from '@/common/config/storage';
import type { NativeSession } from '@/common/types/platform/acpTypes';
import { emitter } from '@/renderer/utils/emitter';
import { useCallback, useState } from 'react';
import useSWR from 'swr';

const NO_SESSIONS: NativeSession[] = [];

/**
 * Sessions of the Aelix CLI that no conversation shows yet.
 *
 * The CLI sends no events. The list is read again when the user comes back to
 * the window, for example from the terminal.
 */
export function useCliSessions() {
  const { data, isValidating, mutate } = useSWR(
    'native-sessions',
    () => ipcBridge.conversation.listNativeSessions.invoke(),
    { revalidateOnFocus: true, focusThrottleInterval: 60_000, revalidateOnReconnect: false, shouldRetryOnError: false }
  );
  const [openingId, setOpeningId] = useState<string>();

  const open = useCallback(
    async (session_id: string): Promise<TChatConversation> => {
      setOpeningId(session_id);
      try {
        const conversation = await ipcBridge.conversation.openNativeSession.invoke({ session_id });
        emitter.emit('chat.history.refresh');
        void mutate(
          (list) => list && { ...list, sessions: list.sessions.filter((session) => session.session_id !== session_id) },
          { revalidate: false }
        );
        return conversation;
      } finally {
        setOpeningId(undefined);
      }
    },
    [mutate]
  );

  return {
    sessions: data?.supported ? data.sessions : NO_SESSIONS,
    isPartial: data?.partial === true,
    isRefreshing: isValidating,
    refresh: mutate,
    openingId,
    open,
  };
}
