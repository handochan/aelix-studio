/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import type { Assistant } from '@/common/types/agent/assistantTypes';
import { isButler, useButlerOffered } from '@/renderer/hooks/assistant/useButlerAvailability';
import { useEffect, useMemo } from 'react';
import useSWR, { mutate as swrMutate } from 'swr';

type UseCustomAgentsLoaderResult = {
  /**
   * Preset assistant catalog returned by the backend — merged builtin + user +
   * extension, already sorted. This is the list the Guid pill bar renders. The
   * Butler is left out while it cannot answer.
   */
  assistants: Assistant[];
};

/**
 * Loads the assistant catalog consumed by Guid. Phase 2 removes `/api/agents`
 * as a user-facing candidate source, so this hook intentionally exposes only
 * the assistant list shared with settings/conversation flows.
 */
export const useCustomAgentsLoader = (): UseCustomAgentsLoaderResult => {
  // Preset assistants share their own cache so settings / guid / conversation
  // all see the same list without duplicate HTTP calls.
  const { data: assistantList } = useSWR('assistants.list', async () => {
    try {
      return await ipcBridge.assistants.list.invoke();
    } catch (error) {
      console.error('Failed to load assistants:', error);
      return [] as Assistant[];
    }
  });
  const butlerOffered = useButlerOffered();
  const assistants = useMemo(() => {
    if (!assistantList?.some((assistant) => isButler(assistant) && assistant.enabled !== false)) {
      return assistantList ?? [];
    }
    // The page chooses from the first list it gets, so that list has to be the final one.
    if (butlerOffered === undefined) return [];
    return butlerOffered ? assistantList : assistantList.filter((assistant) => !isButler(assistant));
  }, [assistantList, butlerOffered]);

  useEffect(() => {
    void swrMutate('assistants.list');
  }, []);

  return {
    assistants,
  };
};
