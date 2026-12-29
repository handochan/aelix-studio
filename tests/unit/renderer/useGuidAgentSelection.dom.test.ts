/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { SWRConfig, useSWRConfig } from 'swr';
import { NATIVE_AUTH_CATALOG_KEY } from '@/renderer/services/runtime/nativeAuth';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Assistant } from '@/common/types/agent/assistantTypes';
import { getOwnDefaultMode } from '@/renderer/utils/model/agentRuntimeCatalog';
import type { ManagedAgent } from '@/renderer/utils/model/agentTypes';
import {
  buildAgentRuntimeModeState,
  buildAgentRuntimeModelInfo,
  buildAgentRuntimeSlashCommands,
  buildAssistantModelInfo,
  resolveInitialAssistantModel,
  useGuidAssistantSelection,
} from '@/renderer/pages/guid/hooks/useGuidAssistantSelection';

let mockAssistants: Assistant[] = [];
let mockManagedAgents: ManagedAgent[] = [];

const { configGetMock, configSetMock, loadCatalogMock, recheckAelixMock } = vi.hoisted(() => ({
  configGetMock: vi.fn(),
  configSetMock: vi.fn(),
  loadCatalogMock: vi.fn(),
  recheckAelixMock: vi.fn(),
}));

vi.mock('@/renderer/services/runtime/aelixAvailability', () => ({
  recheckAelixAfterSessionFailure: recheckAelixMock,
}));

vi.mock('@/common/config/configService', () => ({
  configService: {
    get: configGetMock,
    set: configSetMock,
  },
}));

vi.mock('@/renderer/pages/guid/hooks/useCustomAgentsLoader', () => ({
  useCustomAgentsLoader: () => ({
    assistants: mockAssistants,
  }),
}));

vi.mock('@/renderer/hooks/agent/useManagedAgents', () => ({
  useManagedAgentRuntimeCatalog: () => mockManagedAgents,
}));

vi.mock('@/renderer/services/runtime/nativeAuth', async (original) => ({
  ...(await original<typeof import('@/renderer/services/runtime/nativeAuth')>()),
  loadNativeAuthCatalog: loadCatalogMock,
}));

const builtinAelix = () => ({
  ...assistantFixture({ id: 'bare:builtin-aelix', runtimeKey: 'aelix', source: 'generated', sortOrder: 0 }),
  agent_id: 'builtin-aelix',
});

