/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import { Message } from '@arco-design/web-react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendHttpError } from '@/common/adapter/httpBridge';
import type { IMcpServer } from '@/common/config/storage';
import { useGuidSend, type GuidSendDeps } from '@/renderer/pages/guid/hooks/useGuidSend';
import { emitter } from '@/renderer/utils/emitter';

const createConversationInvokeMock = vi.fn();
const swrMutateMock = vi.fn();
const ensureRuntimeMock = vi.fn();
const setConfigOptionMock = vi.fn();
const removeConversationMock = vi.fn();
const getConversationMock = vi.fn();
const getMessagesMock = vi.fn();

vi.mock('@/common', () => ({
  ipcBridge: {
    conversation: {
      create: {
        invoke: (...args: unknown[]) => createConversationInvokeMock(...args),
      },
      ensureRuntime: { invoke: (...args: unknown[]) => ensureRuntimeMock(...args) },
      remove: { invoke: (...args: unknown[]) => removeConversationMock(...args) },
      get: { invoke: (...args: unknown[]) => getConversationMock(...args) },
    },
    database: { getConversationMessages: { invoke: (...args: unknown[]) => getMessagesMock(...args) } },
    acpConversation: { setConfigOption: { invoke: (...args: unknown[]) => setConfigOptionMock(...args) } },
  },
}));

vi.mock('@/renderer/utils/emitter', () => ({
  emitter: {
    emit: vi.fn(),
  },
}));

vi.mock('swr', () => ({
  mutate: (...args: unknown[]) => swrMutateMock(...args),
}));

vi.mock('@/renderer/utils/workspace/workspaceHistory', () => ({
  updateWorkspaceTime: vi.fn(),
}));

vi.mock('@arco-design/web-react', () => ({
  Message: {
    warning: vi.fn(),
    error: vi.fn(),
  },
}));

const createDeps = (): GuidSendDeps => ({
  input: 'hello',
  setInput: vi.fn(),
  files: [],
  setFiles: vi.fn(),
  dir: '',
  setDir: vi.fn(),
  setLoading: vi.fn(),
  loading: false,
  selectedAssistantId: 'assistant-1',
  selectedAssistantAvailable: true,
  selectedAssistantBackend: 'claude',
  selectedMode: 'bypassPermissions',
  selectedAcpModel: 'claude-opus',
  current_model: undefined,
  guidDisabledBuiltinSkills: undefined,
  guidEnabledSkills: undefined,
  assistantDefaultSkillIds: undefined,
  assistantDefaultDisabledBuiltinSkillIds: undefined,
  availableMcpServers: [{ id: 'mcp-user', name: 'User MCP', enabled: true, builtin: false } as IMcpServer],
  selectedMcpServerIds: ['mcp-user'],
  assistantDefaultMcpIds: undefined,
  isGoogleAuth: false,
  setMentionOpen: vi.fn(),
  setMentionQuery: vi.fn(),
  setMentionSelectorOpen: vi.fn(),
  setMentionActiveIndex: vi.fn(),
  navigate: vi.fn(() => Promise.resolve()) as never,
  t: vi.fn((key: string, options?: { defaultValue?: string }) => options?.defaultValue || key) as never,
  localeKey: 'zh-CN',
});

