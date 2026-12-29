/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Assistant } from '@/common/types/agent/assistantTypes';
import {
  buildChannelAssistantBinding,
  enableChannel,
  getDefaultChannelAssistant,
  presetChannelAssistant,
  resolveChannelAssistantId,
  resolveChannelAssistantSelection,
} from '@/renderer/components/settings/SettingsModal/contents/channels/assistantBinding';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  providers: [] as unknown[],
  assistants: [] as Assistant[],
  binding: undefined as { assistant_id: string } | undefined,
  steps: [] as string[],
  save: vi.fn(),
  enable: vi.fn(),
}));

vi.mock('@/common/adapter/httpBridge', () => ({ httpRequest: async () => host.settings }));
vi.mock('@/common/adapter/ipcBridge', () => ({
  assistants: { list: { invoke: async () => host.assistants } },
  channel: {
    getPlatformSettings: { invoke: async () => ({ platform: 'telegram', assistant: host.binding }) },
    setAssistantSetting: { invoke: host.save },
    enablePlugin: { invoke: host.enable },
  },
}));
vi.mock('@/renderer/hooks/agent/useModelProviderList', () => ({ fetchProviders: async () => host.providers }));

function assistant(overrides: Partial<Assistant> & Pick<Assistant, 'id' | 'name' | 'preset_agent_type'>): Assistant {
  return {
    id: overrides.id,
    source: overrides.source ?? 'user',
    name: overrides.name,
    name_i18n: {},
    description: overrides.description,
    description_i18n: {},
    avatar: overrides.avatar,
    enabled: overrides.enabled ?? true,
    sort_order: overrides.sort_order ?? 1000,
    preset_agent_type: overrides.preset_agent_type,
    enabled_skills: [],
    custom_skill_names: [],
    disabled_builtin_skills: [],
    prompts: [],
    prompts_i18n: {},
    models: [],
    agent_status: 'online',
    team_selectable: true,
    deletable: true,
    ...overrides,
  };
}

describe('channel assistant binding helpers', () => {
  const assistants = [
    assistant({ id: 'bare-aionrs', name: 'Aion CLI', source: 'generated', preset_agent_type: 'aionrs' }),
    assistant({ id: 'bare-claude', name: 'Claude', source: 'generated', preset_agent_type: 'claude' }),
    assistant({ id: 'user-writer', name: 'Writer', source: 'user', preset_agent_type: 'claude' }),
  ];

  it('prefers the generated aionrs assistant as the default selection', () => {
    expect(getDefaultChannelAssistant(assistants)?.id).toBe('bare-aionrs');
  });

  it('resolves explicit assistant ids from new channel bindings', () => {
    expect(resolveChannelAssistantId({ assistant_id: 'user-writer' }, assistants)).toBe('user-writer');
  });

  it('falls back to the default assistant only when no binding was saved', () => {
    expect(resolveChannelAssistantId(undefined, assistants)).toBe('bare-aionrs');
  });

  it('marks unresolved saved bindings instead of silently selecting a default assistant', () => {
    expect(resolveChannelAssistantSelection({ custom_agent_id: 'bare-claude' }, assistants)).toEqual({
      assistantId: undefined,
      hasBrokenSavedAssistant: true,
    });
    expect(resolveChannelAssistantSelection({ backend: 'claude' }, assistants)).toEqual({
      assistantId: undefined,
      hasBrokenSavedAssistant: true,
    });
    expect(resolveChannelAssistantSelection({ agent_type: 'claude' }, assistants)).toEqual({
      assistantId: undefined,
      hasBrokenSavedAssistant: true,
    });
    expect(resolveChannelAssistantSelection({ backend: 'missing-backend' }, assistants)).toEqual({
      assistantId: undefined,
      hasBrokenSavedAssistant: true,
    });
    expect(resolveChannelAssistantSelection({ assistant_id: 'missing-assistant' }, assistants)).toEqual({
      assistantId: undefined,
      hasBrokenSavedAssistant: true,
    });
  });

  it('serializes only assistant identity for new channel bindings', () => {
    expect(buildChannelAssistantBinding(assistants[1])).toEqual({
      assistant_id: 'bare-claude',
    });
  });
});

