/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IMcpServer } from '@/common/config/storage';
import { LayoutContext } from '@/renderer/hooks/context/LayoutContext';
import { ensureBackendMcpCatalog } from '@/renderer/hooks/mcp/catalog';

const {
  modelSelectionMock,
  agentSelectionMock,
  locationMock,
  guidInputMock,
  capturedGuidActionRowProps,
  capturedAssistantSelectionAreaProps,
  capturedGuidInputCardProps,
  capturedGuidSendDeps,
  resolveGuidAssistantDefaultsMock,
  sendMock,
  navigateMock,
} = vi.hoisted(() => ({
  modelSelectionMock: {
    modelList: [],
    isGoogleAuth: false,
    current_model: undefined,
    setCurrentModel: vi.fn(),
    resetCurrentModel: vi.fn(),
  },
  agentSelectionMock: {
    selectedAssistantId: 'bare-aionrs',
    selectedAssistant: {
      id: 'bare-aionrs',
      source: 'generated',
      name: 'Aion CLI',
      name_i18n: {},
      description_i18n: {},
      enabled: true,
      sort_order: 10,
      preset_agent_type: 'aionrs',
      enabled_skills: [],
      custom_skill_names: [],
      disabled_builtin_skills: [],
      context_i18n: {},
      prompts: [],
      prompts_i18n: {},
      models: [],
      agent_status: 'online',
      team_selectable: true,
      deletable: false,
    },
    assistants: [
      {
        id: 'bare-aionrs',
        source: 'generated',
        name: 'Aion CLI',
        name_i18n: {},
        description_i18n: {},
        enabled: true,
        sort_order: 10,
        preset_agent_type: 'aionrs',
        enabled_skills: [],
        custom_skill_names: [],
        disabled_builtin_skills: [],
        context_i18n: {},
        prompts: [],
        prompts_i18n: {},
        models: [],
        agent_status: 'online',
        team_selectable: true,
        deletable: false,
      },
    ],
    selectedAssistantBackend: 'aionrs',
    selectedAssistantAvailable: true,
    selectedMode: 'default',
    setSelectedMode: vi.fn(),
    selectedAcpModel: null,
    setSelectedAcpModel: vi.fn(),
    currentAcpCachedModelInfo: null,
    defaultAssistantId: 'bare-aionrs',
    setSelectedAssistantId: vi.fn(),
  },
  guidInputMock: {
    input: '',
    setInput: vi.fn(),
    files: [],
    setFiles: vi.fn(),
    dir: '',
    setDir: vi.fn(),
    loading: false,
    setLoading: vi.fn(),
    isInputFocused: false,
    isFileDragging: false,
    dragHandlers: {},
    onPaste: vi.fn(),
    handleTextareaFocus: vi.fn(),
    handleTextareaBlur: vi.fn(),
    handleFilesUploaded: vi.fn(),
    handleRemoveFile: vi.fn(),
  },
  locationMock: {
    state: null as unknown,
    key: 'guid-location',
    pathname: '/guid',
    search: '',
    hash: '',
  },
  capturedGuidActionRowProps: [] as Array<Record<string, unknown>>,
  capturedAssistantSelectionAreaProps: [] as Array<Record<string, unknown>>,
  capturedGuidInputCardProps: [] as Array<Record<string, unknown>>,
  capturedGuidSendDeps: [] as Array<Record<string, unknown>>,
  resolveGuidAssistantDefaultsMock: vi.fn(() => ({
    disabledBuiltinSkillIds: [],
    skillIds: [],
    mcpIds: [],
  })),
  sendMock: {
    handleSend: vi.fn(),
    sendMessageHandler: vi.fn(),
    isButtonDisabled: false,
  },
  navigateMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string; [key: string]: unknown }) => options?.defaultValue || key,
    i18n: { language: 'en-US' },
  }),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => navigateMock,
  useLocation: () => locationMock,
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    fs: {
      listAvailableSkills: { invoke: vi.fn().mockResolvedValue([]) },
    },
  },
}));

vi.mock('@/renderer/hooks/mcp/catalog', () => ({
  ensureBackendMcpCatalog: vi.fn().mockResolvedValue({ allServers: [] }),
}));

vi.mock('@/renderer/hooks/chat/useInputFocusRing', () => ({
  useInputFocusRing: () => ({
    activeBorderColor: '#000',
    inactiveBorderColor: '#ccc',
    activeShadow: 'none',
  }),
}));

vi.mock('@/renderer/pages/guid/hooks/useGuidModelSelection', () => ({
  useGuidModelSelection: () => modelSelectionMock,
}));

const useGuidAssistantSelectionMock = vi.fn(() => agentSelectionMock);

vi.mock('@/renderer/pages/guid/hooks/useGuidAssistantSelection', () => ({
  useGuidAssistantSelection: (...args: unknown[]) => useGuidAssistantSelectionMock(...args),
  resolveAssistantSelectionKey: vi.fn(),
  pickDefaultAssistantSelectionKey: vi.fn(),
}));

// What the real selection reads, for the tests that run the page together with it.
const sources = vi.hoisted(() => ({ assistants: [] as unknown[], agents: [] as unknown[] }));
vi.mock('@/renderer/pages/guid/hooks/useCustomAgentsLoader', () => ({
  useCustomAgentsLoader: () => ({ assistants: sources.assistants }),
}));
vi.mock('@/renderer/hooks/agent/useManagedAgents', () => ({ useManagedAgentRuntimeCatalog: () => sources.agents }));

vi.mock('@/renderer/pages/guid/hooks/useGuidInput', () => ({
  useGuidInput: () => guidInputMock,
}));

vi.mock('@/renderer/pages/guid/hooks/useGuidSend', () => ({
  useGuidSend: (deps: Record<string, unknown>) => {
    capturedGuidSendDeps.push(deps);
    return sendMock;
  },
}));

