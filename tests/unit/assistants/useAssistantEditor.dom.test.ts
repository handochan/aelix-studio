/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unit tests for renderer/hooks/assistant/useAssistantEditor.ts (A2 in N4a).
 * Tests useAssistantEditor hook: core form state management and save/create/delete flows.
 */

import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

// Mock @/common
vi.mock('@/common', () => ({
  ipcBridge: {
    assistants: {
      get: { invoke: vi.fn() },
      create: { invoke: vi.fn() },
      update: { invoke: vi.fn() },
      delete: { invoke: vi.fn() },
      setState: { invoke: vi.fn() },
    },
    mcpService: {
      listServers: { invoke: vi.fn() },
    },
    mode: {
      listProviders: { invoke: vi.fn() },
    },
    fs: {
      readAssistantRule: { invoke: vi.fn() },
      listAvailableSkills: { invoke: vi.fn() },
      writeAssistantRule: { invoke: vi.fn() },
      deleteAssistantRule: { invoke: vi.fn() },
      importSkills: { invoke: vi.fn() },
    },
  },
}));

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string) => k,
    i18n: { language: 'en' },
  }),
}));

vi.mock('swr', () => ({
  mutate: vi.fn(),
}));

const config = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@/common/config/configService', () => ({
  configService: {
    get: (key: string) => config.get(key),
    set: async (key: string, value: unknown) => void config.set(key, value),
  },
}));

vi.mock('@/renderer/hooks/mcp/catalog', () => ({
  ensureBackendMcpCatalog: vi.fn(async () => ({
    userServers: [{ id: 'mcp-a', name: 'Server A', enabled: true }],
    builtinServers: [],
    allServers: [{ id: 'mcp-a', name: 'Server A', enabled: true }],
  })),
}));

import { useAssistantEditor } from '@/renderer/hooks/assistant/useAssistantEditor';
import { ipcBridge } from '@/common';
import type { IMcpServer } from '@/common/config/storage';
import { ensureBackendMcpCatalog } from '@/renderer/hooks/mcp/catalog';
import { BackendHttpError } from '@/common/adapter/httpBridge';
import type { AssistantListItem } from '@/renderer/pages/settings/AssistantSettings/types';
import { mutate as swrMutate } from 'swr';

