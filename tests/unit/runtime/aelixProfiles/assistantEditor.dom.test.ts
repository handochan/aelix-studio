/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * What the assistant editor stores about an Aelix profile: the reference, and nothing else.
 */

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AelixProfileRef, Assistant, AssistantDetail } from '@/common/types/agent/assistantTypes';

const bridge = vi.hoisted(() => ({ get: vi.fn(), create: vi.fn(), update: vi.fn() }));

vi.mock('@/common', () => ({
  ipcBridge: {
    assistants: {
      get: { invoke: bridge.get },
      create: { invoke: bridge.create },
      update: { invoke: bridge.update },
    },
    fs: {
      listAvailableSkills: { invoke: vi.fn(async () => []) },
      writeAssistantRule: { invoke: vi.fn(async () => true) },
      deleteAssistantRule: { invoke: vi.fn(async () => true) },
    },
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { profile?: string }) => (values?.profile ? `Aelix · ${values.profile}` : key),
  }),
}));

vi.mock('swr', () => ({ mutate: vi.fn() }));

vi.mock('@/renderer/hooks/mcp/catalog', () => ({
  ensureBackendMcpCatalog: vi.fn(async () => ({ allServers: [] })),
}));

import { useAssistantEditor } from '@/renderer/hooks/assistant/useAssistantEditor';
import { aelixAssistant, REVIEWER, REVIEWER_EDITED, WRITER } from './helper';

const detailOf = (assistant: Assistant): AssistantDetail => ({
  id: assistant.id,
  source: assistant.source,
  profile: { name: assistant.name, name_i18n: {}, description_i18n: {} },
  state: { enabled: true, sort_order: 1 },
  engine: { agent_id: assistant.agent_id, agent: assistant.agent },
  rules: { content: '', storage_mode: 'user_file' },
  prompts: { recommended: [], recommended_i18n: {} },
  defaults: {
    model: { mode: 'auto' },
    permission: { mode: 'auto' },
    thought_level: { mode: 'auto' },
    skills: { mode: 'fixed', value: [] },
    mcps: { mode: 'auto', value: [] },
  },
  capabilities: { default_skill_ids: [], custom_skill_names: [], default_disabled_builtin_skill_ids: [] },
  preferences: { last_skill_ids: [], last_disabled_builtin_skill_ids: [], last_mcp_ids: [] },
  aelix_profile: assistant.aelix_profile,
});

const plainAelix = aelixAssistant({
  id: 'bare:builtin-aelix',
  source: 'generated',
  name: 'Aelix',
  aelix_profile: null,
});
const reviewer = aelixAssistant();

const renderEditor = (assistants: Assistant[]) =>
  renderHook(() =>
    useAssistantEditor({
      localeKey: 'en-US',
      activeAssistant: reviewer,
      setActiveAssistantId: vi.fn(),
      loadAssistants: vi.fn(async () => {}),
      assistants,
      assistantOrder: [],
      setAssistantOrder: vi.fn(async () => {}),
      message: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } as never,
    })
  );
type Editor = ReturnType<typeof renderEditor>['result'];

const choose = (editor: Editor, profile: AelixProfileRef | null) =>
  act(() => editor.current.chooseAelixProfile(profile));
const startNew = async (editor: Editor) => {
  await act(() => editor.current.handleCreate());
  act(() => editor.current.setEditAgent('builtin-aelix'));
};
const save = async (editor: Editor) => {
  await act(() => editor.current.handleSave());
};