describe('the assistant of a channel that the user has not set up yet', () => {
  const agent = (id: string, type: string) => ({ id, type }) as Assistant['agent'];
  const aionCli = assistant({
    id: 'bare:aion',
    name: 'Aion CLI',
    source: 'generated',
    preset_agent_type: 'aionrs',
    agent: agent('aion', 'aionrs'),
  });
  const aelix = assistant({
    id: 'bare:builtin-aelix',
    name: 'Aelix',
    source: 'generated',
    preset_agent_type: 'acp',
    agent_id: 'builtin-aelix',
    agent: agent('builtin-aelix', 'acp'),
  });
  // What the Host answers for a channel without a setting, and just so for a saved Aion CLI.
  const named = { assistant_id: aionCli.id };
  const request = { plugin_id: 'telegram', config: { credentials: { token: 'fixture' } } };

  beforeEach(() => {
    host.settings = {};
    host.providers = [];
    host.assistants = [aionCli, aelix];
    host.binding = named;
    host.steps = [];
    host.save.mockReset().mockImplementation(async () => void host.steps.push('assistant'));
    host.enable.mockReset().mockImplementation(async () => void host.steps.push('on'));
  });

  const missing = { ...aelix, agent_status: 'missing' as const };
  const withModel = () => void (host.providers = [{ id: 'p', name: 'Local', enabled: true, models: ['one'] }]);
  const byHand = () => void (host.settings = { 'assistant.telegram.agent': { assistant_id: aionCli.id } });

  it('is Aelix in the form while Aion CLI has no model, and nothing is saved by looking at it', async () => {
    const shown = await presetChannelAssistant('telegram', named, [aionCli, aelix], false);
    expect(shown).toEqual({ assistant_id: aelix.id });
    // The Host ends the running chats of all channels with every assistant that is saved.
    expect(host.save).not.toHaveBeenCalled();
  });

  it('is saved when the channel is switched on, before the Host starts it', async () => {
    await enableChannel(request);
    expect(host.save.mock.calls).toEqual([[{ platform: 'telegram', assistant: { assistant_id: aelix.id } }]]);
    expect(host.enable.mock.calls).toEqual([[request]]);
    expect(host.steps).toEqual(['assistant', 'on']);
  });

  it.each([
    ['Aion CLI has a model', withModel, [aionCli, aelix]],
    ['the user has chosen it by hand', byHand, [aionCli, aelix]],
    ['Aelix cannot run', () => undefined, [aionCli, missing]],
    ['Aelix is switched off', () => undefined, [aionCli, { ...aelix, enabled: false }]],
  ])('stays Aion CLI where %s', async (_case, arrange, list) => {
    arrange();
    host.assistants = list;
    expect(await presetChannelAssistant('telegram', named, list, false)).toEqual(named);
    await enableChannel(request);
    expect(host.save).not.toHaveBeenCalled();
    expect(host.enable).toHaveBeenCalledTimes(1);
  });

  it('is the one that the Host uses while the channel is on', async () => {
    expect(await presetChannelAssistant('telegram', named, [aionCli, aelix], true)).toEqual(named);
  });

  it('stays what the user has chosen', async () => {
    const chosen = { assistant_id: 'user-writer' };
    const writer = assistant({ id: 'user-writer', name: 'Writer', preset_agent_type: 'claude' });
    host.assistants = [aionCli, aelix, writer];
    host.binding = chosen;
    expect(await presetChannelAssistant('telegram', chosen, host.assistants, false)).toEqual(chosen);
    await enableChannel(request);
    expect(host.save).not.toHaveBeenCalled();
  });

  it('does not keep a channel from being switched on when it cannot be saved', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    host.save.mockRejectedValue(new Error('refused'));
    await enableChannel(request);
    expect(host.enable).toHaveBeenCalledTimes(1);
  });
});