vi.mock('@/renderer/pages/guid/hooks/useTypewriterPlaceholder', () => ({
  useTypewriterPlaceholder: () => '',
}));

vi.mock('@/renderer/pages/guid/components/AssistantSelectionArea', () => ({
  default: (props: Record<string, unknown>) => {
    capturedAssistantSelectionAreaProps.push(props);
    return <div data-testid='assistant-selection-area' />;
  },
}));

vi.mock('@/renderer/pages/guid/components/GuidActionRow', () => ({
  default: (props: Record<string, unknown>) => {
    capturedGuidActionRowProps.push(props);
    return <div data-testid='guid-action-row' />;
  },
}));

vi.mock('@/renderer/pages/guid/components/GuidInputCard', () => ({
  default: (props: Record<string, unknown>) => {
    capturedGuidInputCardProps.push(props);
    return <div data-testid='guid-input-card'>{props.actionRow as React.ReactNode}</div>;
  },
}));

vi.mock('@/renderer/pages/guid/components/GuidModelSelector', () => ({
  default: () => <div data-testid='guid-model-selector' />,
}));

vi.mock('@/renderer/pages/guid/components/QuickActionButtons', () => ({
  default: () => <div data-testid='guid-quick-actions' />,
}));

vi.mock('@/renderer/components/settings/SettingsModal/contents/FeedbackReportModal', () => ({
  default: () => null,
}));

vi.mock('@/renderer/components/chat/SpeechInputButton', () => ({
  default: () => null,
}));

vi.mock('@/renderer/hooks/system/useLiveTranscriptInsertion', () => ({
  useLiveTranscriptInsertion: () => ({ handleLiveTranscript: vi.fn() }),
}));

vi.mock('@/renderer/hooks/system/useSpeechInput', () => ({
  appendSpeechTranscript: (prev: string, next: string) => `${prev}${next}`,
}));

vi.mock('@/renderer/utils/platform', () => ({
  openExternalUrl: vi.fn(),
  resolveExtensionAssetUrl: vi.fn(),
  resolveBackendAssetUrl: vi.fn((path: string) => path),
}));

vi.mock('@/renderer/pages/guid/utils/assistantDefaults', () => ({
  resolveGuidAssistantDefaults: (...args: unknown[]) => resolveGuidAssistantDefaultsMock(...args),
}));

const swrMock = vi.hoisted(() => ({
  useSWRMock: vi.fn(),
}));

const assistantDetailFixture = {
  prompts: {
    recommended: [],
    recommended_i18n: {
      'en-US': [
        'Create a three-page financial dashboard with profit, revenue mix, and conditional formatting highlights',
      ],
    },
  },
  defaults: {
    model: { mode: 'auto' },
    permission: { mode: 'auto' },
    skills: { mode: 'auto', value: [] },
    mcps: { mode: 'auto', value: [] },
  },
  preferences: {
    last_model_id: null,
    last_permission_value: null,
    last_skill_ids: [],
    last_disabled_builtin_skill_ids: [],
    last_mcp_ids: [],
  },
};

vi.mock('swr', async () => {
  const actual = await vi.importActual<typeof import('swr')>('swr');
  return {
    ...actual,
    default: swrMock.useSWRMock,
    mutate: vi.fn(),
  };
});

const takeWaitingDraftMock = vi.hoisted(() => vi.fn());
vi.mock('@/renderer/pages/guid/utils/waitingDraft', () => ({
  takeWaitingDraft: takeWaitingDraftMock,
  keepDraftOnClose: () => () => {},
}));

import GuidPage from '@/renderer/pages/guid/GuidPage';

const guidInputCardProps = {
  input: 'Existing Guid draft\nCreate with /cron in AionUi',
  onInputChange: vi.fn(),
  onKeyDown: vi.fn(),
  onPaste: vi.fn(),
  onFocus: vi.fn(),
  onBlur: vi.fn(),
  placeholder: 'Message',
  isInputActive: false,
  isFileDragging: false,
  activeBorderColor: 'var(--color-primary-6)',
  inactiveBorderColor: 'var(--color-border-2)',
  activeShadow: 'none',
  dragHandlers: {},
  files: [],
  onRemoveFile: vi.fn(),
  actionRow: null,
  workspaceDir: '',
  onSelectWorkspace: vi.fn(),
  onClearWorkspace: vi.fn(),
};