describe('an Aelix profile in the assistant editor', () => {
  beforeEach(() => {
    bridge.get.mockReset().mockResolvedValue(detailOf(reviewer));
    bridge.create.mockReset().mockResolvedValue({ ...reviewer, id: 'new' });
    bridge.update.mockReset().mockResolvedValue(reviewer);
  });

  it('creates an assistant with the exact reference, named after the profile', async () => {
    const { result } = renderEditor([plainAelix]);
    await startNew(result);
    choose(result, WRITER);
    choose(result, REVIEWER);
    expect(result.current.editName).toBe('Aelix · reviewer');

    await save(result);
    expect(bridge.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'Aelix · reviewer', agent_id: 'builtin-aelix', aelix_profile: REVIEWER })
    );
  });

  it('keeps a name the user typed when the profile changes', async () => {
    const { result } = renderEditor([plainAelix]);
    await startNew(result);
    act(() => result.current.setEditName('Security review'));
    choose(result, REVIEWER);
    choose(result, WRITER);
    expect(result.current.editName).toBe('Security review');
  });

  it('opens with the reference the host holds now, not the one in an older list', async () => {
    bridge.get.mockResolvedValue(detailOf({ ...reviewer, aelix_profile: REVIEWER_EDITED }));
    const { result } = renderEditor([plainAelix, reviewer]);
    await act(() => result.current.handleEdit(reviewer));
    expect(result.current.editAelixProfile).toEqual(REVIEWER_EDITED);
  });

  it('leaves the reference as it is when something else is edited', async () => {
    const { result } = renderEditor([plainAelix, reviewer]);
    await act(() => result.current.handleEdit(reviewer));
    act(() => result.current.setEditName('Renamed'));
    await save(result);
    expect(bridge.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: reviewer.id, name: 'Renamed', aelix_profile: REVIEWER })
    );
  });

  it('removes the reference when the user chooses no profile', async () => {
    const { result } = renderEditor([plainAelix, reviewer]);
    await act(() => result.current.handleEdit(reviewer));
    choose(result, null);
    act(() => result.current.setEditName('Plain Aelix'));
    await save(result);
    expect(bridge.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'Plain Aelix', aelix_profile: null })
    );
  });

  it.each([
    ['chooses no profile', (editor: Editor) => choose(editor, null)],
    [
      'moves the assistant to another agent',
      (editor: Editor) => act(() => editor.current.setEditAgent('agent-claude')),
    ],
  ])('asks for a new name when the user %s, because the old one promised the profile', async (_case, change) => {
    const { result } = renderEditor([plainAelix, reviewer]);
    await act(() => result.current.handleEdit(reviewer));
    change(result);
    expect(result.current.editName).toBe('');
    // Nothing is saved without a name.
    await save(result);
    expect(bridge.update).not.toHaveBeenCalled();
  });

  it('treats the name of a copy the same way, and leaves a name of the user alone', async () => {
    const { result } = renderEditor([plainAelix, reviewer]);
    await act(() => result.current.handleDuplicate(reviewer));
    expect(result.current.editName).toBe('Aelix · reviewer (Copy)');
    choose(result, null);
    expect(result.current.editName).toBe('');

    await act(() => result.current.handleEdit(reviewer));
    act(() => result.current.setEditName('Security review'));
    choose(result, null);
    expect(result.current.editName).toBe('Security review');
  });

  it('does not touch the name of the next assistant that is opened', async () => {
    const claude = aelixAssistant({ id: 'claude', name: 'Claude', agent_id: 'agent-claude', aelix_profile: null });
    const { result } = renderEditor([plainAelix, reviewer, claude]);
    await act(() => result.current.handleEdit(reviewer));
    bridge.get.mockResolvedValue(detailOf(claude));
    await act(() => result.current.handleEdit(claude));
    expect(result.current).toMatchObject({ editName: 'Claude', editAelixProfile: null, openedAelixProfile: null });
  });

  it('remembers the version the assistant had while the form changes', async () => {
    const { result } = renderEditor([plainAelix, reviewer]);
    await act(() => result.current.handleEdit(reviewer));
    choose(result, WRITER);
    expect(result.current.openedAelixProfile).toEqual(REVIEWER);
  });

  it('removes the reference when the assistant moves to another agent', async () => {
    const { result } = renderEditor([plainAelix, reviewer]);
    await act(() => result.current.handleEdit(reviewer));
    act(() => result.current.setEditAgent('agent-claude'));
    expect(result.current.editAelixProfile).toBeNull();

    act(() => result.current.setEditName('Claude'));
    await save(result);
    expect(bridge.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ agent_id: 'agent-claude', aelix_profile: null })
    );
  });

  it('gives a copy of the assistant the same reference', async () => {
    const { result } = renderEditor([plainAelix, reviewer]);
    await act(() => result.current.handleDuplicate(reviewer));
    await save(result);
    expect(bridge.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ aelix_profile: REVIEWER }));
  });

  it('sends nothing about profiles to a host that does not know them', async () => {
    const { aelix_profile: _listed, ...olderReviewer } = reviewer;
    const { aelix_profile: _detailed, ...olderDetail } = detailOf(reviewer);
    bridge.get.mockResolvedValue(olderDetail);
    const { result } = renderEditor([olderReviewer]);

    await startNew(result);
    act(() => result.current.setEditName('Plain'));
    await save(result);
    expect(bridge.create.mock.calls[0][0]).not.toHaveProperty('aelix_profile');

    await act(() => result.current.handleEdit(olderReviewer));
    await save(result);
    expect(bridge.update.mock.calls[0][0]).not.toHaveProperty('aelix_profile');
  });
});
