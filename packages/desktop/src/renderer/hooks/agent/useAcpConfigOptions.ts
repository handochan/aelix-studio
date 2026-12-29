/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import { isBackendHttpError } from '@/common/adapter/httpBridge';
import type { IResponseMessage } from '@/common/adapter/ipcBridge';
import type {
  AcpConfigOptionDto,
  AcpConfigSelectOptionDto,
  SetConfigOptionResponse,
} from '@/common/types/platform/acpTypes';
import { ensureConversationRuntime } from '@/renderer/pages/conversation/utils/ensureConversationRuntime';
import {
  getConversationRuntimeViewSnapshot,
  subscribeConversationRuntimeView,
} from '@/renderer/pages/conversation/runtime/conversationRuntimeViewStore';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import useSWR, { mutate as swrMutate } from 'swr';

export type AcpDerivedSelectOption = {
  value: string;
  label: string;
  description?: string | null;
};

export type AcpDerivedOption = {
  id: string;
  category: string;
  currentValue: string | null;
  options: AcpDerivedSelectOption[];
};

export type AcpConfigSetStatus = { state: 'idle' } | { state: 'setting'; optionId: string; requestedValue: string };

export type AcpConfigSetErrorKind =
  | 'command_ack'
  | 'confirmation_timeout'
  | 'config_update_in_progress'
  | 'config_not_observed'
  | 'model_change_observed_with_error'
  | 'unknown';

class AcpModelChangeObservedError extends Error {}

const optionLabel = (option: AcpConfigSelectOptionDto): string => option.name || option.label || option.value;

export function getOptionCurrentValue(option: AcpConfigOptionDto | null | undefined): string | null {
  return option?.current_value ?? null;
}

export function findConfigOption(
  options: AcpConfigOptionDto[] | null | undefined,
  category: string,
  fallbackIds: string[] = []
): AcpConfigOptionDto | null {
  if (!options?.length) return null;
  return (
    options.find((option) => option.category === category) ||
    options.find((option) => fallbackIds.includes(option.id)) ||
    null
  );
}

export function deriveSelectOption(
  options: AcpConfigOptionDto[] | null | undefined,
  category: string,
  fallbackIds: string[] = []
): AcpDerivedOption | null {
  const option = findConfigOption(options, category, fallbackIds);
  if (!option || (option.option_type ?? option.type) !== 'select') return null;
  return {
    id: option.id,
    category,
    currentValue: getOptionCurrentValue(option),
    options: option.options.map((choice) => ({
      value: choice.value,
      label: optionLabel(choice),
      description: choice.description,
    })),
  };
}

export function hasObservedValue(
  response: SetConfigOptionResponse,
  optionId: string,
  requestedValue: string
): response is SetConfigOptionResponse & { config_options: AcpConfigOptionDto[] } {
  if (response.confirmation !== 'observed') return false;
  const option = response.config_options?.find((candidate) => candidate.id === optionId);
  return getOptionCurrentValue(option) === requestedValue;
}

export function classifyConfigSetError(error: unknown): AcpConfigSetErrorKind {
  if (error instanceof AcpModelChangeObservedError) return 'model_change_observed_with_error';
  const backendError = isBackendHttpError(error) ? error : undefined;
  const detail = backendError?.backendMessage ?? (error instanceof Error ? error.message : '');
  if (backendError?.code === 'command_ack' || detail.includes('command_ack')) return 'command_ack';
  if (backendError?.code === 'config_update_in_progress' || detail.includes('config_update_in_progress'))
    return 'config_update_in_progress';
  if (backendError?.code === 'config_not_observed' || detail.includes('config_not_observed'))
    return 'config_not_observed';
  if (backendError) {
    if (backendError.code === 'confirmation_timeout') return 'confirmation_timeout';
    // These codes mean the runtime cannot take this change yet: an update in
    // flight, a busy agent, or a member runtime starting or restarting.
    if (
      backendError.code === 'USER_AGENT_BUSY' ||
      backendError.code === 'TEAM_MEMBER_RUNTIME_STARTING' ||
      backendError.code === 'runtime_restarting'
    ) {
      return 'config_update_in_progress';
    }
  }
  return 'unknown';
}

