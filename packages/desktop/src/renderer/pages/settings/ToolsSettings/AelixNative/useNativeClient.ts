/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { createNativeResources, type NativeResources } from '@/renderer/services/runtime/NativeResources';
import { isRecord } from '@/renderer/services/runtime/RunningInput/transport';
import { ipcBridge } from '@/common';
import { BUILTIN_AELIX_AGENT_ID } from '@/common/types/agent/assistantTypes';
import { onUserChange } from '@/renderer/hooks/context/AuthContext';

import { resetRecoveryForRuntimeChange } from './recoveryStore';

type RuntimeCheck = 'current' | 'changed' | 'unavailable';
let runtimeId: string | null | undefined;
let pending: Promise<RuntimeCheck> | undefined;
let ownerGeneration = 0;
const clients = new Map<NativeResources, () => void>();
onUserChange(() => {
  runtimeId = undefined;
  pending = undefined;
  ownerGeneration++;
});

/** Check the current context before a settings write, including a project restore. */
export function syncRecoveryRuntime(client: NativeResources): Promise<RuntimeCheck> {
  if (pending) return pending;
  const owner = ownerGeneration;
  const check = client.global
    .runtimeIdentity()
    .then((result): RuntimeCheck => {
      if (owner !== ownerGeneration || result.status !== 'success') return 'unavailable';
      const changed = runtimeId !== undefined && runtimeId !== result.data;
      runtimeId = result.data;
      if (changed) {
        resetRecoveryForRuntimeChange();
        const mounted = [...clients.values()];
        for (const refresh of mounted) refresh();
        return 'changed';
      }
      return result.data === null ? 'unavailable' : 'current';
    })
    .finally(() => {
      if (pending === check) pending = undefined;
    });
  pending = check;
  return check;
}

export function isCurrentSettingsClient(client: NativeResources): boolean {
  return clients.has(client);
}

/**
 * Own one NativeResources client for a mounted settings screen. The client is disposed on
 * unmount, so returning to the screen lists again and observes CLI changes. A sign-out or another
 * user's sign-in replaces the client, so nothing read or staged for the previous user survives.
 */
export function useNativeClient({ observeRuntime = true }: { observeRuntime?: boolean } = {}):
  | NativeResources
  | undefined {
  const [client, setClient] = useState<NativeResources>();
  useEffect(() => {
    let current = createNativeResources();
    setClient(current);
    const refresh = () => {
      clients.delete(current);
      current.global.invalidate();
      current.dispose();
      current = createNativeResources();
      clients.set(current, refresh);
      setClient(current);
    };
    const check = (): void => {
      void syncRecoveryRuntime(current);
    };
    clients.set(current, refresh);
    if (observeRuntime) {
      check();
      window.addEventListener('focus', check);
    }
    const unsubscribe = onUserChange(() => {
      refresh();
      if (observeRuntime) check();
    });
    return () => {
      window.removeEventListener('focus', check);
      clients.delete(current);
      unsubscribe();
      current.dispose();
    };
  }, [observeRuntime]);
  return client;
}

export type ConversationWorkspace =
  | { status: 'loading' }
  | { status: 'ready'; name: string | null; workspace: string | null; builtinAelix: boolean }
  | { status: 'failed' };

/**
 * Read the display name and workspace folder of the conversation that opened settings. `client`
 * is the current user's NativeResources client: a user change replaces it, which drops the
 * previous user's path and reads again as the new user.
 */
export function useConversationWorkspace(
  conversationId: string | null | undefined,
  client: NativeResources | undefined
): ConversationWorkspace | undefined {
  const [state, setState] = useState<{
    conversationId: string;
    client: NativeResources;
    result: ConversationWorkspace;
  }>();
  useEffect(() => {
    if (!conversationId || !client) {
      setState(undefined);
      return;
    }
    const request = new AbortController();
    const update = (result: ConversationWorkspace) => setState({ conversationId, client, result });
    update({ status: 'loading' });
    ipcBridge.conversation.get
      .invoke({ id: conversationId, privateRead: true, signal: request.signal })
      .then((detail: unknown) => {
        if (request.signal.aborted) return;
        const extra = isRecord(detail) && isRecord(detail.extra) ? detail.extra : undefined;
        update({
          status: 'ready',
          builtinAelix:
            isRecord(detail) &&
            detail.type === 'acp' &&
            extra?.backend === 'aelix' &&
            (extra.custom_agent_id === undefined ||
              extra.custom_agent_id === null ||
              extra.custom_agent_id === BUILTIN_AELIX_AGENT_ID),
          name: isRecord(detail) && typeof detail.name === 'string' ? detail.name : null,
          workspace: extra && typeof extra.workspace === 'string' && extra.workspace ? extra.workspace : null,
        });
      })
      .catch(() => {
        if (!request.signal.aborted) update({ status: 'failed' });
      });
    return () => request.abort();
  }, [client, conversationId]);
  return state?.conversationId === conversationId && state?.client === client ? state?.result : undefined;
}