describe('useGuidSend', () => {
  beforeEach(() => {
    sessionStorage.clear();
    ensureRuntimeMock.mockReset();
    setConfigOptionMock.mockReset();
    removeConversationMock.mockReset().mockResolvedValue(true);
    getConversationMock.mockReset().mockResolvedValue({ id: 'conv-1' });
    getMessagesMock.mockReset().mockResolvedValue({ items: [] });
    window.location.hash = '#/guid';
    createConversationInvokeMock.mockReset();
    createConversationInvokeMock.mockResolvedValue({ id: 'conv-1' });
    swrMutateMock.mockReset();
    swrMutateMock.mockResolvedValue(undefined);
  });

  it('keeps the draft and blocks conversation creation when the selected assistant becomes ineligible', async () => {
    const deps = { ...createDeps(), selectedAssistantAvailable: false };
    const { result } = renderHook(() => useGuidSend(deps));
    expect(result.current.isButtonDisabled).toBe(true);
    await act(() => result.current.handleSend());
    expect(createConversationInvokeMock).not.toHaveBeenCalled();
    expect(deps.setInput).not.toHaveBeenCalled();
  });

  it.each([
    [
      'builtin Aelix waits for a model',
      { selectedAssistantBackend: 'aelix', selectedBuiltinAelix: true, modelSelectionRequired: true },
      true,
    ],
    // The arrow stays active here: while the providers load, a model may still come.
    ['Aion CLI has no model', { selectedAssistantBackend: 'aionrs', current_model: undefined }, false],
  ])('keeps the draft, sends nothing and says so while %s', async (_case, extra, disabled) => {
    const onModelMissing = vi.fn();
    const deps = { ...createDeps(), selectedAcpModel: null, onModelMissing, ...extra };
    const { result } = renderHook(() => useGuidSend(deps));
    expect(result.current.isButtonDisabled).toBe(disabled);
    // Enter reaches the handler even while the button is disabled.
    await act(async () => result.current.sendMessageHandler());
    expect(onModelMissing).toHaveBeenCalledOnce();
    await act(() => result.current.handleSend());
    expect(createConversationInvokeMock).not.toHaveBeenCalled();
    expect(deps.setLoading).not.toHaveBeenCalled();
    expect(deps.setInput).not.toHaveBeenCalled();
    expect(deps.setFiles).not.toHaveBeenCalled();
  });

  it('does nothing on Enter while a send is under way', () => {
    const onModelMissing = vi.fn();
    const { result } = renderHook(() =>
      useGuidSend({ ...createDeps(), loading: true, modelSelectionRequired: true, onModelMissing })
    );
    act(() => result.current.sendMessageHandler());
    expect(onModelMissing).not.toHaveBeenCalled();
    expect(createConversationInvokeMock).not.toHaveBeenCalled();
  });

  it('keeps the draft and says why while the profile of the assistant changed or is gone', async () => {
    const deps = { ...createDeps(), modelSelectionRequired: true, profileHint: 'The profile changed' };
    vi.mocked(Message.warning).mockClear();
    const { result } = renderHook(() => useGuidSend(deps));
    expect(result.current.isButtonDisabled).toBe(true);
    act(() => result.current.sendMessageHandler());
    expect(Message.warning).toHaveBeenCalledExactlyOnceWith('The profile changed');
    await act(() => result.current.handleSend());
    expect(createConversationInvokeMock).not.toHaveBeenCalled();
    expect(deps.setInput).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the profile that refused the start',
      { kind: 'profile_unavailable', profile: 'reviewer' },
      'conversation.agentError.codes.USER_AGENT_OPERATION_REFUSED.profileUnavailable',
    ],
    ['the failed model switch otherwise', undefined, 'agent.model.switchFailed'],
  ])('names %s when the first session does not open with the picked model', async (_case, data, message) => {
    const deps = { ...createDeps(), selectedBuiltinAelix: true, selectedAcpModel: 'fixture/chosen' };
    ensureRuntimeMock.mockRejectedValue(
      data
        ? new BackendHttpError({
            method: 'POST',
            path: '/api/conversations/conv-1/runtime/ensure',
            status: 502,
            body: {
              code: 'USER_AGENT_OPERATION_REFUSED',
              error: 'The agent refused this operation',
              details: { protocol_code: -32004, data },
            },
          })
        : new Error('no reply')
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(Message.error).mockClear();
    const { result } = renderHook(() => useGuidSend(deps));
    act(() => result.current.sendMessageHandler());
    await waitFor(() => expect(Message.error).toHaveBeenCalledExactlyOnceWith(message));
    expect(deps.setInput).not.toHaveBeenCalled();
    expect(deps.navigate).not.toHaveBeenCalled();
  });

  it.each([
    ['is removed', () => Promise.resolve(true)],
    ['stays if it cannot be removed, and the reason is still named', () => Promise.reject(new Error('gone'))],
  ])('leaves no empty chat when the first session does not open: it %s', async (_case, answer) => {
    const deps = { ...createDeps(), selectedBuiltinAelix: true, selectedAcpModel: 'fixture/chosen' };
    ensureRuntimeMock.mockRejectedValue(new Error('no reply'));
    removeConversationMock.mockImplementation(answer);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(Message.error).mockClear();
    vi.mocked(emitter.emit).mockClear();
    const { result } = renderHook(() => useGuidSend(deps));
    act(() => result.current.sendMessageHandler());
    await waitFor(() => expect(Message.error).toHaveBeenCalledExactlyOnceWith('agent.model.switchFailed'));
    expect(removeConversationMock).toHaveBeenCalledExactlyOnceWith({ id: 'conv-1' });
    // The list is read again after the chat is gone.
    expect(vi.mocked(emitter.emit).mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      removeConversationMock.mock.invocationCallOrder[0]
    );
  });

  it.each<[string, () => void]>([
    ['it already has a message', () => getMessagesMock.mockResolvedValue({ items: [{ id: 'm1' }] })],
    [
      'a turn runs in it',
      () => getConversationMock.mockResolvedValue({ id: 'conv-1', runtime: { is_processing: true, turn_id: 't1' } }),
    ],
    ['this window shows it', () => void (window.location.hash = '#/conversation/conv-1')],
    ['its messages cannot be read', () => getMessagesMock.mockRejectedValue(new Error('offline'))],
    ['it cannot be read', () => getConversationMock.mockRejectedValue(new Error('offline'))],
  ])('leaves a chat alone whose start was reported as failed, if %s', async (_case, arrange) => {
    const deps = { ...createDeps(), selectedBuiltinAelix: true, selectedAcpModel: 'fixture/chosen' };
    ensureRuntimeMock.mockRejectedValue(new Error('no reply'));
    arrange();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(Message.error).mockClear();
    vi.mocked(emitter.emit).mockClear();
    const { result } = renderHook(() => useGuidSend(deps));
    act(() => result.current.sendMessageHandler());
    await waitFor(() => expect(Message.error).toHaveBeenCalledExactlyOnceWith('agent.model.switchFailed'));
    expect(removeConversationMock).not.toHaveBeenCalled();
    // Once after the chat was made, once after the failed start.
    expect(emitter.emit).toHaveBeenCalledTimes(2);
  });

  it('keeps a chat that opens with the picked model', async () => {
    const deps = { ...createDeps(), selectedBuiltinAelix: true, selectedAcpModel: 'fixture/chosen' };
    const options = [{ value: 'fixture/chosen' }];
    ensureRuntimeMock.mockResolvedValue({
      config_options: [{ id: 'model', category: 'model', type: 'select', current_value: 'fixture/chosen', options }],
    });
    const { result } = renderHook(() => useGuidSend(deps));
    await act(() => result.current.handleSend());
    expect(deps.navigate).toHaveBeenCalledWith('/conversation/conv-1');
    expect(removeConversationMock).not.toHaveBeenCalled();
  });

  it('blocks the queued first prompt when ACP only advertises a fallback model', async () => {
    const deps = {
      ...createDeps(),
      selectedAssistantId: 'bare:builtin-aelix',
      selectedAssistantBackend: 'aelix',
      selectedBuiltinAelix: true,
      selectedAcpModel: 'fixture/chosen',
    };
    ensureRuntimeMock.mockResolvedValue({
      config_options: [
        {
          id: 'model',
          category: 'model',
          type: 'select',
          current_value: 'fixture/fallback',
          options: [{ value: 'fixture/fallback' }],
        },
      ],
    });
    const { result } = renderHook(() => useGuidSend(deps));
    await expect(result.current.handleSend()).rejects.toThrow();
    expect(deps.navigate).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('acp_initial_message_conv-1')).toBeNull();
  });
  it('passes selected mode into assistant conversation overrides when creating a preset ACP conversation', async () => {
    const deps = createDeps();
    (deps as any).selectedThoughtLevelValue = 'high';

    const { result } = renderHook(() => useGuidSend(deps));

    await act(async () => {
      await result.current.handleSend();
    });

    expect(createConversationInvokeMock).toHaveBeenCalledTimes(1);
    const payload = createConversationInvokeMock.mock.calls[0][0];
    expect(payload.type).toBeUndefined();
    expect('model' in payload).toBe(false);
    expect(payload.assistant?.conversation_overrides?.permission).toBe('bypassPermissions');
    expect(payload.assistant?.conversation_overrides?.model).toBe('claude-opus');
    expect(payload.assistant?.conversation_overrides?.thought_level).toBe('high');
    expect(payload.extra.backend).toBeUndefined();
    expect(payload.extra.agent_name).toBeUndefined();
    expect(payload.extra.agent_id).toBeUndefined();
    expect(payload.extra.custom_agent_id).toBeUndefined();
    expect(payload.extra.preset_rules).toBeUndefined();
    expect(payload.extra.preset_context).toBeUndefined();
    expect(payload.extra.session_mode).toBeUndefined();
    expect(payload.extra.current_model_id).toBeUndefined();
    expect(payload.extra.preset_assistant_id).toBeUndefined();
    expect(swrMutateMock).toHaveBeenCalledWith('guid.assistant.detail.assistant-1.zh-CN');
    expect(swrMutateMock).toHaveBeenCalledWith('assistants.list');
  });

  it('falls back to assistant default skill and MCP ids for preset conversations before local Guid overrides exist', async () => {
    const deps = createDeps();
    deps.guidEnabledSkills = undefined;
    deps.guidDisabledBuiltinSkills = undefined;
    deps.assistantDefaultSkillIds = ['assistant-skill'];
    deps.assistantDefaultDisabledBuiltinSkillIds = ['builtin-skill'];
    deps.selectedMcpServerIds = undefined;
    deps.assistantDefaultMcpIds = ['mcp-user'];

    const { result } = renderHook(() => useGuidSend(deps));

    await act(async () => {
      await result.current.handleSend();
    });

    const payload = createConversationInvokeMock.mock.calls[0][0];
    expect(payload.assistant?.conversation_overrides?.skill_ids).toEqual(['assistant-skill']);
    expect(payload.assistant?.conversation_overrides?.disabled_builtin_skill_ids).toEqual(['builtin-skill']);
    expect(payload.assistant?.conversation_overrides?.mcp_ids).toEqual(['mcp-user']);
    expect(payload.extra.selected_mcp_server_ids).toEqual(['mcp-user']);
  });

  it('preserves builtin MCP ids in assistant overrides while only sending user MCP ids to runtime selection', async () => {
    const deps = createDeps();
    deps.availableMcpServers = [
      { id: 'mcp-user', name: 'User MCP', enabled: true, builtin: false } as IMcpServer,
      { id: 'builtin-mcp', name: 'Builtin MCP', enabled: true, builtin: true } as IMcpServer,
    ];
    deps.selectedMcpServerIds = ['mcp-user', 'builtin-mcp'];

    const { result } = renderHook(() => useGuidSend(deps));

    await act(async () => {
      await result.current.handleSend();
    });

    const payload = createConversationInvokeMock.mock.calls[0][0];
    expect(payload.assistant?.conversation_overrides?.mcp_ids).toEqual(['mcp-user', 'builtin-mcp']);
    expect(payload.extra.selected_mcp_server_ids).toEqual(['mcp-user']);
    expect(payload.extra.selected_session_mcp_servers).toEqual([expect.objectContaining({ id: 'builtin-mcp' })]);
  });

  it('does not write legacy preset_assistant_id for preset assistant sends', async () => {
    const deps = createDeps();

    const { result } = renderHook(() => useGuidSend(deps));

    await act(async () => {
      await result.current.handleSend();
    });

    const payload = createConversationInvokeMock.mock.calls[0][0];
    expect(payload.assistant?.id).toBe('assistant-1');
    expect(payload.extra.preset_assistant_id).toBeUndefined();
  });

  it('forwards local skill overrides through assistant conversation overrides for ACP assistants', async () => {
    const deps = createDeps();
    deps.guidEnabledSkills = ['pdf-reader'];
    deps.guidDisabledBuiltinSkills = ['todo-tracker'];

    const { result } = renderHook(() => useGuidSend(deps));

    await act(async () => {
      await result.current.handleSend();
    });

    const payload = createConversationInvokeMock.mock.calls[0][0];
    expect(payload.assistant?.id).toBe('assistant-1');
    expect(payload.assistant?.conversation_overrides?.skill_ids).toEqual(['pdf-reader']);
    expect(payload.assistant?.conversation_overrides?.disabled_builtin_skill_ids).toEqual(['todo-tracker']);
  });

  it('forwards local skill overrides for generated Aion CLI assistants through assistant conversation overrides', async () => {
    const deps = createDeps();
    deps.selectedAssistantId = 'bare:aionrs';
    deps.selectedAssistantBackend = 'aionrs';
    deps.current_model = { provider_id: 'openai', model: 'gemini-2.5-pro', use_model: 'gemini-2.5-pro' } as never;
    deps.guidEnabledSkills = ['pdf-reader'];
    deps.guidDisabledBuiltinSkills = ['todo-tracker'];

    const { result } = renderHook(() => useGuidSend(deps));

    await act(async () => {
      await result.current.handleSend();
    });

    const payload = createConversationInvokeMock.mock.calls[0][0];
    expect(payload.type).toBeUndefined();
    expect(payload.model).toBe(deps.current_model);
    expect(payload.assistant?.id).toBe('bare:aionrs');
    expect(payload.assistant?.conversation_overrides?.skill_ids).toEqual(['pdf-reader']);
    expect(payload.assistant?.conversation_overrides?.disabled_builtin_skill_ids).toEqual(['todo-tracker']);
    expect(payload.extra.session_mode).toBeUndefined();
  });

  it('does not write legacy preset_assistant_id for generated Aion CLI assistant conversations', async () => {
    const deps = createDeps();
    deps.selectedAssistantId = 'bare:aionrs';
    deps.selectedAssistantBackend = 'aionrs';
    deps.current_model = { provider_id: 'openai', model: 'gemini-2.5-pro', use_model: 'gemini-2.5-pro' } as never;

    const { result } = renderHook(() => useGuidSend(deps));

    await act(async () => {
      await result.current.handleSend();
    });

    const payload = createConversationInvokeMock.mock.calls[0][0];
    expect(payload.assistant?.id).toBe('bare:aionrs');
    expect(payload.extra.preset_assistant_id).toBeUndefined();
  });

  it('does not write legacy preset_assistant_id for generated ACP assistant conversations', async () => {
    const deps = createDeps();
    deps.selectedAssistantId = 'bare:claude';
    deps.selectedAssistantBackend = 'claude';
    deps.current_model = { provider_id: 'anthropic', model: 'claude-sonnet', use_model: 'claude-sonnet' } as never;

    const { result } = renderHook(() => useGuidSend(deps));

    await act(async () => {
      await result.current.handleSend();
    });

    const payload = createConversationInvokeMock.mock.calls[0][0];
    expect(payload.assistant?.id).toBe('bare:claude');
    expect(payload.type).toBeUndefined();
    expect('model' in payload).toBe(false);
    expect(payload.extra.preset_assistant_id).toBeUndefined();
    expect(payload.extra.backend).toBeUndefined();
  });

  it('does not hand a CLI agent the aionrs provider model on its first turn', async () => {
    // Reproduces the first-use failure: before the agent's catalog has been
    // probed there is no ACP model to offer, and the provider selection used to
    // fill the gap. A brand new Antigravity conversation therefore started on
    // `gemini-3.1-pro-preview` — a model agy has never heard of — and the turn
    // died with USER_LLM_PROVIDER_MODEL_NOT_FOUND. Once the catalog landed the
    // earlier option won again, which is why it only ever showed up on a fresh
    // machine.
    const deps = createDeps();
    deps.selectedAssistantBackend = 'antigravity';
    deps.selectedAcpModel = null;
    deps.current_model = { id: 'p1', name: 'Gemini', use_model: 'gemini-3.1-pro-preview' } as never;

    const { result } = renderHook(() => useGuidSend(deps));
    await act(async () => {
      await result.current.handleSend();
    });

    const payload = createConversationInvokeMock.mock.calls[0][0];
    // No model at all: the agent then starts on its own default, which is what
    // "the user has not picked one" actually means.
    expect(payload.assistant.conversation_overrides.model).toBeUndefined();
  });

  it('still gives aionrs its provider model', async () => {
    // The fallback exists for aionrs, whose model IS the provider selection.
    const deps = createDeps();
    deps.selectedAssistantBackend = 'aionrs';
    deps.selectedAcpModel = null;
    deps.current_model = { id: 'p1', name: 'Gemini', use_model: 'gemini-3.1-pro-preview' } as never;

    const { result } = renderHook(() => useGuidSend(deps));
    await act(async () => {
      await result.current.handleSend();
    });

    const payload = createConversationInvokeMock.mock.calls[0][0];
    expect(payload.assistant.conversation_overrides.model).toBe('gemini-3.1-pro-preview');
  });

  it('sends no model override for a CLI agent when the user has not picked one', async () => {
    // The agent's own catalog is NOT a stand-in for the user's intent. It used to be
    // substituted here, so an unpicked conversation inherited whatever the agent's LAST
    // session had written back — for claude usually its `default` row, which pins the
    // account default and overrides the user's own ANTHROPIC_MODEL. Omitting the override
    // is what lets the agent resolve the model from the user's config, exactly as its CLI
    // does; the aionrs provider model stays gated to aionrs.
    const deps = createDeps();
    deps.selectedAssistantBackend = 'antigravity';
    deps.selectedAcpModel = null;
    deps.current_model = { id: 'p1', name: 'Gemini', use_model: 'gemini-3.1-pro-preview' } as never;

    const { result } = renderHook(() => useGuidSend(deps));
    await act(async () => {
      await result.current.handleSend();
    });

    const payload = createConversationInvokeMock.mock.calls[0][0];
    expect(payload.assistant.conversation_overrides.model).toBeUndefined();
  });

  it('sends the model the user actually picked for a CLI agent', async () => {
    const deps = createDeps();
    deps.selectedAssistantBackend = 'claude';
    deps.selectedAcpModel = 'default';
    deps.current_model = { id: 'p1', name: 'Gemini', use_model: 'gemini-3.1-pro-preview' } as never;

    const { result } = renderHook(() => useGuidSend(deps));
    await act(async () => {
      await result.current.handleSend();
    });

    const payload = createConversationInvokeMock.mock.calls[0][0];
    // `default` is a real row of claude's catalog, not a synonym for "unpicked": it must
    // travel so the agent runs the account default the row advertises.
    expect(payload.assistant.conversation_overrides.model).toBe('default');
  });

  it('does not create a conversation without assistant identity', async () => {
    const deps = createDeps();
    deps.selectedAssistantId = null;
    deps.selectedAssistantBackend = 'claude';

    const { result } = renderHook(() => useGuidSend(deps));

    expect(result.current.isButtonDisabled).toBe(true);

    await act(async () => {
      await result.current.handleSend();
    });

    expect(createConversationInvokeMock).not.toHaveBeenCalled();
  });

  it('allows an empty-input start: creates the conversation but stashes no initial ACP message', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    const deps = createDeps();
    deps.input = '   '; // whitespace only counts as empty

    const { result } = renderHook(() => useGuidSend(deps));

    // Empty input is no longer gated once an assistant is selected.
    expect(result.current.isButtonDisabled).toBe(false);

    await act(async () => {
      await result.current.handleSend();
    });

    expect(createConversationInvokeMock).toHaveBeenCalledTimes(1);
    expect(deps.navigate).toHaveBeenCalledWith('/conversation/conv-1');
    // No initial message is queued, so the window opens idle on the empty state.
    expect(setItemSpy).not.toHaveBeenCalledWith('acp_initial_message_conv-1', expect.anything());
    setItemSpy.mockRestore();
  });

  it('allows an empty-input start for aionrs without stashing an initial message', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    const deps = createDeps();
    deps.input = '';
    deps.selectedAssistantBackend = 'aionrs';
    deps.current_model = { provider_id: 'openai', model: 'gemini-2.5-pro', use_model: 'gemini-2.5-pro' } as never;

    const { result } = renderHook(() => useGuidSend(deps));

    await act(async () => {
      await result.current.handleSend();
    });

    expect(createConversationInvokeMock).toHaveBeenCalledTimes(1);
    expect(deps.navigate).toHaveBeenCalledWith('/conversation/conv-1');
    expect(setItemSpy).not.toHaveBeenCalledWith('aionrs_initial_message_conv-1', expect.anything());
    setItemSpy.mockRestore();
  });
});
