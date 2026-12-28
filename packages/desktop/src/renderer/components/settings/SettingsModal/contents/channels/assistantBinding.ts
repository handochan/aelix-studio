/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { assistants as assistantApi, channel } from '@/common/adapter/ipcBridge';
import { httpRequest } from '@/common/adapter/httpBridge';
import {
  canStartAssistantConversation,
  isAionrsAssistant,
  isBuiltinAelixAssistant,
  type Assistant,
} from '@/common/types/agent/assistantTypes';
import type { IChannelAssistantBindingRead, IChannelAssistantBindingWrite } from '@/common/types/channel/channel';
import { fetchProviders } from '@/renderer/hooks/agent/useModelProviderList';
import { aionCliCanAnswer } from '@/renderer/hooks/assistant/useAionCliModel';

/**
 * Channel settings UI consumes backend-normalized assistant bindings.
 * Legacy backend/custom-agent migration is handled by aionCore during channel
 * settings reads; renderer-side selection must only trust canonical
 * `assistant_id` bindings.
 */
export type ChannelAssistantBinding = IChannelAssistantBindingRead | undefined;

export type ResolvedChannelAssistantSelection = {
  assistantId?: string;
  hasBrokenSavedAssistant: boolean;
};

export function getDefaultChannelAssistant(assistants: Assistant[]): Assistant | undefined {
  return (
    assistants.find((assistant) => assistant.source === 'generated' && isAionrsAssistant(assistant)) ||
    assistants.find((assistant) => isAionrsAssistant(assistant)) ||
    assistants[0]
  );
}

export function resolveChannelAssistantId(saved: ChannelAssistantBinding, assistants: Assistant[]): string | undefined {
  return resolveChannelAssistantSelection(saved, assistants).assistantId;
}

export function resolveChannelAssistantSelection(
  saved: ChannelAssistantBinding,
  assistants: Assistant[]
): ResolvedChannelAssistantSelection {
  if (!saved) {
    return {
      assistantId: getDefaultChannelAssistant(assistants)?.id,
      hasBrokenSavedAssistant: false,
    };
  }

  const explicitAssistantId = typeof saved.assistant_id === 'string' ? saved.assistant_id : undefined;

  if (explicitAssistantId && assistants.some((assistant) => assistant.id === explicitAssistantId)) {
    return {
      assistantId: explicitAssistantId,
      hasBrokenSavedAssistant: false,
    };
  }

  if (explicitAssistantId || saved.custom_agent_id || saved.backend || saved.agent_type) {
    return {
      assistantId: undefined,
      hasBrokenSavedAssistant: true,
    };
  }

  return {
    assistantId: getDefaultChannelAssistant(assistants)?.id,
    hasBrokenSavedAssistant: false,
  };
}

export function buildChannelAssistantBinding(assistant: Assistant): IChannelAssistantBindingWrite {
  return {
    assistant_id: assistant.id,
  };
}

/**
 * The assistant that the form of a channel shows. For a channel without a choice of the user the Host names Aion CLI,
 * also while that has no model. As long as such a channel is switched off, Aelix takes its place if it can run.
 */
export async function presetChannelAssistant(
  platform: string,
  saved: ChannelAssistantBinding,
  assistants: Assistant[],
  switchedOn: boolean
): Promise<ChannelAssistantBinding> {
  const named = assistants.find((assistant) => assistant.id === saved?.assistant_id);
  const aelix = assistants.find(
    (assistant) => isBuiltinAelixAssistant(assistant) && canStartAssistantConversation(assistant)
  );
  if (switchedOn || !aelix || !isAionrsAssistant(named)) return saved;
  try {
    // The channel's own answer looks the same for a saved Aion CLI and for the default.
    const [stored, providers] = await Promise.all([
      httpRequest<Record<string, unknown> | null>('GET', '/api/settings/client'),
      fetchProviders(),
    ]);
    const chosen = Boolean(stored?.[`assistant.${platform}.agent`]);
    return chosen || aionCliCanAnswer(providers) ? saved : buildChannelAssistantBinding(aelix);
  } catch (error) {
    console.error(`[ChannelSettings] Failed to preset the assistant of ${platform}:`, error);
    return saved;
  }
}

/**
 * Switch a channel on, with the assistant that its form shows. The Host goes by what is saved, so a preset is saved
 * now, and not earlier: with every assistant that is saved, the Host ends the running chats of all channels.
 */
export async function enableChannel(request: Parameters<typeof channel.enablePlugin.invoke>[0]): Promise<void> {
  const platform = request.plugin_id;
  try {
    const [assistants, settings] = await Promise.all([
      assistantApi.list.invoke(),
      channel.getPlatformSettings.invoke({ platform }),
    ]);
    const saved = settings.assistant ?? undefined;
    const preset = await presetChannelAssistant(platform, saved, assistants, false);
    if (preset?.assistant_id && preset !== saved) {
      await channel.setAssistantSetting.invoke({ platform, assistant: { assistant_id: preset.assistant_id } });
    }
  } catch (error) {
    console.error(`[ChannelSettings] Failed to save the assistant of ${platform}:`, error);
  }
  await channel.enablePlugin.invoke(request);
}
