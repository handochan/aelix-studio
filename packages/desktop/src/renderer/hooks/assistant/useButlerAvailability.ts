/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import {
  assistantRuntimeKey,
  canStartAssistantConversation,
  isAionrsAssistant,
  type Assistant,
} from '@/common/types/agent/assistantTypes';
import { useProvidersQuery } from '@/renderer/hooks/agent/useModelProviderList';
import { useConfig } from '@/renderer/hooks/config/useConfig';
import { hasAvailableModels } from '@/renderer/pages/guid/utils/modelUtils';
import useSWR from 'swr';

/** Backend manifest id of the built-in Aelix Studio Butler assistant. */
const BUTLER_ASSISTANT_ID = 'aionui-assistant';

/** Whether an assistant is the Butler, with or without the `builtin-` prefix that built-in ids sometimes carry. */
export const isButler = ({ id }: Pick<Assistant, 'id'>): boolean => id.replace(/^builtin-/, '') === BUTLER_ASSISTANT_ID;

/**
 * Whether the Butler can answer. It runs on Aion CLI, which has no model until the user adds one for it;
 * the providers of Aelix do not count. A Butler that the user moved to another agent needs no such model.
 * `undefined` until it is known.
 */
export function useButlerCanAnswer(): boolean | undefined {
  const { data: assistants, error: assistantsError } = useSWR<Assistant[]>('assistants.list', () =>
    ipcBridge.assistants.list.invoke()
  );
  const { data: providers, error: providersError } = useProvidersQuery();

  if (!assistants) return assistantsError ? false : undefined;
  const butler = assistants.find(isButler);
  // Asking the Butler switches it on, so a Butler that is switched off counts.
  if (!butler || !canStartAssistantConversation({ ...butler, enabled: true })) return false;
  if (assistantRuntimeKey(butler) && !isAionrsAssistant(butler)) return true;
  if (!providers) return providersError ? false : undefined;
  return providers.some((provider) => provider.enabled !== false && hasAvailableModels(provider));
}

/**
 * Whether the first screen offers the Butler. It is the only built-in assistant that is on from the start,
 * so without a model every new user would be offered an assistant that cannot answer. A user who switched
 * it on by hand keeps it. `undefined` until it is known.
 */
export function useButlerOffered(): boolean | undefined {
  const [switchedOnByHand] = useConfig('assistants.butlerSwitchedOn');
  const canAnswer = useButlerCanAnswer();
  return switchedOnByHand || canAnswer;
}