describe('GuidPage', () => {
  beforeEach(() => {
    locationMock.state = null;
    locationMock.key = 'guid-location';
    navigateMock.mockReset();
    swrMock.useSWRMock.mockReturnValue({ data: null });
    capturedGuidActionRowProps.length = 0;
    capturedAssistantSelectionAreaProps.length = 0;
    capturedGuidInputCardProps.length = 0;
    capturedGuidSendDeps.length = 0;
    useGuidAssistantSelectionMock.mockClear();
    resolveGuidAssistantDefaultsMock.mockReturnValue({
      disabledBuiltinSkillIds: [],
      skillIds: [],
      mcpIds: [],
    });
    modelSelectionMock.modelList = [];
    modelSelectionMock.setCurrentModel.mockReset();
    modelSelectionMock.resetCurrentModel.mockReset();
    agentSelectionMock.currentAgentModeOptions = [];
    agentSelectionMock.currentAcpCachedModelInfo = null;
    agentSelectionMock.selectedAssistantBackend = 'aionrs';
    agentSelectionMock.setSelectedAcpModel.mockReset();
    agentSelectionMock.setSelectedMode.mockReset();
    agentSelectionMock.assistants = [
      {
        id: 'bare-aionrs',
        source: 'generated',
        name: 'Aion CLI',
        name_i18n: {},
        description_i18n: {},
        enabled: true,
        sort_order: 10,
        preset_agent_type: 'aionrs',
        enabled_skills: [],
        custom_skill_names: [],
        disabled_builtin_skills: [],
        context_i18n: {},
        prompts: [],
        prompts_i18n: {},
        models: [],
        agent_status: 'online',
        team_selectable: true,
        deletable: false,
      },
    ];
  });

  describe('with an assistant that follows an Aelix profile', () => {
    const P = 'settings.aelixNative.assistantProfile';
    const ref = { name: 'reviewer', scope: 'user', revision: `sha256:${'1'.repeat(64)}` };
    const listed = (revision: string) => [{ ref: { ...ref, revision }, description: '' }];
    const { selectedAssistantId, selectedAssistant } = agentSelectionMock;

    const openWithProfiles = (profiles: unknown) => {
      swrMock.useSWRMock.mockImplementation((key: string | null) => ({
        data: key === 'studio.aelixProfiles' ? profiles : null,
      }));
      agentSelectionMock.selectedAssistantId = 'assistant-reviewer';
      agentSelectionMock.selectedAssistant = Object.assign({}, selectedAssistant, {
        id: 'assistant-reviewer',
        source: 'user',
        agent_id: 'builtin-aelix',
        aelix_profile: ref,
      });
      render(<GuidPage />);
    };

    afterEach(() => {
      Object.assign(agentSelectionMock, { selectedAssistantId, selectedAssistant });
      swrMock.useSWRMock.mockReset();
    });

    it.each([
      ['changed', listed(`sha256:${'2'.repeat(64)}`)],
      ['missing', []],
    ])('holds Send, says that the profile is %s and leads to the assistant', (state, profiles) => {
      openWithProfiles(profiles);
      const reason = `${P}.${state}`;
      expect(screen.getByTestId('guid-assistant-profile-notice')).toHaveTextContent(reason);
      expect(capturedGuidSendDeps.at(-1)).toMatchObject({ profileHint: reason });
      expect(capturedGuidActionRowProps.at(-1)).toMatchObject({ sendDisabledHint: reason });

      fireEvent.click(screen.getByTestId('guid-open-assistant'));
      expect(navigateMock).toHaveBeenCalledWith('/assistants', {
        state: { openAssistantEditor: true, openAssistantId: 'assistant-reviewer' },
      });
    });

    it.each([
      ['is unchanged', listed(ref.revision)],
      ['cannot be compared, which the runtime then does', null],
    ])('starts builtin Aelix with the model of the profile while it %s', (_case, profiles) => {
      openWithProfiles(profiles);
      expect(screen.queryByTestId('guid-assistant-profile-notice')).not.toBeInTheDocument();
      expect(capturedGuidSendDeps.at(-1)).toMatchObject({ profileHint: undefined, selectedBuiltinAelix: true });
      expect(capturedGuidActionRowProps.at(-1)).toMatchObject({ unpickedModelLabel: `${P}.fromProfile` });
    });
  });

  it.each([
    ['a plain visit takes the waiting text with its folder', null, 'waiting', '/folder'],
    ['a prefilled text comes without the folder of the waiting one', { prefillPrompt: 'prefilled' }, 'prefilled', ''],
  ])('%s', (_case, state, text, folder) => {
    takeWaitingDraftMock.mockReturnValue({ input: 'waiting', files: [], dir: '/folder' });
    locationMock.state = state;
    guidInputMock.setInput.mockClear();
    guidInputMock.setDir.mockClear();
    render(<GuidPage />);
    expect(guidInputMock.setInput).toHaveBeenLastCalledWith(text);
    expect(guidInputMock.setDir).toHaveBeenLastCalledWith(folder);
    takeWaitingDraftMock.mockReturnValue(undefined);
  });

  describe('with an assistant on Aion CLI', () => {
    const { selectedAssistantId, selectedAssistant } = agentSelectionMock;
    const onAionCli = { ...selectedAssistant, agent_id: 'aion', agent: { type: 'aionrs', source: 'internal' } };
    const helper = { ...onAionCli, id: 'ppt-creator', source: 'builtin' };
    const aelix = { ...selectedAssistant, id: 'bare:builtin-aelix', agent_id: 'builtin-aelix' };
    const provider = { id: 'one', name: 'One', platform: 'custom', models: ['fast'] };

    const open = (assistant: typeof helper, others: unknown[], providers: unknown) => {
      const lists: Record<string, unknown> = { 'assistants.list': [assistant, ...others], providers };
      swrMock.useSWRMock.mockImplementation((key: string | null) => ({ data: (key && lists[key]) ?? null }));
      agentSelectionMock.selectedAssistantId = assistant.id;
      agentSelectionMock.selectedAssistant = assistant;
      render(<GuidPage />);
    };

    afterEach(() => {
      Object.assign(agentSelectionMock, { selectedAssistantId, selectedAssistant });
      swrMock.useSWRMock.mockReset();
    });

    it.each(['builtin', 'user'])(
      'holds Send while Aion CLI has no model, and leads a %s assistant to its agent',
      (source) => {
        open({ ...helper, source }, [aelix], []);
        const reason = 'guid.assistantWithoutModel';
        expect(screen.getByTestId('guid-assistant-profile-notice')).toHaveTextContent(reason);
        // `useGuidSend` keeps the text of a message that it holds back for a hint.
        expect(capturedGuidSendDeps.at(-1)).toMatchObject({ profileHint: reason });
        fireEvent.click(screen.getByTestId('guid-open-assistant'));
        expect(navigateMock).toHaveBeenCalledWith('/assistants', {
          state: { openAssistantEditor: true, openAssistantId: 'ppt-creator' },
        });
      }
    );

    it.each<[string, typeof helper, unknown[], unknown]>([
      ['a usable model', helper, [aelix], [provider]],
      ['models that are not read yet', helper, [aelix], null],
      ['an Aelix that cannot run', helper, [{ ...aelix, agent_status: 'missing' }], []],
      ['the entry of Aion CLI itself, whose agent is fixed', { ...onAionCli, source: 'generated' }, [aelix], []],
    ])('holds nothing back with %s', (_case, assistant, others, providers) => {
      open(assistant, others, providers);
      expect(screen.queryByTestId('guid-assistant-profile-notice')).not.toBeInTheDocument();
      expect(capturedGuidSendDeps.at(-1)).toMatchObject({ profileHint: undefined });
    });
  });

  it('keeps the existing replace contract for ordinary Guid prefills', () => {
    locationMock.state = { prefillPrompt: 'Replace with this prompt' };
    guidInputMock.setInput.mockClear();
    guidInputMock.setFiles.mockClear();
    guidInputMock.setDir.mockClear();

    render(<GuidPage />);

    expect(guidInputMock.setInput).toHaveBeenCalledWith('Replace with this prompt');
    expect(guidInputMock.setFiles).toHaveBeenCalledWith([]);
    expect(guidInputMock.setDir).toHaveBeenCalledWith('');
    expect(capturedGuidInputCardProps.at(-1)?.focusRequestKey).toBeUndefined();
  });

  it('keeps replacing attachments supplied by an ordinary Guid prefill', () => {
    locationMock.state = {
      prefillPrompt: 'Replace prompt and attachments',
      prefillFiles: ['/tmp/one.png', '/tmp/two.png'],
    };
    guidInputMock.setFiles.mockClear();

    render(<GuidPage />);

    // Prefill attachments carry no source tag → seeded as `upload` refs.
    expect(guidInputMock.setFiles).toHaveBeenCalledWith([
      { kind: 'upload', path: '/tmp/one.png' },
      { kind: 'upload', path: '/tmp/two.png' },
    ]);
  });

  it('appends a draft-preserving prefill without clearing attachments or workspace', () => {
    locationMock.state = {
      prefillPrompt: 'Create with /cron in AionUi',
      preservePrefillDraft: true,
      focusPrefill: true,
      returnTo: 'conversation-sidebar',
    };
    guidInputMock.setInput.mockClear();
    guidInputMock.setFiles.mockClear();
    guidInputMock.setDir.mockClear();

    const { rerender, unmount } = render(<GuidPage />);

    const inputUpdater = guidInputMock.setInput.mock.calls[0]?.[0];
    expect(inputUpdater).toBeTypeOf('function');
    expect(inputUpdater('Existing Guid draft')).toBe('Existing Guid draft\nCreate with /cron in AionUi');
    expect(guidInputMock.setFiles).not.toHaveBeenCalled();
    expect(guidInputMock.setDir).not.toHaveBeenCalled();
    expect(capturedGuidInputCardProps.at(-1)?.focusRequestKey).toBe('guid-location');
    expect(navigateMock).toHaveBeenCalledWith('/guid', {
      replace: true,
      state: { returnTo: 'conversation-sidebar' },
    });

    locationMock.state = { returnTo: 'conversation-sidebar' };
    locationMock.key = 'guid-location-replaced';
    rerender(<GuidPage />);
    expect(guidInputMock.setInput).toHaveBeenCalledOnce();
    expect(guidInputMock.setDir).not.toHaveBeenCalled();

    unmount();
    guidInputMock.setInput.mockClear();
    render(<GuidPage />);
    expect(guidInputMock.setInput).toHaveBeenCalledWith('');
    expect(guidInputMock.setInput.mock.calls.some(([value]) => typeof value === 'function')).toBe(false);
  });

  it('removes a consumed preserved prefill even when no other navigation state remains', () => {
    locationMock.state = {
      prefillPrompt: 'Create with /cron in AionUi',
      preservePrefillDraft: true,
      focusPrefill: true,
    };

    render(<GuidPage />);

    expect(navigateMock).toHaveBeenCalledWith('/guid', { replace: true, state: null });
  });

  it('keeps a generic conversation heading and omits assistant-detail chrome on the home page', () => {
    render(<GuidPage />);

    expect(screen.queryByLabelText('common.back')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Assistant Details')).not.toBeInTheDocument();
    expect(screen.getByText('conversation.welcome.title')).toBeInTheDocument();
    expect(screen.getByTestId('assistant-selection-area')).toBeInTheDocument();
    const latestAssistantSelectionAreaProps = capturedAssistantSelectionAreaProps.at(-1);
    const latestGuidActionRowProps = capturedGuidActionRowProps.at(-1);
    const latestGuidInputCardProps = capturedGuidInputCardProps.at(-1);

    expect(capturedAssistantSelectionAreaProps.length).toBeGreaterThan(0);
    expect(latestAssistantSelectionAreaProps).not.toHaveProperty('is_presetAgent');
    expect(latestAssistantSelectionAreaProps).not.toHaveProperty('selectedAgentInfo');
    expect(capturedGuidActionRowProps.length).toBeGreaterThan(0);
    expect(latestGuidActionRowProps).not.toHaveProperty('hidePresetTag');
    expect(latestGuidActionRowProps).not.toHaveProperty('is_presetAgent');
    expect(latestGuidActionRowProps).not.toHaveProperty('selectedAgent');
    expect(latestGuidActionRowProps).not.toHaveProperty('selectedAgentInfo');
    expect(latestGuidActionRowProps).not.toHaveProperty('onClosePresetTag');
    expect(capturedGuidInputCardProps.length).toBeGreaterThan(0);
    expect(latestGuidInputCardProps).not.toHaveProperty('mentionOpen');
    expect(latestGuidInputCardProps).not.toHaveProperty('mentionSelectorBadge');
    expect(latestGuidInputCardProps).not.toHaveProperty('mentionDropdown');
  });

  it('ignores legacy selectedAgentKey navigation state when preselecting an assistant', () => {
    locationMock.state = {
      selectedAgentKey: 'bare:claude',
    };

    render(<GuidPage />);

    expect(useGuidAssistantSelectionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        preselectAssistantId: undefined,
      })
    );
  });

  it('renders example prompts with wrapping text for long assistant suggestions', () => {
    agentSelectionMock.assistants = [
      {
        id: 'bare-aionrs',
        source: 'generated',
        name: 'Aion CLI',
        name_i18n: {},
        description_i18n: {},
        enabled: true,
        sort_order: 10,
        preset_agent_type: 'aionrs',
        enabled_skills: [],
        custom_skill_names: [],
        disabled_builtin_skills: [],
        context_i18n: {},
        prompts: [],
        prompts_i18n: {
          'en-US': [
            'Create a three-page financial dashboard with profit, revenue mix, and conditional formatting highlights',
          ],
        },
        models: [],
        agent_status: 'online',
        team_selectable: true,
        deletable: false,
      },
    ];

    swrMock.useSWRMock.mockImplementation((key: string | null) => {
      if (key?.startsWith('guid.assistant.detail.')) {
        return {
          data: assistantDetailFixture,
        };
      }
      return { data: null };
    });

    render(<GuidPage />);

    const promptButton = screen.getByRole('button', {
      name: /Create a three-page financial dashboard with profit/i,
    });

    expect(promptButton.className).toContain('!whitespace-normal');
    expect(promptButton.className).toContain('!break-words');
  });

  it('falls back to default instruction prompts when the selected assistant has no recommendations', () => {
    render(<GuidPage />);

    expect(screen.getByRole('button', { name: 'guid.defaultPrompts.understand' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'guid.defaultPrompts.cleanup' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'guid.defaultPrompts.create' })).toBeInTheDocument();
  });

  it('does not seed skill defaults from the assistant list while detail is loading', async () => {
    agentSelectionMock.assistants = [
      {
        id: 'bare-aionrs',
        source: 'generated',
        name: 'Aion CLI',
        name_i18n: {},
        description_i18n: {},
        enabled: true,
        sort_order: 10,
        preset_agent_type: 'aionrs',
        enabled_skills: ['stale-list-skill'],
        custom_skill_names: [],
        disabled_builtin_skills: ['stale-disabled-builtin'],
        context_i18n: {},
        prompts: [],
        prompts_i18n: {},
        models: [],
        agent_status: 'online',
        team_selectable: true,
        deletable: false,
      },
    ];
    swrMock.useSWRMock.mockReturnValue({ data: null });

    render(<GuidPage />);

    await vi.waitFor(() => {
      const latestDeps = capturedGuidSendDeps.at(-1);
      expect(latestDeps).toMatchObject({
        guidEnabledSkills: undefined,
        guidDisabledBuiltinSkills: undefined,
      });
    });
  });

  it('applies an aionrs assistant default model after provider models load', async () => {
    swrMock.useSWRMock.mockReturnValue({ data: assistantDetailFixture });
    resolveGuidAssistantDefaultsMock.mockReturnValue({
      modelId: 'gpt-4.1',
      disabledBuiltinSkillIds: [],
      skillIds: [],
      mcpIds: [],
    });

    const { rerender } = render(<GuidPage />);

    expect(modelSelectionMock.setCurrentModel).not.toHaveBeenCalled();

    modelSelectionMock.modelList = [
      {
        id: 'provider-openai',
        name: 'OpenAI',
        models: ['gpt-4.1'],
        use_model: 'gpt-4o',
        enabled: true,
      },
    ];

    rerender(<GuidPage />);

    await vi.waitFor(() => {
      expect(modelSelectionMock.setCurrentModel).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'provider-openai',
          use_model: 'gpt-4.1',
        }),
        { persistPreference: false }
      );
    });
  });

  it.each([
    ['the saved model in the catalog', 'fixture/two', ['fixture/one', 'fixture/two'], 'fixture/two'],
    ['nothing for a saved model that is gone from the catalog', 'fixture/two', ['fixture/one'], null],
    ['nothing before the catalog loads', 'fixture/two', null, null],
    ['the model of the settings while none is saved', undefined, ['fixture/one', 'fixture/two'], 'fixture/one'],
  ])('takes %s for builtin Aelix', async (_case, saved, catalog, expected) => {
    const original = {
      id: agentSelectionMock.selectedAssistantId,
      assistant: agentSelectionMock.selectedAssistant,
    };
    agentSelectionMock.selectedAssistantId = 'bare:builtin-aelix';
    agentSelectionMock.selectedAssistant = {
      ...original.assistant,
      id: 'bare:builtin-aelix',
      agent_id: 'builtin-aelix',
      source: 'generated',
    };
    agentSelectionMock.selectedAssistantBackend = 'aelix';
    Object.assign(agentSelectionMock, { startModelId: 'fixture/one' });
    agentSelectionMock.currentAcpCachedModelInfo = catalog && {
      current_model_id: catalog[0],
      current_model_label: catalog[0],
      available_models: catalog.map((id) => ({ id, label: id })),
    };
    swrMock.useSWRMock.mockReturnValue({ data: assistantDetailFixture });
    resolveGuidAssistantDefaultsMock.mockReturnValue({
      modelId: saved,
      disabledBuiltinSkillIds: [],
      skillIds: [],
      mcpIds: [],
    });
    try {
      render(<GuidPage />);
      await vi.waitFor(() =>
        expect(agentSelectionMock.setSelectedAcpModel).toHaveBeenCalledWith(expected, { persistPreference: false })
      );
      // A saved model that cannot be used is not replaced by another one.
      if (!expected) {
        for (const other of ['fixture/one', 'fixture/two'])
          expect(agentSelectionMock.setSelectedAcpModel).not.toHaveBeenCalledWith(other, expect.anything());
      }
    } finally {
      Object.assign(agentSelectionMock, { startModelId: undefined });
      agentSelectionMock.selectedAssistantId = original.id;
      agentSelectionMock.selectedAssistant = original.assistant;
    }
  });

  it('does not reapply assistant default model over a guid-page model selection', async () => {
    swrMock.useSWRMock.mockReturnValue({ data: assistantDetailFixture });
    resolveGuidAssistantDefaultsMock.mockReturnValue({
      modelId: 'default',
      disabledBuiltinSkillIds: [],
      skillIds: [],
      mcpIds: [],
    });
    agentSelectionMock.selectedAssistantBackend = 'claude';
    agentSelectionMock.currentAcpCachedModelInfo = {
      current_model_id: 'default',
      current_model_label: 'Default',
      available_models: [
        { id: 'default', label: 'Default' },
        { id: 'global.anthropic.claude-opus-4-8', label: 'Opus 4.8' },
      ],
    };

    const { rerender } = render(<GuidPage />);

    await vi.waitFor(() => {
      expect(agentSelectionMock.setSelectedAcpModel).toHaveBeenCalledWith('default', { persistPreference: false });
    });
    agentSelectionMock.setSelectedAcpModel.mockClear();

    const latestActionRowProps = capturedGuidActionRowProps.at(-1);
    const modelSelectorNode = latestActionRowProps?.modelSelectorNode as React.ReactElement<{
      setSelectedAcpModel: (model: string) => void;
    }>;
    const setSelectedAcpModel = modelSelectorNode.props.setSelectedAcpModel;
    setSelectedAcpModel('global.anthropic.claude-opus-4-8');

    expect(agentSelectionMock.setSelectedAcpModel).toHaveBeenCalledWith('global.anthropic.claude-opus-4-8', {
      persistPreference: false,
      explicit: true,
    });
    agentSelectionMock.setSelectedAcpModel.mockClear();

    agentSelectionMock.currentAcpCachedModelInfo = {
      current_model_id: 'default',
      current_model_label: 'Default',
      available_models: [
        { id: 'default', label: 'Default' },
        { id: 'global.anthropic.claude-opus-4-8', label: 'Opus 4.8' },
        { id: 'global.anthropic.claude-sonnet-4-8', label: 'Sonnet 4.8' },
      ],
    };
    rerender(<GuidPage />);

    expect(agentSelectionMock.setSelectedAcpModel).not.toHaveBeenCalledWith('default', {
      persistPreference: false,
    });
  });

  it('sends on Enter with empty input (empty-input start), matching the button', () => {
    guidInputMock.input = '';
    sendMock.isButtonDisabled = false;
    sendMock.sendMessageHandler.mockClear();

    render(<GuidPage />);

    const onKeyDown = capturedGuidInputCardProps.at(-1)?.onKeyDown as (event: unknown) => void;
    const preventDefault = vi.fn();
    onKeyDown({ key: 'Enter', shiftKey: false, preventDefault });

    expect(preventDefault).toHaveBeenCalled();
    expect(sendMock.sendMessageHandler).toHaveBeenCalledTimes(1);
  });

  it('lets the send handler answer Enter while the button is disabled, so that it can say why', () => {
    guidInputMock.input = '';
    sendMock.isButtonDisabled = true;
    sendMock.sendMessageHandler.mockClear();

    render(<GuidPage />);

    const onKeyDown = capturedGuidInputCardProps.at(-1)?.onKeyDown as (event: unknown) => void;
    onKeyDown({ key: 'Enter', shiftKey: false, preventDefault: vi.fn() });

    expect(sendMock.sendMessageHandler).toHaveBeenCalledOnce();

    // Restore shared mock state for later tests.
    sendMock.isButtonDisabled = false;
  });
});