type AcpConfigOptionsKey = readonly ['acp-config-options', string];

const getRuntimeConfigOptionsKey = (conversation_id: string): AcpConfigOptionsKey =>
  ['acp-config-options', conversation_id] as const;

export function revalidateAcpConfigOptions(conversation_id: string): Promise<AcpConfigOptionDto[] | null | undefined> {
  return swrMutate(getRuntimeConfigOptionsKey(conversation_id));
}

const rereadRequests = new Set<(conversation_id: string) => void>();

/** Lets the boxes of a chat read the options of its agent again. Nothing is asked for an agent that does not run. */
export function rereadAcpConfigOptions(conversation_id: string): void {
  rereadRequests.forEach((request) => request(conversation_id));
}

/** `quiet` is for a read of an agent that runs already, which is no news for the rest of the page. */
export type AcpConfigOptionLoad = (
  conversation_id: string,
  options?: { quiet?: boolean }
) => Promise<AcpConfigOptionDto[] | null | undefined>;

export type AcpConfigOptionSetter = (
  conversation_id: string,
  option_id: string,
  value: string
) => Promise<SetConfigOptionResponse>;

export type AcpConfigOptionBlocker = (conversation_id: string, option_id: string, category: string) => boolean;

/**
 * How a conversation's runtime config options are read, written, and gated.
 *
 * An object rather than a callable with properties bolted on: this carries a
 * write (`setConfigOption`) and a policy decision (`isConfigOptionBlocked`), not
 * just a load, so a bare "loader" function was the wrong shape for it. Team
 * members supply their own implementation so their config traffic goes through
 * the team API instead of the per-conversation one.
 */
export type AcpConfigOptionsPort = {
  load: AcpConfigOptionLoad;
  loadFresh?: AcpConfigOptionLoad;
  /** Overrides the per-conversation setter. Team members route through the team API. */
  setConfigOption?: AcpConfigOptionSetter;
  /** Reports an option as temporarily not settable (e.g. runtime still starting). */
  isConfigOptionBlocked?: AcpConfigOptionBlocker;
};

const statusByConversation = new Map<string, AcpConfigSetStatus>();
const statusListeners = new Map<string, Set<(status: AcpConfigSetStatus) => void>>();

function getConversationSetStatus(conversation_id: string): AcpConfigSetStatus {
  return statusByConversation.get(conversation_id) ?? { state: 'idle' };
}

function setConversationSetStatus(conversation_id: string, status: AcpConfigSetStatus): void {
  statusByConversation.set(conversation_id, status);
  statusListeners.get(conversation_id)?.forEach((listener) => listener(status));
}

function subscribeConversationSetStatus(
  conversation_id: string,
  listener: (status: AcpConfigSetStatus) => void
): () => void {
  const listeners = statusListeners.get(conversation_id) ?? new Set<(status: AcpConfigSetStatus) => void>();
  listeners.add(listener);
  statusListeners.set(conversation_id, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) statusListeners.delete(conversation_id);
  };
}

/** Resolve once no selector change is in flight for the conversation. */
export function waitForConfigOptionIdle(conversation_id: string): Promise<void> {
  if (getConversationSetStatus(conversation_id).state === 'idle') return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = subscribeConversationSetStatus(conversation_id, (status) => {
      if (status.state !== 'idle') return;
      unsubscribe();
      resolve();
    });
  });
}

/**
 * Values the backend ACCEPTED but has not applied yet, keyed by option id.
 *
 * Conversation-scoped and shared exactly like `setStatus`, so every selector mounted on
 * the same conversation (send box, mobile action sheet) agrees on what is pending.
 *
 * Cleared when the confirmation lands — the pump pushes an `acp_config_option` frame once
 * the agent really applies the value, and the snapshot it carries resolves the entry.
 */