describe('useAssistantEditor', () => {
  const mockAssistantDetail = {
    id: 'a1',
    source: 'user',
    profile: {
      name: 'TestAssistant',
      name_i18n: {},
      description: 'Test desc',
      description_i18n: {},
      avatar: '🤖',
    },
    state: {
      enabled: true,
      sort_order: 1,
    },
    engine: {
      agent_id: 'agent-claude',
      agent: { type: 'acp', source: 'builtin', acp_backend: 'claude' },
    },
    rules: {
      content: 'Rule content',
      storage_mode: 'user_file',
    },
    prompts: {
      recommended: ['Prompt one', 'Prompt two'],
      recommended_i18n: {},
    },
    defaults: {
      model: { mode: 'fixed', value: 'gemini-2.5-pro' },
      permission: { mode: 'fixed', value: 'acceptEdits' },
      thought_level: { mode: 'fixed', value: 'high' },
      skills: { mode: 'auto', value: ['skill-one'] },
      mcps: { mode: 'fixed', value: ['mcp-a'] },
    },
    capabilities: {
      default_skill_ids: ['skill-one'],
      custom_skill_names: [],
      default_disabled_builtin_skill_ids: [],
    },
    preferences: {
      last_model_id: undefined,
      last_permission_value: undefined,
      last_thought_level_value: undefined,
      last_skill_ids: [],
      last_disabled_builtin_skill_ids: [],
      last_mcp_ids: [],
    },
  } as const;

  const mockMessage = {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  } as any;

  const defaultParams = {
    localeKey: 'en',
    activeAssistant: null,
    setActiveAssistantId: vi.fn(),
    loadAssistants: vi.fn(),
    assistants: [] as AssistantListItem[],
    assistantOrder: [] as string[],
    setAssistantOrder: vi.fn(async () => {}),
    message: mockMessage,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    config.clear();
    (ipcBridge.assistants.get.invoke as any).mockResolvedValue(mockAssistantDetail);
    (ipcBridge.fs.listAvailableSkills.invoke as any).mockResolvedValue([]);
    (ipcBridge.mcpService.listServers.invoke as any).mockResolvedValue([
      { id: 'mcp-a', name: 'Server A', enabled: true },
    ]);
    (ipcBridge.fs.writeAssistantRule.invoke as any).mockResolvedValue(true);
    (ipcBridge.fs.deleteAssistantRule.invoke as any).mockResolvedValue(true);
    (ipcBridge.fs.importSkills.invoke as any).mockResolvedValue(true);
  });

  it('initializes with default state (no active assistant)', () => {
    const { result } = renderHook(() => useAssistantEditor(defaultParams));

    expect(result.current.editVisible).toBe(false);
    expect(result.current.editName).toBe('');
    expect(result.current.isCreating).toBe(false);
    expect(result.current.defaultModelMode).toBe('auto');
    expect(result.current.defaultPermissionMode).toBe('auto');
    expect((result.current as any).defaultThoughtLevelMode).toBe('auto');
    expect(result.current.defaultMcpMode).toBe('auto');
  });

  it('handles handleEdit to populate form from active assistant', async () => {
    const assistant: AssistantListItem = {
      id: 'a1',
      name: 'TestAssistant',
      description: 'Test desc',
      avatar: '🤖',
      agent_id: 'agent-claude',
      agent: { type: 'acp', source: 'builtin', acp_backend: 'claude' },
      sort_order: 1,
      source: 'user',
      enabled: true,
    };

    const { result } = renderHook(() => useAssistantEditor(defaultParams));

    await act(async () => {
      await result.current.handleEdit(assistant);
    });

    await waitFor(() => expect(result.current.editVisible).toBe(true));

    expect(result.current.editName).toBe('TestAssistant');
    expect(result.current.editDescription).toBe('Test desc');
    expect(result.current.editAvatar).toBe('🤖');
    expect(result.current.editAgent).toBe('agent-claude');
    expect(result.current.editRecommendedPromptsText).toBe('Prompt one\nPrompt two');
    expect(result.current.defaultModelMode).toBe('fixed');
    expect(result.current.defaultModelValue).toBe('gemini-2.5-pro');
    expect(result.current.defaultPermissionMode).toBe('fixed');
    expect(result.current.defaultPermissionValue).toBe('acceptEdits');
    expect((result.current as any).defaultThoughtLevelMode).toBe('fixed');
    expect((result.current as any).defaultThoughtLevelValue).toBe('high');
    expect(result.current.defaultSkillsMode).toBe('auto');
    expect(result.current.defaultMcpMode).toBe('fixed');
    expect(result.current.selectedMcpIds).toEqual(['mcp-a']);
    expect(result.current.isCreating).toBe(false);
  });

  it('refreshes builtin localized detail when locale changes while editing', async () => {
    const builtinAssistant: AssistantListItem = {
      id: 'builtin-1',
      name: 'Academic Paper',
      name_i18n: { 'en-US': 'Academic Paper', 'zh-CN': '学术论文助手' },
      description: 'English description',
      description_i18n: { 'en-US': 'English description', 'zh-CN': '中文描述' },
      avatar: '📚',
      agent_id: 'agent-claude',
      agent: { type: 'acp', source: 'builtin', acp_backend: 'claude' },
      sort_order: 1,
      source: 'builtin',
      enabled: true,
    };

    (ipcBridge.assistants.get.invoke as any).mockImplementation(({ locale }: { locale: string }) =>
      Promise.resolve({
        ...mockAssistantDetail,
        id: 'builtin-1',
        source: 'builtin',
        profile:
          locale === 'zh-CN'
            ? {
                name: '学术论文助手',
                name_i18n: { 'en-US': 'Academic Paper', 'zh-CN': '学术论文助手' },
                description: '中文描述',
                description_i18n: { 'en-US': 'English description', 'zh-CN': '中文描述' },
                avatar: '📚',
              }
            : {
                name: 'Academic Paper',
                name_i18n: { 'en-US': 'Academic Paper', 'zh-CN': '学术论文助手' },
                description: 'English description',
                description_i18n: { 'en-US': 'English description', 'zh-CN': '中文描述' },
                avatar: '📚',
              },
        rules: {
          content: locale === 'zh-CN' ? '中文规则' : 'English rules',
          storage_mode: 'builtin_asset',
        },
        prompts: {
          recommended: ['English prompt'],
          recommended_i18n: {
            'en-US': ['English prompt'],
            'zh-CN': ['中文提示词'],
          },
        },
      })
    );

    const { result, rerender } = renderHook(
      ({ localeKey, activeAssistant }) =>
        useAssistantEditor({
          ...defaultParams,
          localeKey,
          activeAssistant,
        }),
      {
        initialProps: { localeKey: 'en-US', activeAssistant: builtinAssistant },
      }
    );

    await act(async () => {
      await result.current.handleEdit(builtinAssistant);
    });

    await waitFor(() => expect(result.current.editName).toBe('Academic Paper'));
    expect(result.current.editDescription).toBe('English description');
    expect(result.current.editContext).toBe('English rules');
    expect(result.current.editRecommendedPromptsText).toBe('English prompt');

    rerender({ localeKey: 'zh-CN', activeAssistant: builtinAssistant });

    await waitFor(() => expect(result.current.editName).toBe('学术论文助手'));
    expect(result.current.editDescription).toBe('中文描述');
    expect(result.current.editContext).toBe('中文规则');
    expect(result.current.editRecommendedPromptsText).toBe('中文提示词');
  });

  it('uses localized builtin profile fields when opening the editor', async () => {
    const builtinAssistant: AssistantListItem = {
      id: 'builtin-2',
      name: 'English Dashboard',
      name_i18n: { 'en-US': 'English Dashboard', 'zh-CN': '仪表板助手' },
      description: 'English description',
      description_i18n: { 'en-US': 'English description', 'zh-CN': '中文描述' },
      avatar: '📊',
      agent_id: 'agent-claude',
      agent: { type: 'acp', source: 'builtin', acp_backend: 'claude' },
      sort_order: 1,
      source: 'builtin',
      enabled: true,
    };

    (ipcBridge.assistants.get.invoke as any).mockResolvedValue({
      ...mockAssistantDetail,
      id: 'builtin-2',
      source: 'builtin',
      profile: {
        name: 'English Dashboard',
        name_i18n: { 'en-US': 'English Dashboard', 'zh-CN': '仪表板助手' },
        description: 'English description',
        description_i18n: { 'en-US': 'English description', 'zh-CN': '中文描述' },
        avatar: '📊',
      },
    });

    const { result } = renderHook(() =>
      useAssistantEditor({
        ...defaultParams,
        localeKey: 'zh-CN',
      })
    );

    await act(async () => {
      await result.current.handleEdit(builtinAssistant);
    });

    await waitFor(() => expect(result.current.editName).toBe('仪表板助手'));
    expect(result.current.editDescription).toBe('中文描述');
  });

  it('calls handleCreate and initializes empty form', async () => {
    const { result } = renderHook(() => useAssistantEditor(defaultParams));

    await act(async () => {
      await result.current.handleCreate();
    });

    expect(result.current.isCreating).toBe(true);
    expect(result.current.editVisible).toBe(true);
    expect(result.current.editName).toBe('');
    expect(result.current.editDescription).toBe('');
    expect(result.current.defaultModelMode).toBe('auto');
    expect(result.current.defaultPermissionMode).toBe('auto');
    expect((result.current as any).defaultThoughtLevelMode).toBe('auto');
    expect(result.current.defaultMcpMode).toBe('auto');
  });

  it('calls handleSave for creating new assistant', async () => {
    (ipcBridge.assistants.create.invoke as any).mockResolvedValue({ id: 'new-id' });

    const loadAssistantsMock = vi.fn();
    const setActiveAssistantIdMock = vi.fn();

    const { result } = renderHook(() =>
      useAssistantEditor({
        ...defaultParams,
        loadAssistants: loadAssistantsMock,
        setActiveAssistantId: setActiveAssistantIdMock,
      })
    );

    act(() => {
      result.current.handleCreate();
      result.current.setEditAgent('agent-claude');
      result.current.setEditName('NewAssistant');
      result.current.setEditRecommendedPromptsText('Prompt A\n\nPrompt B');
      result.current.setDefaultModelMode('fixed');
      result.current.setDefaultModelValue('gpt-4.1');
      result.current.setDefaultPermissionMode('fixed');
      result.current.setDefaultPermissionValue('plan');
      (result.current as any).setDefaultThoughtLevelMode('fixed');
      (result.current as any).setDefaultThoughtLevelValue('high');
      result.current.setDefaultSkillsMode('auto');
      result.current.setSelectedSkills(['skill-one']);
      result.current.setDefaultMcpMode('fixed');
      result.current.setSelectedMcpIds(['mcp-a']);
    });

    await act(async () => {
      await result.current.handleSave();
    });

    await waitFor(() => expect(ipcBridge.assistants.create.invoke).toHaveBeenCalled());
    expect(ipcBridge.assistants.create.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        recommended_prompts: ['Prompt A', 'Prompt B'],
        defaults: {
          model: { mode: 'fixed', value: 'gpt-4.1' },
          permission: { mode: 'fixed', value: 'plan' },
          thought_level: { mode: 'fixed', value: 'high' },
          skills: { mode: 'auto', value: ['skill-one'] },
          mcps: { mode: 'fixed', value: ['mcp-a'] },
        },
      })
    );
    expect(mockMessage.success).toHaveBeenCalled();
    expect(loadAssistantsMock).toHaveBeenCalled();
    expect(setActiveAssistantIdMock).toHaveBeenCalledWith('new-id');
    expect(swrMutate).toHaveBeenCalledWith('assistants.list');
    expect(result.current.editVisible).toBe(false);
  });

  it('calls handleSave for updating existing assistant', async () => {
    const assistant: AssistantListItem = {
      id: 'a1',
      name: 'Existing',
      sort_order: 1,
      source: 'user',
      enabled: true,
    };

    (ipcBridge.assistants.update.invoke as any).mockResolvedValue({ id: 'a1' });

    const loadAssistantsMock = vi.fn();

    const { result } = renderHook(() =>
      useAssistantEditor({
        ...defaultParams,
        loadAssistants: loadAssistantsMock,
        activeAssistant: assistant,
      })
    );

    await act(async () => {
      await result.current.handleEdit(assistant);
    });

    act(() => {
      result.current.setEditName('UpdatedName');
    });

    await act(async () => {
      await result.current.handleSave();
    });

    await waitFor(() => expect(ipcBridge.assistants.update.invoke).toHaveBeenCalled());
    expect(mockMessage.success).toHaveBeenCalled();
    expect(loadAssistantsMock).toHaveBeenCalled();
    expect(swrMutate).toHaveBeenCalledWith('assistants.list');
    expect(swrMutate).toHaveBeenCalledWith('guid.assistant.detail.a1.en');
  });

  it('clears model and permission defaults when the main agent changes', async () => {
    const assistant: AssistantListItem = {
      id: 'a1',
      name: 'TestAssistant',
      description: 'Test desc',
      avatar: '🤖',
      agent_id: 'agent-claude',
      agent: { type: 'acp', source: 'builtin', acp_backend: 'claude' },
      sort_order: 1,
      source: 'user',
      enabled: true,
    };

    const { result } = renderHook(() => useAssistantEditor(defaultParams));

    await act(async () => {
      await result.current.handleEdit(assistant);
    });

    expect(result.current.defaultModelMode).toBe('fixed');
    expect(result.current.defaultModelValue).toBe('gemini-2.5-pro');
    expect(result.current.defaultPermissionMode).toBe('fixed');
    expect(result.current.defaultPermissionValue).toBe('acceptEdits');
    expect((result.current as any).defaultThoughtLevelMode).toBe('fixed');
    expect((result.current as any).defaultThoughtLevelValue).toBe('high');

    act(() => {
      result.current.setEditAgent('agent-gemini');
    });

    expect(result.current.editAgent).toBe('agent-gemini');
    expect(result.current.defaultModelMode).toBe('auto');
    expect(result.current.defaultModelValue).toBe('');
    expect(result.current.defaultPermissionMode).toBe('auto');
    expect(result.current.defaultPermissionValue).toBe('');
    expect((result.current as any).defaultThoughtLevelMode).toBe('auto');
    expect((result.current as any).defaultThoughtLevelValue).toBe('');
  });

  it('neither shows nor saves the built-in browser server for an assistant on Aelix', async () => {
    const allServers = [
      { id: 'browser', name: 'aionui-browser', enabled: true, builtin: true },
      { id: 'mcp-a', name: 'Server A', enabled: true, builtin: false },
    ] as IMcpServer[];
    vi.mocked(ensureBackendMcpCatalog).mockResolvedValueOnce({ userServers: [], builtinServers: [], allServers });
    (ipcBridge.assistants.create.invoke as any).mockResolvedValue({ id: 'new-id' });
    const { result } = renderHook(() => useAssistantEditor(defaultParams));
    await act(async () => {
      await result.current.handleCreate();
    });
    act(() => {
      result.current.setEditName('On Aelix');
      result.current.setEditAgent('agent-claude');
      result.current.setDefaultMcpMode('fixed');
      result.current.setSelectedMcpIds(['browser', 'mcp-a']);
    });
    expect(result.current.selectedMcpIds).toEqual(['browser', 'mcp-a']);
    act(() => result.current.setEditAgent('builtin-aelix'));
    expect(result.current.selectedMcpIds).toEqual(['mcp-a']);

    await act(async () => {
      await result.current.handleSave();
    });
    const [request] = vi.mocked(ipcBridge.assistants.create.invoke).mock.calls.at(-1)!;
    expect(request.defaults?.mcps).toEqual({ mode: 'fixed', value: ['mcp-a'] });
  });

  it('allows builtin assistants to persist main agent plus default model and permission', async () => {
    const builtinDetail = {
      ...mockAssistantDetail,
      source: 'builtin',
      prompts: {
        recommended: ['Builtin prompt'],
        recommended_i18n: {},
      },
      defaults: {
        model: { mode: 'auto' as const, value: undefined },
        permission: { mode: 'auto' as const, value: undefined },
        thought_level: { mode: 'auto' as const, value: undefined },
        skills: { mode: 'fixed' as const, value: ['skill-one'] },
        mcps: { mode: 'auto' as const, value: [] },
      },
    };
    (ipcBridge.assistants.get.invoke as any).mockResolvedValue(builtinDetail);
    (ipcBridge.assistants.update.invoke as any).mockResolvedValue({ id: 'builtin-1' });

    const assistant: AssistantListItem = {
      id: 'builtin-1',
      name: 'Builtin',
      sort_order: 1,
      source: 'builtin',
      enabled: true,
      agent_id: 'agent-claude',
      agent: { type: 'acp', source: 'builtin', acp_backend: 'claude' },
    };

    const { result } = renderHook(() =>
      useAssistantEditor({
        ...defaultParams,
        activeAssistant: assistant,
      })
    );

    await act(async () => {
      await result.current.handleEdit(assistant);
    });

    act(() => {
      result.current.setEditAgent('agent-gemini');
      result.current.setDefaultModelMode('fixed');
      result.current.setDefaultModelValue('gemini-2.5-pro');
      result.current.setDefaultPermissionMode('fixed');
      result.current.setDefaultPermissionValue('default');
      (result.current as any).setDefaultThoughtLevelMode('fixed');
      (result.current as any).setDefaultThoughtLevelValue('high');
      result.current.setEditRecommendedPromptsText('Should not be sent');
      result.current.setSelectedSkills(['skill-two']);
      result.current.setSelectedMcpIds(['mcp-b']);
    });

    await act(async () => {
      await result.current.handleSave();
    });

    expect(ipcBridge.assistants.update.invoke).toHaveBeenCalledWith({
      id: 'builtin-1',
      agent_id: 'agent-gemini',
      defaults: {
        model: { mode: 'fixed', value: 'gemini-2.5-pro' },
        permission: { mode: 'fixed', value: 'default' },
        thought_level: { mode: 'fixed', value: 'high' },
      },
    });
  });

  it('loads builtin auto defaults when no fixed values are configured', async () => {
    const builtinDetail = {
      ...mockAssistantDetail,
      source: 'builtin',
      defaults: {
        model: { mode: 'auto' as const, value: undefined },
        permission: { mode: 'auto' as const, value: undefined },
        thought_level: { mode: 'auto' as const, value: undefined },
        skills: { mode: 'fixed' as const, value: ['skill-one'] },
        mcps: { mode: 'auto' as const, value: [] },
      },
    };
    (ipcBridge.assistants.get.invoke as any).mockResolvedValue(builtinDetail);

    const assistant: AssistantListItem = {
      id: 'builtin-1',
      name: 'Builtin',
      sort_order: 1,
      source: 'builtin',
      enabled: true,
      agent_id: 'agent-claude',
      agent: { type: 'acp', source: 'builtin', acp_backend: 'claude' },
    };

    const { result } = renderHook(() =>
      useAssistantEditor({
        ...defaultParams,
        activeAssistant: assistant,
      })
    );

    await act(async () => {
      await result.current.handleEdit(assistant);
    });

    expect(result.current.defaultModelMode).toBe('auto');
    expect(result.current.defaultModelValue).toBe('');
    expect(result.current.defaultPermissionMode).toBe('auto');
    expect(result.current.defaultPermissionValue).toBe('');
    expect((result.current as any).defaultThoughtLevelMode).toBe('auto');
    expect((result.current as any).defaultThoughtLevelValue).toBe('');
    expect(result.current.defaultMcpMode).toBe('auto');
    expect(result.current.selectedMcpIds).toEqual([]);
  });

  it('optimistically updates and revalidates the shared assistant list when toggling enabled', async () => {
    const assistant: AssistantListItem = {
      id: 'builtin-1',
      name: 'Builtin',
      sort_order: 1,
      source: 'builtin',
      enabled: true,
    };
    (ipcBridge.assistants.setState.invoke as any).mockResolvedValue(undefined);

    const loadAssistantsMock = vi.fn();
    const { result } = renderHook(() =>
      useAssistantEditor({
        ...defaultParams,
        loadAssistants: loadAssistantsMock,
      })
    );

    await act(async () => {
      await result.current.handleToggleEnabled(assistant, false);
    });

    expect(swrMutate).toHaveBeenNthCalledWith(1, 'assistants.list', expect.any(Function), { revalidate: false });
    expect(ipcBridge.assistants.setState.invoke).toHaveBeenCalledWith({ id: 'builtin-1', enabled: false });
    expect(loadAssistantsMock).toHaveBeenCalled();
    expect(swrMutate).toHaveBeenCalledWith('guid.assistant.detail.builtin-1.en');
  });

  it('appends a re-enabled assistant to the shared enabled order', async () => {
    const cli = {
      id: 'cli',
      name: 'CLI',
      sort_order: 1,
      source: 'generated',
      enabled: true,
    } as AssistantListItem;
    const custom = {
      id: 'custom',
      name: 'Custom',
      sort_order: 2,
      source: 'user',
      enabled: true,
    } as AssistantListItem;
    const official = {
      id: 'official',
      name: 'Official',
      sort_order: 3,
      source: 'builtin',
      enabled: false,
    } as AssistantListItem;
    const setAssistantOrder = vi.fn(async () => {});
    (ipcBridge.assistants.setState.invoke as any).mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useAssistantEditor({
        ...defaultParams,
        assistants: [cli, custom, official],
        assistantOrder: ['custom', 'cli'],
        setAssistantOrder,
      })
    );

    await act(async () => {
      await result.current.handleToggleEnabled(official, true);
    });

    expect(setAssistantOrder).toHaveBeenCalledWith(['custom', 'cli', 'official']);
    expect(ipcBridge.assistants.setState.invoke).toHaveBeenCalledWith({ id: 'official', enabled: true });
  });

  it('revalidates the shared assistant list if toggle enabled fails', async () => {
    const assistant: AssistantListItem = {
      id: 'builtin-1',
      name: 'Builtin',
      sort_order: 1,
      source: 'builtin',
      enabled: true,
    };
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    (ipcBridge.assistants.setState.invoke as any).mockRejectedValue(new Error('toggle failed'));

    const { result } = renderHook(() => useAssistantEditor(defaultParams));

    await act(async () => {
      await result.current.handleToggleEnabled(assistant, false);
    });

    expect(consoleErrorSpy).toHaveBeenCalled();
    expect(mockMessage.error).toHaveBeenCalled();
    expect(swrMutate).toHaveBeenNthCalledWith(1, 'assistants.list', expect.any(Function), { revalidate: false });

    consoleErrorSpy.mockRestore();
  });

  it('logs error when save fails', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    (ipcBridge.assistants.create.invoke as any).mockRejectedValue(new Error('Backend error'));

    const { result } = renderHook(() => useAssistantEditor(defaultParams));

    act(() => {
      result.current.handleCreate();
      result.current.setEditAgent('agent-claude');
      result.current.setEditName('NewAssistant');
    });

    await act(async () => {
      await result.current.handleSave();
    });

    await waitFor(() => expect(consoleErrorSpy).toHaveBeenCalled());
    expect(mockMessage.error).toHaveBeenCalled();

    consoleErrorSpy.mockRestore();
  });

  it('shows backend skill import failure detail while saving pending skills', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    (ipcBridge.fs.importSkills.invoke as any).mockRejectedValue(
      Object.assign(new Error('wrapped import failure'), {
        name: 'BackendHttpError',
        status: 400,
        code: 'SKILL_IMPORT_FILE_TOO_LARGE',
      })
    );

    const { result } = renderHook(() => useAssistantEditor(defaultParams));

    act(() => {
      result.current.handleCreate();
      result.current.setEditAgent('agent-claude');
      result.current.setEditName('NewAssistant');
      result.current.setPendingSkills([{ name: 'huge-skill', path: '/tmp/huge-skill' }]);
    });

    await act(async () => {
      await result.current.handleSave();
    });

    expect(mockMessage.error).toHaveBeenCalledWith('settings.skillsHub.importErrors.SKILL_IMPORT_FILE_TOO_LARGE');
    expect(ipcBridge.assistants.create.invoke).not.toHaveBeenCalled();

    consoleErrorSpy.mockRestore();
  });

  describe('with Aelix and Aion CLI, the two built-in agents', () => {
    const { create, get, setState, update } = ipcBridge.assistants;
    const { listProviders } = ipcBridge.mode;
    const item = (extra: Partial<AssistantListItem>) =>
      ({ enabled: true, sort_order: 0, agent_status: 'online', name_i18n: {}, ...extra }) as AssistantListItem;
    const aelix = item({
      id: 'bare:builtin-aelix',
      source: 'generated',
      agent_id: 'builtin-aelix',
      agent: { type: 'acp', source: 'builtin', acp_backend: 'aelix' },
    });
    const onAionCli = { agent_id: 'aion', agent: { type: 'aionrs', source: 'internal' as const } };
    const helper = item({ id: 'ppt-creator', name: 'PPT Creator', source: 'builtin', enabled: false, ...onAionCli });
    const usable = { id: 'one', name: 'One', platform: 'custom', models: ['fast'] };
    const refusal = (error: string) =>
      new BackendHttpError({ method: 'PUT', path: '/api/assistants', status: 400, body: { error } });

    const renderEditor = (extra: Partial<typeof defaultParams> & { activeAssistant?: AssistantListItem | null } = {}) =>
      renderHook(() => useAssistantEditor({ ...defaultParams, assistants: [aelix, helper], ...extra } as never)).result;
    const switchOn = (editor: ReturnType<typeof renderEditor>, assistant = helper) =>
      act(() => editor.current.handleToggleEnabled(assistant, true));

    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(listProviders.invoke).mockResolvedValue([]);
      vi.mocked(update.invoke).mockReset().mockResolvedValue(helper);
      vi.mocked(setState.invoke).mockReset().mockResolvedValue(helper);
      vi.mocked(create.invoke)
        .mockReset()
        .mockResolvedValue({ ...helper, id: 'new' });
      vi.mocked(get.invoke).mockResolvedValue({
        ...mockAssistantDetail,
        source: 'builtin',
        engine: { agent_id: 'aion', agent: onAionCli.agent },
      } as never);
    });
    afterEach(() => vi.mocked(console.error).mockRestore());

    it('moves an official assistant to Aelix when it is switched on and Aion CLI has no model', async () => {
      await switchOn(renderEditor());
      expect(update.invoke).toHaveBeenCalledExactlyOnceWith({ id: 'ppt-creator', agent_id: 'builtin-aelix' });
      expect(setState.invoke).toHaveBeenCalledExactlyOnceWith({ id: 'ppt-creator', enabled: true });
      // The Host writes its own value for the switch with a new agent, so the switch has to come last.
      const [updated] = vi.mocked(update.invoke).mock.invocationCallOrder;
      expect(vi.mocked(setState.invoke).mock.invocationCallOrder[0]).toBeGreaterThan(updated);
    });

    it.each([
      ['the only provider is switched off', [{ ...usable, enabled: false }]],
      ['the only model is switched off', [{ ...usable, model_enabled: { fast: false } }]],
    ])('moves it also when %s', async (_case, providers) => {
      vi.mocked(listProviders.invoke).mockResolvedValue(providers as never);
      await switchOn(renderEditor());
      expect(update.invoke).toHaveBeenCalledOnce();
    });

    it('moves it also for a user who switched the entry of Aelix off', async () => {
      await switchOn(renderEditor({ assistants: [{ ...aelix, enabled: false }, helper] }));
      expect(update.invoke).toHaveBeenCalledOnce();
    });

    it.each<[string, () => void, Partial<AssistantListItem>?, AssistantListItem[]?]>([
      ['Aion CLI has a usable model', () => vi.mocked(listProviders.invoke).mockResolvedValue([usable] as never)],
      ['the models cannot be read', () => vi.mocked(listProviders.invoke).mockRejectedValue(new Error('unreachable'))],
      ['the user made the assistant', () => {}, { source: 'user' }],
      ['it runs on another agent', () => {}, { agent_id: 'claude', agent: { type: 'acp', source: 'builtin' } }],
      ['Aelix is not installed', () => {}, {}, [{ ...aelix, agent_status: 'missing' }]],
      ['Aelix cannot be reached', () => {}, {}, [{ ...aelix, agent_status: 'offline' }]],
      ['the Host has no Aelix', () => {}, {}, []],
    ])('leaves the agent alone when %s', async (_case, prepare, extra = {}, others = [aelix]) => {
      prepare();
      const assistant = { ...helper, ...extra };
      await switchOn(renderEditor({ assistants: [...others, assistant] }), assistant);
      expect(update.invoke).not.toHaveBeenCalled();
      expect(setState.invoke).toHaveBeenCalledExactlyOnceWith({ id: 'ppt-creator', enabled: true });
    });

    it('leaves the agent alone when an assistant is switched off', async () => {
      const editor = renderEditor();
      await act(() => editor.current.handleToggleEnabled({ ...helper, enabled: true }, false));
      expect(update.invoke).not.toHaveBeenCalled();
    });

    it('never touches an agent that the user chose in the editor, also when it is Aion CLI', async () => {
      const moved = { ...helper, agent_id: 'builtin-aelix', agent: aelix.agent };
      const editor = renderEditor({ activeAssistant: moved });
      await act(() => editor.current.handleEdit(moved));
      act(() => editor.current.setEditAgent('aion'));
      await act(() => editor.current.handleSave());
      vi.mocked(update.invoke).mockClear();

      await switchOn(editor);
      expect(update.invoke).not.toHaveBeenCalled();
      expect(config.get('assistants.agentChosenByHand')).toEqual(['ppt-creator']);
    });

    it('takes no agent for a choice when the user saves something else', async () => {
      const editor = renderEditor({ activeAssistant: helper });
      await act(() => editor.current.handleEdit(helper));
      await act(() => editor.current.handleSave());
      expect(update.invoke).toHaveBeenCalledOnce();
      expect(config.has('assistants.agentChosenByHand')).toBe(false);
    });

    it('does not switch an assistant on when the Host refuses the agent, and says why', async () => {
      vi.mocked(update.invoke).mockRejectedValue(refusal("Unknown agent_id 'builtin-aelix'"));
      await switchOn(renderEditor());
      expect(setState.invoke).not.toHaveBeenCalled();
      expect(mockMessage.error).toHaveBeenCalledExactlyOnceWith("common.failed: Unknown agent_id 'builtin-aelix'");
    });

    it.each([
      ['Aelix', [aelix], 'builtin-aelix'],
      ['no agent when Aelix cannot run', [{ ...aelix, agent_status: 'offline' as const }], ''],
    ])('starts a new assistant with %s', async (_agent, assistants, agent) => {
      const editor = renderEditor({ assistants });
      await act(() => editor.current.handleCreate());
      expect(editor.current.editAgent).toBe(agent);
    });

    it.each([
      ['Aelix, with none of the values for Aion CLI, when Aion CLI has no model', [], 'builtin-aelix', 'auto'],
      ['the agent and the values of the original otherwise', [usable], 'aion', 'fixed'],
    ])('gives a copy of an official assistant %s', async (_case, providers, agent, mode) => {
      vi.mocked(listProviders.invoke).mockResolvedValue(providers as never);
      const editor = renderEditor();
      // An earlier form with Aelix must not get in the way.
      await act(() => editor.current.handleCreate());
      await act(() => editor.current.handleDuplicate(helper));
      expect(editor.current).toMatchObject({ editAgent: agent, defaultModelMode: mode, defaultPermissionMode: mode });
    });

    it('names the empty fields instead of saving, until the next form', async () => {
      const editor = renderEditor({ assistants: [] });
      await act(() => editor.current.handleCreate());
      expect(editor.current.missingFields).toEqual({ name: false, agent: false });
      act(() => editor.current.setEditName('  '));
      await act(() => editor.current.handleSave());
      expect(editor.current.missingFields).toEqual({ name: true, agent: true });
      expect(create.invoke).not.toHaveBeenCalled();
      expect(mockMessage.error).not.toHaveBeenCalled();

      await act(() => editor.current.handleCreate());
      expect(editor.current.missingFields).toEqual({ name: false, agent: false });
    });

    it('shows the reason when the Host refuses a new assistant, and keeps the form open', async () => {
      vi.mocked(create.invoke).mockRejectedValue(refusal('Id conflicts with built-in assistant'));
      const editor = renderEditor();
      await act(() => editor.current.handleCreate());
      act(() => editor.current.setEditName('Travel'));
      await act(() => editor.current.handleSave());
      expect(mockMessage.error).toHaveBeenCalledExactlyOnceWith(
        'common.saveFailed: Id conflicts with built-in assistant'
      );
      expect(editor.current).toMatchObject({ editVisible: true, editName: 'Travel' });
    });
  });
});