describe('useGuidAssistantSelection', () => {
  beforeEach(() => {
    configGetMock.mockReturnValue(undefined);
    configSetMock.mockResolvedValue(undefined);
    loadCatalogMock.mockReset().mockResolvedValue(null);
    recheckAelixMock.mockReset().mockResolvedValue(false);
    mockManagedAgents = [];
    mockAssistants = [
      {
        id: 'assistant-claude',
        source: 'builtin',
        name: 'Claude Assistant',
        name_i18n: {},
        description_i18n: {},
        enabled: true,
        sort_order: 1,
        agent_id: 'agent-claude',
        agent: { type: 'acp', source: 'builtin', acp_backend: 'claude' },
        enabled_skills: [],
        custom_skill_names: [],
        disabled_builtin_skills: [],
        context_i18n: {},
        prompts: [],
        prompts_i18n: {},
        models: ['claude-opus', 'claude-sonnet'],
        agent_status: 'online',
        team_selectable: true,
        deletable: false,
      } satisfies Assistant,
    ];
  });

  it('starts another assistant of the same agent with the first mode, not with the one of the assistant before', async () => {
    const [claude] = mockAssistants;
    mockAssistants = [claude, { ...claude, id: 'assistant-other', sort_order: 2 }];
    const available_modes = ['default', 'bypassPermissions'].map((id) => ({ id, name: id }));
    mockManagedAgents = [
      {
        id: 'agent-claude',
        backend: 'claude',
        available_modes: { current_mode_id: 'bypassPermissions', available_modes },
      } as unknown as ManagedAgent,
    ];
    const { result } = renderHook(() => useGuidAssistantSelection({ resetAssistant: false }));
    await waitFor(() => expect(result.current.selectedAssistantId).toBe('assistant-claude'));
    // The page applies the fixed permission of the first assistant.
    act(() => result.current.setSelectedMode('bypassPermissions'));
    expect(result.current.selectedMode).toBe('bypassPermissions');
    act(() => result.current.setSelectedAssistantId('assistant-other'));
    expect(result.current.selectedAssistantId).toBe('assistant-other');
    expect(result.current.selectedMode).toBe('default');
  });

  it('derives availability and model info from assistant catalog data', async () => {
    const { result } = renderHook(() =>
      useGuidAssistantSelection({
        resetAssistant: false,
      })
    );

    await waitFor(() => {
      expect(result.current.selectedAssistantId).toBe('assistant-claude');
    });

    expect(result.current.selectedAssistantAvailable).toBe(true);
    expect(result.current.selectedAcpModel).toBe('claude-opus');
    expect(result.current.currentAcpCachedModelInfo).toEqual({
      current_model_id: 'claude-opus',
      current_model_label: 'claude-opus',
      available_models: [
        { id: 'claude-opus', label: 'claude-opus' },
        { id: 'claude-sonnet', label: 'claude-sonnet' },
      ],
    });
  });

  it.each(['missing', 'offline', 'disabled'] as const)(
    'rejects a %s saved, explicitly requested, or previously selected assistant',
    async (availability) => {
      const aelix = builtinAelix();
      const unavailable: Assistant =
        availability === 'disabled' ? { ...aelix, enabled: false } : { ...aelix, agent_status: availability };
      const fallback = mockAssistants[0];
      mockAssistants = [unavailable, fallback];
      configGetMock.mockReturnValue(aelix.id);
      const { result, rerender } = renderHook(({ resetAssistant }) => useGuidAssistantSelection({ resetAssistant }), {
        initialProps: { resetAssistant: true },
      });
      expect(result.current.selectedAssistantId).toBe(fallback.id);
      configSetMock.mockClear();
      act(() => result.current.setSelectedAssistantId(aelix.id));
      expect(configSetMock).not.toHaveBeenCalled();
      expect(result.current.selectedAssistantId).toBe(fallback.id);

      mockAssistants = [aelix, fallback];
      rerender({ resetAssistant: true });
      act(() => result.current.setSelectedAssistantId(aelix.id));
      expect(result.current.selectedAssistantId).toBe(aelix.id);
      mockAssistants = [unavailable, fallback];
      rerender({ resetAssistant: true });
      expect(result.current.selectedAssistantId).toBe(fallback.id);
    }
  );

  it('adds freshly configured helper models to the ACP catalog without replacing its extension model', async () => {
    const aelix = builtinAelix();
    mockAssistants = [aelix];
    loadCatalogMock.mockResolvedValue({
      providers: [{ id: 'fixture', name: 'Fixture', models: [{ id: 'helper', name: 'Helper', available: true }] }],
    });
    const { result, rerender } = renderHook(
      () => ({
        ...useGuidAssistantSelection({ resetAssistant: false }),
        mutateCatalog: useSWRConfig().mutate,
      }),
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(SWRConfig, { value: { provider: () => new Map() } }, children),
      }
    );
    await waitFor(() =>
      expect(result.current.currentAcpCachedModelInfo?.available_models.map(({ id }) => id)).toEqual(['fixture/helper'])
    );
    act(() => result.current.setSelectedAcpModel('fixture/helper', { explicit: true }));
    mockManagedAgents = [
      {
        id: aelix.agent_id,
        available_models: {
          current_model_id: 'extension/live',
          available_models: [
            { id: 'extension/live', label: 'Extension model' },
            { id: 'fixture/helper', label: 'Model A from ACP' },
          ],
        },
      } as ManagedAgent,
    ];
    rerender();
    await act(() =>
      result.current.mutateCatalog(
        NATIVE_AUTH_CATALOG_KEY,
        {
          providers: [
            {
              id: 'fixture',
              name: 'Fixture',
              models: [{ id: 'helper', name: 'Model A from helper', available: true }],
            },
            { id: 'provider-b', name: 'Provider B', models: [{ id: 'fresh', name: 'Model B', available: true }] },
          ],
        },
        { revalidate: false }
      )
    );
    expect(result.current.currentAcpCachedModelInfo?.available_models.map(({ id, label }) => ({ id, label }))).toEqual([
      { id: 'extension/live', label: 'Extension model' },
      { id: 'fixture/helper', label: 'Model A from ACP' },
      { id: 'provider-b/fresh', label: 'Model B' },
    ]);
    expect(result.current.selectedAcpModel).toBe('fixture/helper');
    act(() => result.current.setSelectedAcpModel('provider-b/fresh', { explicit: true }));
    expect(result.current.selectedAcpModel).toBe('provider-b/fresh');
  });

  describe('builtin Aelix model requirement', () => {
    const helperCatalog = {
      providers: [
        {
          id: 'fixture',
          name: 'Fixture',
          models: [
            { id: 'one', name: 'Loopback one', available: true },
            { id: 'two', name: 'Loopback two', available: true },
          ],
        },
      ],
    };
    const runtimeReporting = (current: string): ManagedAgent =>
      ({
        id: 'builtin-aelix',
        config_options: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            current_value: current,
            options: [{ value: 'fixture/one' }, { value: 'fixture/two' }],
          },
        ],
      }) as ManagedAgent;
    const renderSelection = () =>
      renderHook(() => useGuidAssistantSelection({ resetAssistant: false }), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(SWRConfig, { value: { provider: () => new Map() } }, children),
      });

    it.each([
      ['no provider is configured', { providers: [] }],
      [
        'no provider has a usable model',
        {
          providers: [
            { ...helperCatalog.providers[0], models: [{ id: 'one', name: 'Loopback one', available: false }] },
          ],
        },
      ],
      ['the helper catalog failed', null],
    ])('asks to add a model once loaded when %s', async (_case, catalog) => {
      mockAssistants = [builtinAelix()];
      let finish!: (value: unknown) => void;
      loadCatalogMock.mockReturnValue(new Promise((resolve) => (finish = resolve)));
      const { result } = renderSelection();
      await waitFor(() => expect(result.current.selectedAssistantId).toBe('bare:builtin-aelix'));
      // Still loading: not yet a dead end.
      expect(result.current.modelSelectionRequired).toBe(true);
      expect(result.current.modelSetupRequired).toBe(false);
      await act(async () => finish(catalog));
      await waitFor(() => expect(result.current.modelSetupRequired).toBe(true));
    });

    it('requires a pick on a fresh profile and clears once the user picks', async () => {
      mockAssistants = [builtinAelix()];
      loadCatalogMock.mockResolvedValue(helperCatalog);
      const { result } = renderSelection();
      await waitFor(() => expect(result.current.currentAcpCachedModelInfo?.available_models).toHaveLength(2));
      expect(result.current.modelSelectionRequired).toBe(true);
      expect(result.current.modelSetupRequired).toBe(false);
      act(() => result.current.setSelectedAcpModel('fixture/two', { explicit: true }));
      expect(result.current.modelSelectionRequired).toBe(false);
    });

    it('counts the saved last model New Chat applies as the pick', async () => {
      mockAssistants = [builtinAelix()];
      loadCatalogMock.mockResolvedValue(helperCatalog);
      const { result } = renderSelection();
      await waitFor(() => expect(result.current.currentAcpCachedModelInfo?.available_models).toHaveLength(2));
      // GuidPage applies the saved preference without marking it explicit.
      act(() => result.current.setSelectedAcpModel('fixture/two', { persistPreference: false }));
      expect(result.current.selectedAcpModel).toBe('fixture/two');
      expect(result.current.modelSelectionRequired).toBe(false);
    });

    it('requires a pick when the runtime reports an empty current model, not its first model', async () => {
      mockAssistants = [builtinAelix()];
      mockManagedAgents = [runtimeReporting('')];
      const { result } = renderSelection();
      await waitFor(() => expect(result.current.selectedAssistantId).toBe('bare:builtin-aelix'));
      // The display info still falls back to the first model; the requirement must not.
      expect(result.current.currentAcpCachedModelInfo?.current_model_id).toBe('fixture/one');
      expect(result.current.modelSelectionRequired).toBe(true);
    });

    describe('while no model is remembered', () => {
      const signedIn = (extra: object = {}) => ({
        defaultProvider: 'fixture',
        providers: [
          { ...helperCatalog.providers[0], configured: true, source: 'stored', defaultModel: 'two', ...extra },
        ],
      });
      const signedOut = () => ({
        ...signedIn({ configured: false, source: null }).providers[0],
        models: helperCatalog.providers[0].models.map((model) => ({ ...model, available: false })),
      });
      const onAelix = (extra: Partial<Assistant> = {}): Assistant => ({ ...builtinAelix(), ...extra });

      it.each([
        ['the plain one', onAelix()],
        ['an official one that the user moved there', onAelix({ id: 'ppt', source: 'builtin' })],
        ['an own one', onAelix({ id: 'mine', source: 'user', aelix_profile: null })],
      ])(
        'starts %s with the model that the settings show, not with that of the last session',
        async (_name, chosen) => {
          mockAssistants = [chosen];
          mockManagedAgents = [runtimeReporting('fixture/one')];
          loadCatalogMock.mockResolvedValue(signedIn());
          const { result } = renderSelection();
          await waitFor(() => expect(result.current.startModelId).toBe('fixture/two'));
          // What an earlier session used is no model of the next one: until one is set here, nothing is sent.
          expect(result.current.modelSelectionRequired).toBe(true);
          act(() => result.current.setSelectedAcpModel(result.current.startModelId, { persistPreference: false }));
          expect(result.current.modelSelectionRequired).toBe(false);
        }
      );

      it.each([
        ['the user is signed in nowhere', signedIn({ configured: false, source: null })],
        ['native has no default there', signedIn({ defaultModel: null })],
        ['the default cannot be used', signedIn({ models: [{ id: 'two', name: 'Loopback two', available: false }] })],
      ])('starts with none when %s', async (_case, catalog) => {
        mockAssistants = [onAelix()];
        loadCatalogMock.mockResolvedValue(catalog);
        const { result } = renderSelection();
        await waitFor(() => expect(result.current.selectedAssistantId).toBe('bare:builtin-aelix'));
        await act(async () => {});
        expect(result.current.startModelId).toBeNull();
        expect(result.current.modelSelectionRequired).toBe(true);
      });

      it.each([
        ['the helper is silent', 'fixture', null],
        // The helper gets neither extensions nor the login shell of the user, but the agent does. Its own default
        // would send the text to another provider than the one that native starts with.
        ['it ran on the provider of an extension', 'extension', signedIn()],
        ['its key stands only in the shell profile', 'fixture', { providers: [signedOut()], defaultProvider: null }],
        [
          'its key stands only in the shell profile and another one is stored',
          'fixture',
          { providers: [signedOut(), { ...signedIn().providers[0], id: 'other' }], defaultProvider: 'other' },
        ],
      ])('starts with the model of the last session when %s', async (_case, provider, catalog) => {
        mockAssistants = [onAelix()];
        const last = runtimeReporting(`${provider}/two`);
        last.config_options![0].options = [{ value: `${provider}/one` }, { value: `${provider}/two` }];
        mockManagedAgents = [last];
        loadCatalogMock.mockResolvedValue(catalog);
        const { result } = renderSelection();
        await waitFor(() => expect(result.current.startModelId).toBe(`${provider}/two`));
        // The other model of that session can still be picked too.
        expect(result.current.currentAcpCachedModelInfo?.available_models.map(({ id }) => id)).toEqual(
          expect.arrayContaining([`${provider}/one`, `${provider}/two`])
        );
        expect(result.current.modelSetupRequired).toBe(false);
      });

      it.each([
        ['follows a profile, which brings its model', { aelix_profile: { name: 'r', scope: 'user', revision: '1' } }],
        ['runs on another agent', { agent_id: 'agent-claude' }],
      ] as [string, Partial<Assistant>][])('names none for an assistant that %s', async (_case, extra) => {
        mockAssistants = [onAelix({ id: 'other', source: 'user', ...extra })];
        loadCatalogMock.mockResolvedValue(signedIn());
        const { result } = renderSelection();
        await waitFor(() => expect(result.current.selectedAssistantId).toBe('other'));
        await act(async () => {});
        expect(result.current.startModelId).toBeNull();
        expect(result.current.modelSelectionRequired).toBe(false);
      });
    });

    it('never requires a pick for other assistants', async () => {
      const { result } = renderSelection();
      await waitFor(() => expect(result.current.selectedAssistantId).toBe('assistant-claude'));
      expect(result.current.modelSelectionRequired).toBe(false);
    });
  });

  describe('an assistant that follows an Aelix profile', () => {
    const reviewer = (): Assistant => ({
      ...builtinAelix(),
      id: 'assistant-reviewer',
      source: 'user',
      aelix_profile: { name: 'reviewer', scope: 'user', revision: `sha256:${'1'.repeat(64)}` },
    });
    /** What the last session on builtin Aelix left in the runtime catalog. */
    const lastSession = {
      id: 'builtin-aelix',
      config_options: [
        {
          id: 'model',
          category: 'model',
          type: 'select',
          current_value: 'fixture/last',
          options: [{ value: 'fixture/last' }, { value: 'fixture/other' }],
        },
        {
          id: 'thinking',
          category: 'thought_level',
          type: 'select',
          current_value: 'high',
          options: [{ value: 'low' }, { value: 'high' }],
        },
      ],
    } as ManagedAgent;
    const renderReviewer = async () => {
      mockAssistants = [builtinAelix(), reviewer()];
      mockManagedAgents = [lastSession];
      configGetMock.mockReturnValue('assistant-reviewer');
      const view = renderHook(() => useGuidAssistantSelection({ resetAssistant: false }), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(SWRConfig, { value: { provider: () => new Map() } }, children),
      });
      await waitFor(() => expect(view.result.current.selectedAssistantId).toBe('assistant-reviewer'));
      return view.result;
    };

    it('takes neither the model nor the thinking level of the last session', async () => {
      const result = await renderReviewer();
      expect(result.current.selectedAcpModel).toBeNull();
      expect(result.current.currentAcpCachedModelInfo).toMatchObject({
        current_model_id: null,
        current_model_label: null,
      });
      expect(result.current.currentThoughtLevelOption).toBeNull();
      expect(result.current.selectedThoughtLevelValue).toBeFalsy();
      // The profile decides, so nothing has to be picked first.
      expect(result.current.modelSelectionRequired).toBe(false);
    });

    it('still lets the user pick a model, also one configured after the last session', async () => {
      loadCatalogMock.mockResolvedValue({
        providers: [
          {
            id: 'fixture',
            name: 'Fixture',
            models: ['last', 'other', 'new'].map((id) => ({ id, name: id, available: true })),
          },
        ],
      });
      const result = await renderReviewer();
      await waitFor(() =>
        expect(result.current.currentAcpCachedModelInfo?.available_models.map(({ id }) => id)).toEqual([
          'fixture/last',
          'fixture/other',
          'fixture/new',
        ])
      );
      act(() => result.current.setSelectedAcpModel('fixture/new', { explicit: true }));
      expect(result.current.selectedAcpModel).toBe('fixture/new');
    });

    it('asks to add a model when there is none at all, which no profile can replace', async () => {
      let finish!: (value: unknown) => void;
      loadCatalogMock.mockReturnValue(new Promise((resolve) => (finish = resolve)));
      mockAssistants = [builtinAelix(), reviewer()];
      configGetMock.mockReturnValue('assistant-reviewer');
      const { result } = renderHook(() => useGuidAssistantSelection({ resetAssistant: false }), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(SWRConfig, { value: { provider: () => new Map() } }, children),
      });
      await waitFor(() => expect(result.current.selectedAssistantId).toBe('assistant-reviewer'));
      // Still loading, and the profile may name a model: nothing is held back yet.
      expect(result.current.modelSelectionRequired).toBe(false);

      await act(async () => finish({ providers: [] }));
      await waitFor(() => expect(result.current.modelSetupRequired).toBe(true));
      expect(result.current.modelSelectionRequired).toBe(true);
    });

    const AELIX = 'bare:builtin-aelix';
    const REVIEWER = 'assistant-reviewer';
    const CLAUDE = 'assistant-claude';

    it('keeps a model the user picked when the refreshed catalog no longer lists it', async () => {
      const result = await renderReviewer();
      act(() => result.current.setSelectedAcpModel('fixture/other', { explicit: true }));
      mockManagedAgents = [
        {
          ...lastSession,
          config_options: [
            { id: 'model', category: 'model', type: 'select', current_value: '', options: [{ value: 'fixture/last' }] },
          ],
        } as ManagedAgent,
      ];
      act(() => result.current.setSelectedMode('plan'));
      expect(result.current.currentAcpCachedModelInfo?.available_models.map(({ id }) => id)).toEqual(['fixture/last']);
      // Send confirms the pick with the runtime, so it must not be replaced silently.
      expect(result.current.selectedAcpModel).toBe('fixture/other');
    });

    it.each([
      ['on', 'plain Aelix', AELIX, CLAUDE, AELIX],
      ['on', 'the assistant', REVIEWER, AELIX, REVIEWER],
      ['on', 'the assistant', REVIEWER, undefined, REVIEWER],
      ['on', 'the assistant', REVIEWER, CLAUDE, REVIEWER],
      ['on', 'the assistant', REVIEWER, REVIEWER, REVIEWER],
      ['on', 'nothing', undefined, REVIEWER, REVIEWER],
      ['on', 'nothing', undefined, undefined, AELIX],
      ['off', 'the assistant', REVIEWER, CLAUDE, REVIEWER],
      ['off', 'the assistant', REVIEWER, AELIX, REVIEWER],
      ['off', 'nothing', undefined, REVIEWER, REVIEWER],
    ])(
      'once Aelix is back after a failed session: plain Aelix %s, clicked %s (%s), last used %s, chooses %s',
      async (plain, _clicked, preselectAssistantId, lastUsed, expected) => {
        const offline = { agent_status: 'offline' as const };
        const claude = mockAssistants[0];
        const plainAelix = { ...builtinAelix(), enabled: plain === 'on' };
        configGetMock.mockReturnValue(lastUsed);
        mockAssistants = [{ ...plainAelix, ...offline }, { ...reviewer(), ...offline }, claude];
        recheckAelixMock.mockResolvedValue(true);
        type Props = Parameters<typeof useGuidAssistantSelection>[0];
        const { result, rerender } = renderHook((props: Props) => useGuidAssistantSelection(props), {
          initialProps: { preselectAssistantId, resetAssistant: !preselectAssistantId },
        });
        expect(result.current.selectedAssistantId).toBe(CLAUDE);
        // The page forgets the click as soon as it was handled.
        const handled: Props = { preselectAssistantId: undefined, resetAssistant: false };
        rerender(handled);
        await waitFor(() => expect(recheckAelixMock).toHaveBeenCalledOnce());
        await act(async () => {});

        mockAssistants = [plainAelix, reviewer(), claude];
        rerender(handled);
        await waitFor(() => expect(result.current.selectedAssistantId).toBe(expected));
      }
    );

    it.each([
      ['every assistant on Aelix is switched off', false, undefined],
      ['another assistant was clicked', true, CLAUDE],
    ])('does not probe Aelix when %s', async (_case, enabled, preselectAssistantId) => {
      const offline = { agent_status: 'offline' as const };
      mockAssistants = [
        { ...builtinAelix(), ...offline, enabled: false },
        { ...reviewer(), ...offline, enabled },
        mockAssistants[0],
      ];
      configGetMock.mockReturnValue(REVIEWER);
      const { result } = renderHook(() => useGuidAssistantSelection({ preselectAssistantId }));
      await act(async () => {});
      expect(recheckAelixMock).not.toHaveBeenCalled();
      expect(result.current.selectedAssistantId).toBe(CLAUDE);
    });
  });

  it('keeps a click made before the assistants were read, until the user picks another', () => {
    const loaded = [
      assistantFixture({ id: 'bare-aionrs', runtimeKey: 'aionrs', source: 'generated', sortOrder: 1 }),
      ...mockAssistants,
    ];
    mockAssistants = [];
    type Props = Parameters<typeof useGuidAssistantSelection>[0];
    const clicked: Props = { preselectAssistantId: 'assistant-claude', locationKey: 'clicked' };
    const { result, rerender } = renderHook((props: Props) => useGuidAssistantSelection(props), {
      initialProps: clicked,
    });
    // The page forgets the click right after the first render.
    const cleared: Props = { resetAssistant: false, locationKey: 'cleared' };
    rerender(cleared);
    expect(result.current.selectedAssistantId).toBeNull();

    mockAssistants = loaded;
    rerender(cleared);
    expect(result.current.selectedAssistantId).toBe('assistant-claude');

    act(() => result.current.setSelectedAssistantId('bare-aionrs'));
    mockAssistants = [...loaded];
    rerender({ ...cleared, locationKey: 'refreshed' });
    expect(result.current.selectedAssistantId).toBe('bare-aionrs');
  });

  describe('after a failed session left builtin Aelix offline', () => {
    const offlineAelix = () => ({ ...builtinAelix(), agent_status: 'offline' as const });

    it('re-probes once and makes Aelix the default again when it comes back', async () => {
      const fallback = mockAssistants[0];
      mockAssistants = [offlineAelix(), fallback];
      recheckAelixMock.mockResolvedValue(true);
      const { result, rerender } = renderHook(() => useGuidAssistantSelection({ resetAssistant: true }));
      expect(result.current.selectedAssistantId).toBe(fallback.id);
      await waitFor(() => expect(recheckAelixMock).toHaveBeenCalledOnce());

      // The refreshed list still shows Aelix offline: no second probe from this page.
      mockAssistants = [offlineAelix(), fallback];
      rerender();
      mockAssistants = [builtinAelix(), fallback];
      rerender();
      await waitFor(() => expect(result.current.selectedAssistantId).toBe('bare:builtin-aelix'));
      expect(recheckAelixMock).toHaveBeenCalledOnce();
    });

    it('keeps the assistant the user picked while the probe ran', async () => {
      const fallback = mockAssistants[0];
      mockAssistants = [offlineAelix(), fallback];
      let finishProbe!: (probed: boolean) => void;
      recheckAelixMock.mockReturnValue(new Promise<boolean>((resolve) => (finishProbe = resolve)));
      const { result, rerender } = renderHook(() => useGuidAssistantSelection({ resetAssistant: true }));
      act(() => result.current.setSelectedAssistantId(fallback.id));
      await act(async () => finishProbe(true));
      mockAssistants = [builtinAelix(), fallback];
      rerender();
      expect(result.current.selectedAssistantId).toBe(fallback.id);
    });

    it('does not probe when the saved choice is another assistant', async () => {
      const fallback = mockAssistants[0];
      mockAssistants = [offlineAelix(), fallback];
      configGetMock.mockReturnValue(fallback.id);
      renderHook(() => useGuidAssistantSelection({ resetAssistant: true }));
      await act(async () => {});
      expect(recheckAelixMock).not.toHaveBeenCalled();
    });
  });

  it('restores the last selected guid assistant before falling back to the aionrs default', async () => {
    mockAssistants = [
      assistantFixture({ id: 'bare-aionrs', runtimeKey: 'aionrs', source: 'generated', sortOrder: 1 }),
      assistantFixture({ id: 'assistant-claude', runtimeKey: 'claude', source: 'builtin', sortOrder: 2 }),
    ];
    configGetMock.mockImplementation((key: string) =>
      key === 'guid.lastAssistantId' ? 'assistant-claude' : undefined
    );

    const { result } = renderHook(() =>
      useGuidAssistantSelection({
        resetAssistant: false,
      })
    );

    await waitFor(() => {
      expect(result.current.selectedAssistantId).toBe('assistant-claude');
    });
  });

  it('restores the last selected guid assistant when the guid page resets for a new chat', async () => {
    mockAssistants = [
      assistantFixture({ id: 'bare-aionrs', runtimeKey: 'aionrs', source: 'generated', sortOrder: 1 }),
      assistantFixture({ id: 'assistant-claude', runtimeKey: 'claude', source: 'builtin', sortOrder: 2 }),
    ];
    configGetMock.mockImplementation((key: string) =>
      key === 'guid.lastAssistantId' ? 'assistant-claude' : undefined
    );

    const { result } = renderHook(() =>
      useGuidAssistantSelection({
        resetAssistant: true,
        locationKey: 'new-chat',
      })
    );

    await waitFor(() => {
      expect(result.current.selectedAssistantId).toBe('assistant-claude');
    });
  });

  it('persists manual guid assistant selections for the next visit', async () => {
    mockAssistants = [
      assistantFixture({ id: 'bare-aionrs', runtimeKey: 'aionrs', source: 'generated', sortOrder: 1 }),
      assistantFixture({ id: 'assistant-claude', runtimeKey: 'claude', source: 'builtin', sortOrder: 2 }),
    ];

    const { result } = renderHook(() =>
      useGuidAssistantSelection({
        resetAssistant: false,
      })
    );

    await waitFor(() => {
      expect(result.current.selectedAssistantId).toBe('bare-aionrs');
    });

    act(() => {
      result.current.setSelectedAssistantId('assistant-claude');
    });

    expect(configSetMock).toHaveBeenCalledWith('guid.lastAssistantId', 'assistant-claude');
  });

  it('falls back to the default assistant when the persisted guid assistant no longer exists', async () => {
    mockAssistants = [
      assistantFixture({ id: 'bare-aionrs', runtimeKey: 'aionrs', source: 'generated', sortOrder: 1 }),
      assistantFixture({ id: 'assistant-claude', runtimeKey: 'claude', source: 'builtin', sortOrder: 2 }),
    ];
    configGetMock.mockImplementation((key: string) =>
      key === 'guid.lastAssistantId' ? 'removed-assistant' : undefined
    );

    const { result } = renderHook(() =>
      useGuidAssistantSelection({
        resetAssistant: false,
      })
    );

    await waitFor(() => {
      expect(result.current.selectedAssistantId).toBe('bare-aionrs');
    });
  });

  it('does not synthesize a backend slug when no assistants exist', async () => {
    vi.resetModules();
    vi.doMock('@/renderer/pages/guid/hooks/useCustomAgentsLoader', () => ({
      useCustomAgentsLoader: () => ({
        assistants: [],
      }),
    }));

    const { useGuidAssistantSelection: useSelectionWithoutAssistants } =
      await import('@/renderer/pages/guid/hooks/useGuidAssistantSelection');

    const { result } = renderHook(() =>
      useSelectionWithoutAssistants({
        resetAssistant: false,
      })
    );

    await waitFor(() => {
      expect(result.current.selectedAssistantId).toBeNull();
    });

    expect(result.current.defaultAssistantId).toBeNull();
    expect(result.current.selectedAssistantBackend).toBe('');
    expect(result.current.selectedAssistantAvailable).toBe(false);

    vi.doUnmock('@/renderer/pages/guid/hooks/useCustomAgentsLoader');
    vi.resetModules();
  });

  it('uses the selected assistant agent_id to read runtime catalogs from managed agents', async () => {
    mockAssistants = [
      {
        id: 'custom-1781258588874-26ad',
        source: 'user',
        name: '文件规划助手 (Copy)',
        name_i18n: {},
        description_i18n: {},
        enabled: true,
        sort_order: 1,
        agent_id: '2d23ff1c',
        agent: {
          type: 'acp',
          source: 'builtin',
          acp_backend: 'claude',
        },
        enabled_skills: [],
        custom_skill_names: [],
        disabled_builtin_skills: [],
        context_i18n: {},
        prompts: [],
        prompts_i18n: {},
        models: [],
        agent_status: 'online',
        team_selectable: true,
        deletable: true,
      } satisfies Assistant,
    ];
    mockManagedAgents = [
      {
        id: '2d23ff1c',
        backend: 'claude',
        available_models: {
          current_model_id: 'global.anthropic.claude-opus-4-8',
          current_model_label: 'Opus 4.8',
          available_models: [
            { id: 'default', label: 'Default' },
            { id: 'global.anthropic.claude-opus-4-8', label: 'Opus 4.8' },
          ],
        },
        available_modes: {
          current_mode_id: 'bypassPermissions',
          available_modes: [
            { id: 'default', name: 'Default' },
            { id: 'bypassPermissions', name: 'Bypass Permissions' },
          ],
        },
      } as unknown as ManagedAgent,
    ];

    const { result } = renderHook(() =>
      useGuidAssistantSelection({
        resetAssistant: false,
      })
    );

    await waitFor(() => {
      expect(result.current.selectedAssistantId).toBe('custom-1781258588874-26ad');
    });

    // The catalog is READ from the right agent, but it must NOT become a selection: its
    // `current_model_id` is whatever the agent's last session wrote back, not this user's
    // intent. Seeding it made every fresh conversation inherit a stranger's pick — for
    // claude usually its `default` row, which pins the account default and overrides the
    // user's own ANTHROPIC_MODEL, so the app ran a different model than the CLI did.
    expect(result.current.selectedAcpModel).toBeNull();
    expect(result.current.currentAcpCachedModelInfo).toEqual({
      current_model_id: 'global.anthropic.claude-opus-4-8',
      current_model_label: 'Opus 4.8',
      available_models: [
        { id: 'default', label: 'Default' },
        { id: 'global.anthropic.claude-opus-4-8', label: 'Opus 4.8' },
      ],
    });
    // The same goes for the permission: the first mode of the agent, not the one of its last session.
    expect(result.current.selectedMode).toBe('default');
    expect(result.current.currentAgentModeOptions).toEqual([
      { value: 'default', label: 'Default', description: undefined },
      { value: 'bypassPermissions', label: 'Bypass Permissions', description: undefined },
    ]);
  });

  it('keeps the full runtime model list when assistant models only contain a default', async () => {
    mockAssistants = [
      {
        id: 'assistant-with-default-model',
        source: 'user',
        name: 'Assistant With Default Model',
        name_i18n: {},
        description_i18n: {},
        enabled: true,
        sort_order: 1,
        agent_id: 'agent-claude',
        agent: {
          type: 'acp',
          source: 'builtin',
          acp_backend: 'claude',
        },
        enabled_skills: [],
        custom_skill_names: [],
        disabled_builtin_skills: [],
        context_i18n: {},
        prompts: [],
        prompts_i18n: {},
        models: ['default'],
        agent_status: 'online',
        team_selectable: true,
        deletable: true,
      } satisfies Assistant,
    ];
    mockManagedAgents = [
      {
        id: 'agent-claude',
        backend: 'claude',
        available_models: {
          current_model_id: 'default',
          current_model_label: 'Default',
          available_models: [
            { id: 'default', label: 'Default' },
            { id: 'claude-opus', label: 'Claude Opus' },
            { id: 'claude-sonnet', label: 'Claude Sonnet' },
          ],
        },
      } as unknown as ManagedAgent,
    ];

    const { result } = renderHook(() =>
      useGuidAssistantSelection({
        resetAssistant: false,
      })
    );

    await waitFor(() => {
      expect(result.current.selectedAssistantId).toBe('assistant-with-default-model');
    });

    expect(result.current.currentAcpCachedModelInfo?.available_models.map((model) => model.id)).toEqual([
      'default',
      'claude-opus',
      'claude-sonnet',
    ]);
  });

  it('keeps a guid-page model selection in memory across same-assistant runtime catalog refreshes', async () => {
    mockAssistants = [
      {
        id: 'assistant-with-runtime-models',
        source: 'user',
        name: 'Runtime Model Assistant',
        name_i18n: {},
        description_i18n: {},
        enabled: true,
        sort_order: 1,
        agent_id: 'agent-claude',
        agent: {
          type: 'acp',
          source: 'builtin',
          acp_backend: 'claude',
        },
        enabled_skills: [],
        custom_skill_names: [],
        disabled_builtin_skills: [],
        context_i18n: {},
        prompts: [],
        prompts_i18n: {},
        models: [],
        agent_status: 'online',
        team_selectable: true,
        deletable: true,
      } satisfies Assistant,
    ];
    const buildManagedAgent = () =>
      ({
        id: 'agent-claude',
        backend: 'claude',
        available_models: {
          current_model_id: 'default',
          current_model_label: 'Default',
          available_models: [
            { id: 'default', label: 'Default' },
            { id: 'global.anthropic.claude-opus-4-8', label: 'Opus 4.8' },
          ],
        },
      }) as unknown as ManagedAgent;
    mockManagedAgents = [buildManagedAgent()];

    const { result, rerender } = renderHook(() =>
      useGuidAssistantSelection({
        resetAssistant: false,
      })
    );

    // Nothing is picked until the user picks: the catalog's own `current_model_id` must
    // not masquerade as a selection.
    await waitFor(() => {
      expect(result.current.selectedAssistantId).toBe('assistant-with-runtime-models');
    });
    expect(result.current.selectedAcpModel).toBeNull();

    act(() => {
      result.current.setSelectedAcpModel('global.anthropic.claude-opus-4-8');
    });

    expect(result.current.selectedAcpModel).toBe('global.anthropic.claude-opus-4-8');

    // A catalog refresh for the SAME assistant must not disturb the user's pick.
    mockManagedAgents = [buildManagedAgent()];
    rerender();

    expect(result.current.selectedAcpModel).toBe('global.anthropic.claude-opus-4-8');
  });

  it('does not fall back to historical static modes when managed agent catalog has no modes', async () => {
    mockAssistants = [
      {
        id: 'assistant-claude-empty',
        source: 'generated',
        name: 'Claude',
        name_i18n: {},
        description_i18n: {},
        enabled: true,
        sort_order: 1,
        agent_id: 'agent-claude-empty',
        agent: { type: 'acp', source: 'builtin', acp_backend: 'claude' },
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
      } satisfies Assistant,
    ];
    mockManagedAgents = [{ id: 'agent-claude-empty', backend: 'claude' } as unknown as ManagedAgent];

    const { result } = renderHook(() =>
      useGuidAssistantSelection({
        resetAssistant: false,
      })
    );

    await waitFor(() => {
      expect(result.current.selectedAssistantId).toBe('assistant-claude-empty');
    });

    expect(result.current.currentAgentModeOptions).toEqual([]);
    expect(result.current.selectedMode).toBe('default');
  });

  it('reads aionrs mode options from the managed agent catalog', async () => {
    mockAssistants = [
      {
        id: 'bare:632f31d2',
        source: 'generated',
        name: 'Aion CLI',
        name_i18n: {},
        description_i18n: {},
        enabled: true,
        sort_order: 1,
        agent_id: '632f31d2',
        agent: { type: 'aionrs', source: 'internal' },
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
      } satisfies Assistant,
    ];
    mockManagedAgents = [
      {
        id: '632f31d2',
        agent_type: 'aionrs',
        available_modes: {
          current_mode_id: 'default',
          available_modes: [
            { id: 'default', name: 'Default' },
            { id: 'auto_edit', name: 'Auto Edit' },
            { id: 'yolo', name: 'YOLO' },
          ],
        },
      } as unknown as ManagedAgent,
    ];

    const { result } = renderHook(() =>
      useGuidAssistantSelection({
        resetAssistant: false,
      })
    );

    await waitFor(() => {
      expect(result.current.selectedAssistantId).toBe('bare:632f31d2');
    });

    expect(result.current.selectedAssistantBackend).toBe('aionrs');
    expect(result.current.selectedMode).toBe('default');
    expect(result.current.currentAgentModeOptions.map((mode) => mode.value)).toEqual(['default', 'auto_edit', 'yolo']);
  });
});