const pendingByConversation = new Map<string, Record<string, string>>();
const pendingListeners = new Map<string, Set<(pending: Record<string, string>) => void>>();

const EMPTY_PENDING: Record<string, string> = {};

function getConversationPending(conversation_id: string): Record<string, string> {
  return pendingByConversation.get(conversation_id) ?? EMPTY_PENDING;
}

function setConversationPending(conversation_id: string, pending: Record<string, string>): void {
  if (Object.keys(pending).length === 0) pendingByConversation.delete(conversation_id);
  else pendingByConversation.set(conversation_id, pending);
  const next = getConversationPending(conversation_id);
  pendingListeners.get(conversation_id)?.forEach((listener) => listener(next));
}

function markPending(conversation_id: string, optionId: string, value: string): void {
  setConversationPending(conversation_id, { ...getConversationPending(conversation_id), [optionId]: value });
}

/** Drop any pending entry whose value the snapshot now reports as current. */
function resolvePendingFromSnapshot(conversation_id: string, options: AcpConfigOptionDto[]): void {
  const pending = getConversationPending(conversation_id);
  const ids = Object.keys(pending);
  if (ids.length === 0) return;
  const next = { ...pending };
  let changed = false;
  for (const id of ids) {
    const option = options.find((candidate) => candidate.id === id);
    if (option && getOptionCurrentValue(option) === pending[id]) {
      delete next[id];
      changed = true;
    }
  }
  if (changed) setConversationPending(conversation_id, next);
}

function subscribeConversationPending(
  conversation_id: string,
  listener: (pending: Record<string, string>) => void
): () => void {
  const listeners = pendingListeners.get(conversation_id) ?? new Set<(pending: Record<string, string>) => void>();
  listeners.add(listener);
  pendingListeners.set(conversation_id, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) pendingListeners.delete(conversation_id);
  };
}

/** Default port: talks to the conversation's own runtime. */
const conversationConfigOptionsPort: AcpConfigOptionsPort = {
  load: async (conversation_id, options) => (await ensureConversationRuntime(conversation_id, options)).config_options,
  loadFresh: async (conversation_id: string) =>
    (await ensureConversationRuntime(conversation_id, { fresh: true })).config_options,
};

type ConfigOptionsRead = { epoch: number; options: AcpConfigOptionDto[] | null };

const configOptionsInFlight = new Map<string, { port: AcpConfigOptionsPort; result: Promise<ConfigOptionsRead> }>();
// Record request start and observation order per conversation, including reads
// joined by a different selector while the original request is still running.
const configOptionsEpochs = new Map<string, number>();

function advanceConfigOptionsEpoch(conversation_id: string): number {
  const epoch = (configOptionsEpochs.get(conversation_id) ?? 0) + 1;
  configOptionsEpochs.set(conversation_id, epoch);
  return epoch;
}

function isCurrentConfigOptionsRead(
  conversation_id: string,
  read: ConfigOptionsRead | null
): read is ConfigOptionsRead {
  return read !== null && configOptionsEpochs.get(conversation_id) === read.epoch;
}

function fetchConfigOptionsOnce(
  key: AcpConfigOptionsKey,
  port: AcpConfigOptionsPort,
  { fresh = false, quiet = false }: { fresh?: boolean; quiet?: boolean } = {}
): Promise<ConfigOptionsRead> {
  const [, conversation_id] = key;
  const existing = configOptionsInFlight.get(conversation_id);
  if (existing?.port === port && !fresh) return existing.result;

  const epoch = advanceConfigOptionsEpoch(conversation_id);
  const loadOnce = () => (quiet ? port.load(conversation_id, { quiet }) : port.load(conversation_id));
  const load = fresh && port.loadFresh ? port.loadFresh(conversation_id) : loadOnce();
  const promise = load
    .then((options) => ({ epoch, options: options ?? null }))
    .finally(() => {
      if (configOptionsInFlight.get(conversation_id)?.result === promise) {
        configOptionsInFlight.delete(conversation_id);
      }
    });
  configOptionsInFlight.set(conversation_id, { port, result: promise });
  return promise;
}