describe('the permission of a new chat', () => {
  type Permission = { mode: string; value?: string };
  const SELECTION = '@/renderer/pages/guid/hooks/useGuidAssistantSelection';
  const DEFAULTS = '@/renderer/pages/guid/utils/assistantDefaults';
  let permission: Permission;
  let remembered: string | null;
  let hasDetail: boolean;

  /** The modes of the agents, as they list them. */
  const LISTS: Record<string, Array<[id: string, name: string]>> = {
    'Codex CLI': [
      ['read-only', 'Read Only'],
      ['auto', 'Default'],
      ['full-access', 'Full Access'],
    ],
    'Qwen Code': [
      ['plan', 'Plan'],
      ['default', 'Default'],
      ['auto-edit', 'Auto Edit'],
      ['auto', 'Auto'],
      ['yolo', 'YOLO'],
    ],
    'Gemini CLI': [
      ['default', 'Default'],
      ['autoEdit', 'Auto Edit'],
      ['yolo', 'YOLO'],
      ['plan', 'Plan'],
    ],
    'Claude Code': [
      ['default', 'Default'],
      ['acceptEdits', 'Accept Edits'],
      ['plan', 'Plan Mode'],
      ['bypassPermissions', 'Bypass Permissions'],
    ],
    OpenCode: [
      ['build', 'build'],
      ['plan', 'plan'],
    ],
  };
  /** A session of the agent, in any chat or Team, has ended up in this mode. The catalog is read anew after it. */
  const lastSession = (current_mode_id: string, modes = ['default', 'yolo'].map((id) => [id, id])) => {
    const available_modes = modes.map(([id, name]) => ({ id, name }));
    sources.agents = [{ id: 'agent', backend: 'aelix', available_modes: { current_mode_id, available_modes } }];
  };
  const open = async () => {
    const page = render(<GuidPage />);
    await waitFor(() => expect(capturedGuidActionRowProps.at(-1)?.dynamicModes).not.toHaveLength(0));
    const refresh = async () => {
      page.rerender(<GuidPage />);
      await new Promise((resolve) => setTimeout(resolve, 5));
    };
    await refresh();
    return { ...page, refresh };
  };
  /** What the page shows and, always the same, what it sends. */
  const shown = () => {
    const mode = capturedGuidActionRowProps.at(-1)?.selectedMode;
    expect(capturedGuidSendDeps.at(-1)?.selectedMode).toBe(mode);
    return mode;
  };
  const pick = (mode: string) =>
    act(() => (capturedGuidActionRowProps.at(-1)!.onModeSelect as (mode: string) => void)(mode));

  beforeEach(async () => {
    const selection = await vi.importActual<Record<string, () => typeof agentSelectionMock>>(SELECTION);
    const defaults = await vi.importActual<Record<string, typeof resolveGuidAssistantDefaultsMock>>(DEFAULTS);
    useGuidAssistantSelectionMock.mockImplementation(selection.useGuidAssistantSelection);
    resolveGuidAssistantDefaultsMock.mockImplementation(defaults.resolveGuidAssistantDefaults);
    permission = { mode: 'auto' };
    remembered = 'default';
    hasDetail = true;
    swrMock.useSWRMock.mockImplementation((key: unknown) => {
      if (!hasDetail || typeof key !== 'string' || !key.startsWith('guid.assistant.detail')) return { data: undefined };
      const { defaults: fixture, preferences } = assistantDetailFixture;
      const detail = { ...assistantDetailFixture, defaults: { ...fixture, permission } };
      return { data: { ...detail, preferences: { ...preferences, last_permission_value: remembered } } };
    });
    sources.assistants = [
      { ...agentSelectionMock.assistants[0], id: 'mine', agent_id: 'agent', agent: { type: 'acp', source: 'builtin' } },
    ];
    lastSession('default');
    capturedGuidActionRowProps.length = 0;
    capturedGuidSendDeps.length = 0;
  });
  afterEach(() => {
    useGuidAssistantSelectionMock.mockImplementation(() => agentSelectionMock);
    resolveGuidAssistantDefaultsMock.mockReset();
    swrMock.useSWRMock.mockReset();
  });

  it.each<[string, Permission, string | null, string, string]>([
    ['the remembered one', { mode: 'auto' }, 'default', 'yolo', 'default'],
    ['the remembered one, also when it is full auto', { mode: 'auto' }, 'yolo', 'default', 'yolo'],
    ['the fixed one of the assistant', { mode: 'fixed', value: 'yolo' }, 'default', 'default', 'yolo'],
    ['the own default of the agent when nothing is known', { mode: 'auto' }, null, 'yolo', 'default'],
  ])('is %s, whatever the last session of the agent used', async (_which, setting, stored, last, expected) => {
    permission = setting;
    remembered = stored;
    // The page is open while a Team member or another chat works in the other mode.
    lastSession(expected);
    const { refresh, unmount } = await open();
    expect(shown()).toBe(expected);
    lastSession(last);
    await refresh();
    expect(shown()).toBe(expected);
    // Somebody leaves the page and comes back.
    unmount();
    await open();
    expect(shown()).toBe(expected);
  });

  it.each([
    ['yolo', 'default'],
    ['default', 'yolo'],
  ])('is the one that was picked here over a remembered "%s", whatever arrives later', async (stored, picked) => {
    remembered = stored;
    const { refresh } = await open();
    pick(picked);
    expect(shown()).toBe(picked);
    lastSession(stored);
    await refresh();
    expect(shown()).toBe(picked);
    // A longer list of modes makes the page apply the defaults of the assistant again.
    lastSession(stored, LISTS['Gemini CLI']);
    await refresh();
    expect(shown()).toBe(picked);
  });

  it('is the one that was picked here before the settings of the assistant arrived', async () => {
    hasDetail = false;
    remembered = 'yolo';
    const { refresh } = await open();
    pick('default');
    lastSession('yolo');
    await refresh();
    hasDetail = true;
    await refresh();
    expect(shown()).toBe('default');
  });

  it('follows the remembered one when another client changes it', async () => {
    const { refresh } = await open();
    remembered = 'yolo';
    await refresh();
    expect(shown()).toBe('yolo');
  });

  it.each([
    ['Codex CLI', 'full-access', 'auto'],
    ['Qwen Code', 'yolo', 'default'],
    ['Gemini CLI', 'yolo', 'default'],
    ['Claude Code', 'bypassPermissions', 'default'],
    ['OpenCode', 'plan', 'build'],
  ])('is the own default of %s, neither its last nor simply its first mode', async (agent, last, ownDefault) => {
    remembered = null;
    lastSession(last, LISTS[agent]);
    const { unmount } = await open();
    expect(shown()).toBe(ownDefault);
    unmount();
    // The first chat starts before the list is known. What is remembered of it need not be in the list.
    remembered = 'default';
    sources.agents = [{ id: 'agent', backend: 'aelix' }];
    capturedGuidActionRowProps.length = 0;
    const page = render(<GuidPage />);
    expect(shown()).toBe('default');
    expect(capturedGuidActionRowProps.at(-1)?.dynamicModes).toHaveLength(0);
    lastSession(last, LISTS[agent]);
    page.rerender(<GuidPage />);
    await waitFor(() => expect(shown()).toBe(ownDefault));
  });

  it('goes back to the own default when the agent no longer offers it', async () => {
    remembered = 'yolo';
    const { refresh } = await open();
    expect(shown()).toBe('yolo');
    lastSession('full-access', LISTS['Codex CLI']);
    await refresh();
    expect(shown()).toBe('auto');
  });
});

