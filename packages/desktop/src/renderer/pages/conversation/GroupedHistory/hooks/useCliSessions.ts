/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import { isBackendHttpError } from '@/common/adapter/httpBridge';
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
 * the window, for example from the terminal. Each read starts an agent process,
 * so nothing is read while the list is not visible.
 */
export function useCliSessions(isVisible: boolean) {
  const { data, error, isValidating, mutate } = useSWR(
    isVisible ? 'native-sessions' : null,
    () => ipcBridge.conversation.listNativeSessions.invoke(),
    { revalidateOnFocus: true, focusThrottleInterval: 60_000, revalidateOnReconnect: false, shouldRetryOnError: false }
  );
  const [openingId, setOpeningId] = useState<string>();

  const open = useCallback(
    async ({ session_id }: NativeSession, untitled: string): Promise<TChatConversation> => {
      setOpeningId(session_id);
      try {
        const conversation = await ipcBridge.conversation.openNativeSession.invoke({ session_id });
        if (!conversation.name) {
          const updates = { name: untitled, name_source: 'auto' as const };
          try {
            await ipcBridge.conversation.update.invoke({ id: conversation.id, updates });
          } catch {
            // The conversation exists by now, so it opens without a name, too.
            console.error('[useCliSessions] Failed to name the conversation of an untitled session');
          }
        }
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
    // A host without this feature answers 404.
    hasFailed: Boolean(error) && !(isBackendHttpError(error) && error.status === 404),
    isRefreshing: isValidating,
    refresh: mutate,
    openingId,
    open,
  };
}
