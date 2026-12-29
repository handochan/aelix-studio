import { ipcBridge } from '@/common';
import { isBackendHttpError } from '@/common/adapter/httpBridge';
import type { EnsureConversationRuntimeResponse } from '@/common/types/platform/acpTypes';

const ensureRuntimeByConversation = new Map<string, Promise<EnsureConversationRuntimeResponse>>();
const readyListeners = new Map<string, Set<() => void>>();

/**
 * Run `listener` each time this conversation's agent is known to run. It may
 * have loaded its session just before, for this window or for another client.
 * The host then rewrote the stored messages.
 */
export function onConversationRuntimeReady(conversation_id: string, listener: () => void): () => void {
  const listeners = readyListeners.get(conversation_id) ?? new Set();
  readyListeners.set(conversation_id, listeners.add(listener));
  return () => {
    listeners.delete(listener);
    if (!listeners.size && readyListeners.get(conversation_id) === listeners) readyListeners.delete(conversation_id);
  };
}

export function notifyConversationRuntimeReady(conversation_id: string): void {
  readyListeners.get(conversation_id)?.forEach((listener) => listener());
}

/** Settles when the requests that are waiting for this conversation's agent have ended. */
export async function pendingConversationRuntime(conversation_id: string): Promise<void> {
  const pending = [...ensureRuntimeByConversation].filter(([key]) => JSON.parse(key)[0] === conversation_id);
  await Promise.allSettled(pending.map(([, runtime]) => runtime));
}

async function ensureRuntime(
  conversation_id: string,
  { viewId, signal, quiet }: { viewId?: string; signal?: AbortSignal; quiet: boolean }
): Promise<EnsureConversationRuntimeResponse> {
  const deadline = Date.now() + 25_000;
  const params = viewId ? { conversation_id, view_id: viewId, ...(signal && { signal }) } : { conversation_id };
  for (;;) {
    signal?.throwIfAborted();
    try {
      const runtime = await ipcBridge.conversation.ensureRuntime.invoke(params);
      if (!quiet || runtime.recovered) notifyConversationRuntimeReady(conversation_id);
      signal?.throwIfAborted();
      return runtime;
    } catch (error) {
      if (!isBackendHttpError(error) || error.code !== 'runtime_restarting' || Date.now() >= deadline) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    }
  }
}

/** With `quiet`, the ready listeners hear of it only if the agent had to start. An agent that ran has loaded nothing. */
export function ensureConversationRuntime(
  conversation_id: string,
  {
    fresh = false,
    quiet = false,
    viewId,
    signal,
  }: { fresh?: boolean; quiet?: boolean; viewId?: string; signal?: AbortSignal } = {}
): Promise<EnsureConversationRuntimeResponse> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const key = JSON.stringify([conversation_id, viewId, quiet]);
  const existing = ensureRuntimeByConversation.get(key);
  if (existing && !fresh) return existing;

  const promise = ensureRuntime(conversation_id, { viewId, signal, quiet }).finally(() => {
    if (ensureRuntimeByConversation.get(key) === promise) {
      ensureRuntimeByConversation.delete(key);
    }
  });
  ensureRuntimeByConversation.set(key, promise);
  return promise;
}

export function resetEnsureConversationRuntimeStateForTests(): void {
  ensureRuntimeByConversation.clear();
  readyListeners.clear();
}