describe('the servers of a new chat', () => {
  const servers = [
    { id: 'browser', name: 'aionui-browser', builtin: true },
    { id: 'image', name: 'aionui-image-generation', builtin: true },
    // Somebody's own server may have the same name.
    { id: 'own', name: 'aionui-browser', builtin: false },
  ] as IMcpServer[];
  const original = { id: agentSelectionMock.selectedAssistantId, assistant: agentSelectionMock.selectedAssistant };
  const choose = (agent_id: string) =>
    Object.assign(agentSelectionMock, { selectedAssistant: { ...original.assistant, agent_id } });
  const seen = () => {
    const row = capturedGuidActionRowProps.at(-1)!;
    const send = capturedGuidSendDeps.at(-1)!;
    return {
      listed: (row.mcpServers as IMcpServer[]).map(({ id }) => id),
      unusable: row.unusableMcpServerIds,
      shown: row.selectedMcpServerIds,
      sent: send.selectedMcpServerIds,
      sentByDefault: send.assistantDefaultMcpIds,
    };
  };

  beforeEach(() => {
    capturedGuidActionRowProps.length = 0;
    capturedGuidSendDeps.length = 0;
    vi.mocked(ensureBackendMcpCatalog).mockResolvedValue({ allServers: servers } as never);
    swrMock.useSWRMock.mockReturnValue({ data: assistantDetailFixture });
    const stored = { disabledBuiltinSkillIds: [], skillIds: [], mcpIds: ['browser', 'image', 'own'] };
    resolveGuidAssistantDefaultsMock.mockReturnValue(stored);
  });
  afterEach(() => {
    agentSelectionMock.selectedAssistant = original.assistant;
    vi.mocked(ensureBackendMcpCatalog).mockResolvedValue({ allServers: [] } as never);
  });

  it('leave out the built-in browser for Aelix, also when it is stored, and keep it for other agents', async () => {
    choose('builtin-aelix');
    const { rerender } = render(<GuidPage />);
    const usable = ['image', 'own'];
    await waitFor(() => expect(seen().unusable).toEqual(['browser']));
    await waitFor(() => expect(seen().shown).toEqual(usable));
    expect(seen()).toEqual({
      listed: ['browser', 'image', 'own'],
      unusable: ['browser'],
      shown: usable,
      sent: usable,
      sentByDefault: usable,
    });

    choose('agent-claude');
    rerender(<GuidPage />);
    const all = ['browser', 'image', 'own'];
    await waitFor(() =>
      expect(seen()).toEqual({ listed: all, unusable: [], shown: all, sent: all, sentByDefault: all })
    );
  });
});

