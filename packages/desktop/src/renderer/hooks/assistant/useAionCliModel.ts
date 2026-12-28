/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import type { IProvider } from '@/common/config/storage';
import {
  canStartAssistantConversation,
  isAionrsAssistant,
  isBuiltinAelixAssistant,
  type Assistant,
} from '@/common/types/agent/assistantTypes';
import { useProvidersQuery } from '@/renderer/hooks/agent/useModelProviderList';
import { hasAvailableModels } from '@/renderer/pages/guid/utils/modelUtils';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';

/**
 * Whether Aion CLI can answer. It has no model until the user adds one for it; the providers of Aelix
 * do not count.
 */
export const aionCliCanAnswer = (providers: readonly IProvider[]): boolean =>
  providers.some((provider) => provider.enabled !== false && hasAvailableModels(provider));

/** Whether Aion CLI is known to have no usable model, so that nothing on it can answer. */
export function useAionCliWithoutModel(): boolean {
  const { data: providers } = useProvidersQuery();
  return providers !== undefined && providers !== null && !aionCliCanAnswer(providers);
}

/** Whether the built-in Aelix agent can run, also while its own entry in the lists is switched off. */
export const aelixCanRun = (assistants: readonly Assistant[]): boolean =>
  assistants.some(
    (assistant) => isBuiltinAelixAssistant(assistant) && canStartAssistantConversation({ ...assistant, enabled: true })
  );

/** Whether an assistant runs on Aion CLI and could run on Aelix instead. The entry of Aion CLI itself never can. */
export const canMoveToAelix = (assistant: Assistant, assistants: readonly Assistant[]): boolean =>
  assistant.source !== 'generated' && isAionrsAssistant(assistant) && aelixCanRun(assistants);

/**
 * Why an assistant cannot answer although Aelix could run it: Aion CLI, its agent, has no model.
 * The text names both ways out. `undefined` also while that is not known.
 */
export function useMissingModelProblem(assistant: Assistant | null | undefined): string | undefined {
  const { t } = useTranslation();
  const { data: providers } = useProvidersQuery();
  const { data: assistants } = useSWR<Assistant[]>('assistants.list', () => ipcBridge.assistants.list.invoke());
  if (!assistant || !assistants || !providers) return undefined;
  return canMoveToAelix(assistant, assistants) && !aionCliCanAnswer(providers)
    ? t('guid.assistantWithoutModel')
    : undefined;
}