export function useAcpConfigOptions({
  conversation_id,
  prepareRuntime,
  prepareSetRuntime,
  configOptionsPort = conversationConfigOptionsPort,
  requireDeferredModeAcceptance = false,
  enabled = true,
}: {
  conversation_id: string;
  prepareRuntime?: () => Promise<void>;
  prepareSetRuntime?: () => Promise<void>;
  configOptionsPort?: AcpConfigOptionsPort;
  requireDeferredModeAcceptance?: boolean;
  enabled?: boolean;
}) {
  const [setStatus, setSetStatus] = useState<AcpConfigSetStatus>(() => getConversationSetStatus(conversation_id));
  const [pendingValues, setPendingValues] = useState<Record<string, string>>(() =>
    getConversationPending(conversation_id)
  );
  const [isReloading, setIsReloading] = useState(false);
  const runtimeIdentity = enabled ? conversation_id : null;
  const runtimeIdentityRef = useRef(runtimeIdentity);
  const runtimeGenerationRef = useRef(0);
  if (runtimeIdentityRef.current !== runtimeIdentity) {
    runtimeIdentityRef.current = runtimeIdentity;
    runtimeGenerationRef.current += 1;
  }
  const [loadedRuntimeGeneration, setLoadedRuntimeGeneration] = useState<number | null>(null);
  const optionsRef = useRef<AcpConfigOptionDto[] | null>(null);
  const getRuntimeSnapshot = useCallback(() => getConversationRuntimeViewSnapshot(conversation_id), [conversation_id]);
  const runtimeView = useSyncExternalStore(subscribeConversationRuntimeView, getRuntimeSnapshot, getRuntimeSnapshot);
  const key = useMemo(() => getRuntimeConfigOptionsKey(conversation_id), [conversation_id]);
  const {
    data: snapshotData,
    mutate,
    isLoading,
  } = useSWR<AcpConfigOptionDto[] | null, unknown, AcpConfigOptionsKey | null>(
    enabled ? key : null,
    async (runtimeKey) => {
      const runtimeGeneration = runtimeGenerationRef.current;
      const read = await fetchConfigOptionsOnce(runtimeKey, configOptionsPort);
      if (isCurrentConfigOptionsRead(runtimeKey[1], read)) return read.options;
      return runtimeGenerationRef.current === runtimeGeneration ? optionsRef.current : null;
    },
    {
      revalidateOnMount: false,
    }
  );
  const configOptions = enabled ? (snapshotData ?? null) : null;

  useEffect(() => {
    optionsRef.current = configOptions;
  }, [configOptions]);

  useEffect(() => {
    setSetStatus(getConversationSetStatus(conversation_id));
    return subscribeConversationSetStatus(conversation_id, setSetStatus);
  }, [conversation_id]);

  useEffect(() => {
    setPendingValues(getConversationPending(conversation_id));
    return subscribeConversationPending(conversation_id, setPendingValues);
  }, [conversation_id]);

  const replaceSnapshot = useCallback(
    (next: AcpConfigOptionDto[]) => {
      optionsRef.current = next;
      void mutate(next, false);
    },
    [mutate]
  );

  const isConfigOptionBlocked = useCallback(
    (optionId: string) => {
      if (runtimeView.state === 'restarting') return true;
      const option = optionsRef.current?.find((candidate) => candidate.id === optionId);
      return Boolean(
        configOptionsPort.isConfigOptionBlocked?.(conversation_id, optionId, option?.category ?? optionId)
      );
    },
    [conversation_id, configOptionsPort, runtimeView.state]
  );

  const reload = useCallback(async () => {
    const runtimeGeneration = runtimeGenerationRef.current;
    setIsReloading(true);
    try {
      await prepareRuntime?.();
      const read = await fetchConfigOptionsOnce(key, configOptionsPort);
      const next = isCurrentConfigOptionsRead(conversation_id, read) ? read.options : null;
      if (next && runtimeGenerationRef.current === runtimeGeneration) {
        replaceSnapshot(next);
        setLoadedRuntimeGeneration(runtimeGeneration);
      }
      setIsReloading(false);
      return next;
    } catch (error) {
      setIsReloading(false);
      throw error;
    }
  }, [conversation_id, key, configOptionsPort, prepareRuntime, replaceSnapshot]);

  const setConfigOptionWithConfirmation = useCallback(
    async (optionId: string, value: string) => {
      if (getConversationSetStatus(conversation_id).state === 'setting' || isConfigOptionBlocked(optionId)) {
        throw new Error('config_update_in_progress');
      }
      const runtimeGeneration = runtimeGenerationRef.current;
      setConversationSetStatus(conversation_id, { state: 'setting', optionId, requestedValue: value });
      try {
        await (prepareSetRuntime ?? prepareRuntime)?.();
        if (isConfigOptionBlocked(optionId)) throw new Error('config_update_in_progress');
        const readBeforeSet = await fetchConfigOptionsOnce(key, configOptionsPort);
        const beforeSet = isCurrentConfigOptionsRead(conversation_id, readBeforeSet) ? readBeforeSet.options : null;
        if (beforeSet && runtimeGenerationRef.current === runtimeGeneration) replaceSnapshot(beforeSet);
        if (isConfigOptionBlocked(optionId)) throw new Error('config_update_in_progress');
        const previousModel = findConfigOption(beforeSet ?? optionsRef.current, 'model', ['model']);
        let response: SetConfigOptionResponse;
        try {
          response = configOptionsPort.setConfigOption
            ? await configOptionsPort.setConfigOption(conversation_id, optionId, value)
            : await ipcBridge.acpConversation.setConfigOption.invoke({
                conversation_id,
                option_id: optionId,
                value,
              });
        } catch (error) {
          // The pinned Host returns BAD_GATEWAY for a native model hook error,
          // which can arrive after the model has already changed.
          if (
            previousModel?.id === optionId &&
            previousModel.current_value &&
            isBackendHttpError(error) &&
            error.code === 'BAD_GATEWAY' &&
            runtimeGenerationRef.current === runtimeGeneration
          ) {
            const read = await fetchConfigOptionsOnce(key, configOptionsPort, { fresh: true }).catch((): null => null);
            if (runtimeGenerationRef.current === runtimeGeneration) {
              const observed = isCurrentConfigOptionsRead(conversation_id, read) ? read.options : null;
              if (observed?.some((option) => option.id === optionId && option.current_value)) {
                resolvePendingFromSnapshot(conversation_id, observed);
                replaceSnapshot(observed);
              }
              const currentModel = optionsRef.current?.find((option) => option.id === optionId);
              if (currentModel?.current_value && currentModel.current_value !== previousModel.current_value) {
                throw new AcpModelChangeObservedError('The model changed before the agent reported an error', {
                  cause: error,
                });
              }
            }
          }
          throw error;
        }
        const confirmation = response.confirmation;
        if (confirmation === 'pending_next_turn') {
          // Older hosts can report this before Codex answers. Require explicit
          // acceptance before a Team leader can change other slots.
          if (
            response.backend_accepted !== true &&
            (requireDeferredModeAcceptance || response.backend_accepted !== undefined)
          ) {
            throw new Error('command_ack');
          }
          markPending(conversation_id, optionId, value);
          if (response.config_options) replaceSnapshot(response.config_options);
          return response;
        }
        if (!hasObservedValue(response, optionId, value)) {
          throw new Error(confirmation === 'command_ack' ? 'command_ack' : 'config_not_observed');
        }
        // A switch that landed supersedes any pending entry for the same option.
        advanceConfigOptionsEpoch(conversation_id);
        resolvePendingFromSnapshot(conversation_id, response.config_options);
        replaceSnapshot(response.config_options);
        return response;
      } finally {
        setConversationSetStatus(conversation_id, { state: 'idle' });
      }
    },
    [
      conversation_id,
      isConfigOptionBlocked,
      key,
      configOptionsPort,
      requireDeferredModeAcceptance,
      prepareRuntime,
      prepareSetRuntime,
      replaceSnapshot,
    ]
  );

  const setConfigOption = useCallback(
    async (optionId: string, value: string) => (await setConfigOptionWithConfirmation(optionId, value)).config_options,
    [setConfigOptionWithConfirmation]
  );

  useEffect(() => {
    if (!enabled) return;
    void reload().catch(() => {});
  }, [enabled, reload]);

  useEffect(() => {
    if (!enabled) return;
    const runtimeGeneration = runtimeGenerationRef.current;
    const handler = (message: IResponseMessage) => {
      if (message.conversation_id !== conversation_id || runtimeGenerationRef.current !== runtimeGeneration) return;
      if (message.type === 'acp_config_option' && message.data) {
        const optionPayload = message.data as { config_options?: AcpConfigOptionDto[] } | AcpConfigOptionDto[];
        const next = Array.isArray(optionPayload) ? optionPayload : optionPayload.config_options;
        if (Array.isArray(next)) {
          // This frame is the agent's own confirmation (the pump re-projects the whole
          // snapshot when it sees `ConfigChanged`), so anything it now reports as current
          // is no longer pending.
          advanceConfigOptionsEpoch(conversation_id);
          resolvePendingFromSnapshot(conversation_id, next);
          replaceSnapshot(next);
          setLoadedRuntimeGeneration(runtimeGeneration);
        }
      }
      if (message.type === 'agent_status') {
        const statusPayload = message.data as { status?: string } | undefined;
        if (statusPayload?.status === 'session_active') void reload().catch(() => {});
      }
    };
    return ipcBridge.acpConversation.responseStream.on(handler);
  }, [conversation_id, enabled, reload, replaceSnapshot]);

  const isRuntimeReady = enabled && loadedRuntimeGeneration === runtimeGenerationRef.current;

  // Another client can switch an option between two turns, and the Host tells nobody. So the options of a running agent
  // are read again when somebody looks at this page and when a turn starts. A switch that is made here advances the
  // epoch, so no read that began before it can bring the old value back. The end of a turn brings nothing new, and
  // after a failed one the Host is still ending the agent: a read would start a second one.
  useEffect(() => {
    if (!isRuntimeReady) return;
    const reread = () => {
      if (document.visibilityState === 'hidden') return;
      void fetchConfigOptionsOnce(key, configOptionsPort, { quiet: true })
        .then((read) => {
          if (read.options && isCurrentConfigOptionsRead(conversation_id, read)) replaceSnapshot(read.options);
        })
        .catch(() => {});
    };
    const stopTurns = ipcBridge.acpConversation.responseStream.on((message) => {
      if (message.conversation_id === conversation_id && message.type === 'start') reread();
    });
    const onRequest = (id: string) => {
      if (id === conversation_id) reread();
    };
    rereadRequests.add(onRequest);
    window.addEventListener('focus', reread);
    document.addEventListener('visibilitychange', reread);
    return () => {
      stopTurns();
      rereadRequests.delete(onRequest);
      window.removeEventListener('focus', reread);
      document.removeEventListener('visibilitychange', reread);
    };
  }, [configOptionsPort, conversation_id, isRuntimeReady, key, replaceSnapshot]);

  return {
    configOptions,
    isRuntimeReady,
    isLoading: enabled && !configOptions && (isLoading || isReloading),
    setStatus,
    pendingValues,
    mode: deriveSelectOption(configOptions, 'mode', ['mode']),
    model: deriveSelectOption(configOptions, 'model', ['model']),
    thoughtLevel: deriveSelectOption(configOptions, 'thought_level', ['thought_level', 'reasoning_effort']),
    reload,
    setConfigOption,
    setConfigOptionWithConfirmation,
    isConfigOptionBlocked,
  };
}