describe('GuidInputCard prefill focus', () => {
  it('focuses a draft-preserving prefill on desktop', async () => {
    const { default: GuidInputCard } = await vi.importActual<
      typeof import('@/renderer/pages/guid/components/GuidInputCard')
    >('@/renderer/pages/guid/components/GuidInputCard');

    const originalDraft = 'Existing Guid draft';
    const { rerender } = render(
      <LayoutContext.Provider value={{ isMobile: false, siderCollapsed: false, setSiderCollapsed: vi.fn() }}>
        <GuidInputCard {...guidInputCardProps} input={originalDraft} focusRequestKey='desktop-prefill' />
      </LayoutContext.Provider>
    );

    const textarea = screen.getByTestId('guid-input');
    await waitFor(() => expect(textarea).toHaveFocus());
    expect((textarea as HTMLTextAreaElement).selectionStart).toBe(originalDraft.length);

    const outsideTarget = document.createElement('button');
    document.body.append(outsideTarget);
    outsideTarget.focus();
    rerender(
      <LayoutContext.Provider value={{ isMobile: false, siderCollapsed: false, setSiderCollapsed: vi.fn() }}>
        <GuidInputCard {...guidInputCardProps} focusRequestKey='desktop-prefill' />
      </LayoutContext.Provider>
    );
    await waitFor(() => expect(textarea).toHaveFocus());
    expect((textarea as HTMLTextAreaElement).selectionStart).toBe(guidInputCardProps.input.length);

    outsideTarget.focus();
    rerender(
      <LayoutContext.Provider value={{ isMobile: false, siderCollapsed: false, setSiderCollapsed: vi.fn() }}>
        <GuidInputCard {...guidInputCardProps} focusRequestKey='desktop-prefill' />
      </LayoutContext.Provider>
    );
    expect(outsideTarget).toHaveFocus();

    rerender(
      <LayoutContext.Provider value={{ isMobile: false, siderCollapsed: false, setSiderCollapsed: vi.fn() }}>
        <GuidInputCard {...guidInputCardProps} input={`${guidInputCardProps.input}!`} />
      </LayoutContext.Provider>
    );
    expect(outsideTarget).toHaveFocus();
    outsideTarget.remove();
  });

  it('does not force focus for a mobile prefill', async () => {
    const { default: GuidInputCard } = await vi.importActual<
      typeof import('@/renderer/pages/guid/components/GuidInputCard')
    >('@/renderer/pages/guid/components/GuidInputCard');

    render(
      <LayoutContext.Provider value={{ isMobile: true, siderCollapsed: false, setSiderCollapsed: vi.fn() }}>
        <GuidInputCard {...guidInputCardProps} focusRequestKey='mobile-prefill' />
      </LayoutContext.Provider>
    );

    expect(screen.getByTestId('guid-input')).not.toHaveFocus();
  });

  it('does not focus without an explicit request key', async () => {
    const { default: GuidInputCard } = await vi.importActual<
      typeof import('@/renderer/pages/guid/components/GuidInputCard')
    >('@/renderer/pages/guid/components/GuidInputCard');
    const outsideTarget = document.createElement('button');
    document.body.append(outsideTarget);
    outsideTarget.focus();

    render(
      <LayoutContext.Provider value={{ isMobile: false, siderCollapsed: false, setSiderCollapsed: vi.fn() }}>
        <GuidInputCard {...guidInputCardProps} />
      </LayoutContext.Provider>
    );

    expect(outsideTarget).toHaveFocus();
    outsideTarget.remove();
  });
});