function assistantFixture({
  id,
  runtimeKey,
  source,
  sortOrder,
}: {
  id: string;
  runtimeKey: string;
  source: Assistant['source'];
  sortOrder: number;
}): Assistant {
  const isAionrs = runtimeKey === 'aionrs';
  return {
    id,
    source,
    name: id,
    name_i18n: {},
    description_i18n: {},
    enabled: true,
    sort_order: sortOrder,
    agent_id: `agent-${runtimeKey}`,
    agent: isAionrs
      ? { type: 'aionrs', source: 'internal' }
      : { type: 'acp', source: 'builtin', acp_backend: runtimeKey },
    enabled_skills: [],
    custom_skill_names: [],
    disabled_builtin_skills: [],
    context_i18n: {},
    prompts: [],
    prompts_i18n: {},
    models: [],
    agent_status: 'online',
    team_selectable: true,
    deletable: source === 'user',
  };
}

describe('assistant model helpers', () => {
  it('builds model and mode info from agent runtime payloads', () => {
    const agent = {
      available_models: JSON.stringify({
        current_model_id: 'global.anthropic.claude-opus-4-8',
        current_model_label: 'Opus 4.8',
        available_models: [
          { id: 'default', label: 'Default', description: 'Sonnet 4.6 · Best for everyday tasks' },
          {
            id: 'global.anthropic.claude-opus-4-8',
            label: 'Opus 4.8',
            description: 'Most capable for complex work',
          },
        ],
      }),
      available_modes: JSON.stringify({
        current_mode_id: 'bypassPermissions',
        available_modes: [
          { id: 'default', name: 'Default' },
          { id: 'bypassPermissions', name: 'Bypass Permissions' },
        ],
      }),
    };

    expect(buildAgentRuntimeModelInfo(agent)).toEqual({
      current_model_id: 'global.anthropic.claude-opus-4-8',
      current_model_label: 'Opus 4.8',
      available_models: [
        { id: 'default', label: 'Default', description: 'Sonnet 4.6 · Best for everyday tasks' },
        {
          id: 'global.anthropic.claude-opus-4-8',
          label: 'Opus 4.8',
          description: 'Most capable for complex work',
        },
      ],
    });
    expect(buildAgentRuntimeModeState(agent)).toEqual({
      currentMode: 'bypassPermissions',
      options: [
        { value: 'default', label: 'Default', description: undefined },
        { value: 'bypassPermissions', label: 'Bypass Permissions', description: undefined },
      ],
    });
  });

  it('prefers model config_options before falling back to available_models', () => {
    const agent = {
      config_options: {
        config_options: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            currentValue: 'gpt-5.5',
            options: [
              { value: 'gpt-5.5', name: 'GPT-5.5' },
              { value: 'gpt-5.2', name: 'gpt-5.2' },
            ],
          },
        ],
      },
      available_models: {
        current_model_id: 'legacy-model',
        available_models: [{ id: 'legacy-model', label: 'Legacy Model' }],
      },
    };

    expect(buildAgentRuntimeModelInfo(agent)).toEqual({
      current_model_id: 'gpt-5.5',
      current_model_label: 'GPT-5.5',
      available_models: [
        { id: 'gpt-5.5', label: 'GPT-5.5' },
        { id: 'gpt-5.2', label: 'gpt-5.2' },
      ],
    });
  });

  it('prefers mode config_options before falling back to available_modes', () => {
    const agent = {
      config_options: {
        config_options: [
          {
            id: 'mode',
            category: 'mode',
            type: 'select',
            currentValue: 'full-access',
            options: [
              { value: 'read-only', name: 'Read Only' },
              { value: 'full-access', name: 'Full Access' },
            ],
          },
        ],
      },
      available_modes: {
        current_mode_id: 'legacy-mode',
        available_modes: [{ id: 'legacy-mode', name: 'Legacy Mode' }],
      },
    };

    expect(buildAgentRuntimeModeState(agent)).toEqual({
      currentMode: 'full-access',
      options: [
        { value: 'read-only', label: 'Read Only', description: undefined },
        { value: 'full-access', label: 'Full Access', description: undefined },
      ],
    });
  });

  it('finds the own default of an agent by the id, else by the name, else it is the first mode', () => {
    const plan = { value: 'plan', label: 'Plan' };
    const auto = { value: 'auto', label: 'Default' };
    expect(getOwnDefaultMode([plan, auto, { value: 'default', label: 'Ask' }])).toBe('default');
    expect(getOwnDefaultMode([plan, auto])).toBe('auto');
    expect(getOwnDefaultMode([{ value: 'build', label: 'build' }, plan])).toBe('build');
    expect(getOwnDefaultMode([])).toBeUndefined();
  });

  it('builds slash commands from persisted agent available_commands metadata', () => {
    const agent = {
      available_commands: JSON.stringify({
        available_commands: [
          {
            name: 'review',
            description: 'Review the current diff',
            input: {
              hint: '⌘R',
            },
            _meta: {
              completion_behavior: 'neutral_tip_on_empty',
              empty_turn_tip_code: 'acp.empty_turn.choose_command',
              empty_turn_tip_params: { command_count: 1 },
            },
          },
        ],
      }),
    };

    expect(buildAgentRuntimeSlashCommands(agent)).toEqual([
      {
        name: 'review',
        description: 'Review the current diff',
        hint: '⌘R',
        kind: 'template',
        source: 'acp',
        selectionBehavior: 'insert',
        completionBehavior: 'neutral_tip_on_empty',
        emptyTurnTipCode: 'acp.empty_turn.choose_command',
        emptyTurnTipParams: { command_count: 1 },
      },
    ]);
  });

  it('ignores malformed available_commands metadata', () => {
    expect(
      buildAgentRuntimeSlashCommands({
        available_commands: JSON.stringify({
          available_commands: [{ name: 'missing-description' }, null, 'bad'],
        }),
      })
    ).toEqual([]);
  });

  it('builds ACP model info from assistant models', () => {
    expect(buildAssistantModelInfo(['claude-opus', 'claude-sonnet'])).toEqual({
      current_model_id: 'claude-opus',
      current_model_label: 'claude-opus',
      available_models: [
        { id: 'claude-opus', label: 'claude-opus' },
        { id: 'claude-sonnet', label: 'claude-sonnet' },
      ],
    });
  });

  it('builds Codex ACP model info from assistant models', () => {
    expect(buildAssistantModelInfo(['gpt-5.5', 'gpt-5.4'])).toEqual({
      current_model_id: 'gpt-5.5',
      current_model_label: 'gpt-5.5',
      available_models: [
        { id: 'gpt-5.5', label: 'gpt-5.5' },
        { id: 'gpt-5.4', label: 'gpt-5.4' },
      ],
    });
  });

  it('defaults to the first assistant model when no assistant preference has been applied yet', () => {
    expect(resolveInitialAssistantModel(['claude-opus', 'claude-sonnet'])).toBe('claude-opus');
  });

  it('does not synthesize Codex models when the assistant catalog has none', () => {
    expect(buildAssistantModelInfo([])).toBeNull();
    expect(resolveInitialAssistantModel([])).toBeNull();
  });
});
