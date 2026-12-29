/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const getAssistantMock = vi.fn();
const getManagedAgentsMock = vi.fn();
const loadCatalogMock = vi.hoisted(() => vi.fn());

vi.mock('@/common', () => ({
  ipcBridge: {
    assistants: {
      get: {
        invoke: (...args: unknown[]) => getAssistantMock(...args),
      },
    },
    acpConversation: { getManagedAgents: { invoke: () => getManagedAgentsMock() } },
  },
}));

vi.mock('@/renderer/services/runtime/nativeAuth', async (original) => ({
  ...(await original<typeof import('@/renderer/services/runtime/nativeAuth')>()),
  loadNativeAuthCatalog: loadCatalogMock,
}));

import { resolveDefaultTeamAgentModel } from '@/renderer/pages/team/components/teamCreateModelResolver';

describe('resolveDefaultTeamAgentModel', () => {
  beforeEach(() => {
    getAssistantMock.mockReset();
    getManagedAgentsMock.mockReset().mockResolvedValue([]);
    loadCatalogMock.mockReset().mockResolvedValue(null);
  });

  it('prefers the assistant fixed default model over agent-level fallbacks', async () => {
    getAssistantMock.mockResolvedValue({
      defaults: {
        model: { mode: 'fixed', value: 'claude-sonnet-4-5-20250514' },
      },
      preferences: {
        last_model_id: 'claude-opus-4-1-20250805',
      },
    });

    await expect(
      resolveDefaultTeamAgentModel({
        assistant_id: 'assistant-fixed',
      })
    ).resolves.toBe('claude-sonnet-4-5-20250514');
  });

  it('uses the assistant remembered auto model before falling back to backend defaults', async () => {
    getAssistantMock.mockResolvedValue({
      defaults: {
        model: { mode: 'auto' },
      },
      preferences: {
        last_model_id: 'gemini-2.5-pro',
      },
    });

    await expect(
      resolveDefaultTeamAgentModel({
        assistant_id: 'assistant-auto',
      })
    ).resolves.toBe('gemini-2.5-pro');
  });

  it('leaves the model of an Aelix profile assistant to the profile, not to the last used one', async () => {
    getAssistantMock.mockResolvedValue({
      defaults: { model: { mode: 'auto' } },
      preferences: { last_model_id: 'fixture/last' },
      engine: { agent_id: 'builtin-aelix', agent: { type: 'acp', source: 'builtin', acp_backend: 'aelix' } },
      aelix_profile: { name: 'reviewer', scope: 'user', revision: `sha256:${'1'.repeat(64)}` },
    });

    await expect(resolveDefaultTeamAgentModel({ assistant_id: 'assistant-reviewer' })).resolves.toBe('default');
  });

  it('falls back to the assistant engine backend when no assistant-owned model is stored', async () => {
    getAssistantMock.mockResolvedValue({
      defaults: {
        model: { mode: 'auto' },
      },
      preferences: {
        last_model_id: undefined,
      },
      engine: {
        agent_id: 'cc126dd5',
        agent: {
          id: 'cc126dd5',
          type: 'acp',
          source: 'builtin',
          acp_backend: 'gemini',
        },
      },
    });

    await expect(
      resolveDefaultTeamAgentModel({
        assistant_id: 'assistant-gemini',
      })
    ).resolves.toBe('auto');
  });

  it('uses the provided assistant backend when detail lookup fails', async () => {
    getAssistantMock.mockRejectedValue(new Error('lookup failed'));

    await expect(
      resolveDefaultTeamAgentModel({
        assistant_id: 'assistant-gemini',
        assistant_backend: 'gemini',
      })
    ).resolves.toBe('auto');
  });

  it('returns an empty model for antigravity assistants resolved from engine details', async () => {
    getAssistantMock.mockResolvedValue({
      defaults: {
        model: { mode: 'auto' },
      },
      preferences: {
        last_model_id: undefined,
      },
      engine: {
        agent_id: 'agy-agent',
        agent: {
          id: 'agy-agent',
          type: 'acp',
          source: 'builtin',
          acp_backend: 'antigravity',
        },
      },
    });

    await expect(
      resolveDefaultTeamAgentModel({
        assistant_id: 'assistant-antigravity',
      })
    ).resolves.toBe('');
  });

  it('returns an empty model for the antigravity backend when detail lookup fails', async () => {
    getAssistantMock.mockRejectedValue(new Error('lookup failed'));

    await expect(
      resolveDefaultTeamAgentModel({
        assistant_id: 'assistant-antigravity',
        assistant_backend: 'antigravity',
      })
    ).resolves.toBe('');
  });

  describe('on Aelix', () => {
    const profile = { name: 'reviewer', scope: 'user', revision: `sha256:${'1'.repeat(64)}` };
    const assistant = (extra: object = {}) => ({
      defaults: { model: { mode: 'auto' } },
      preferences: {},
      engine: { agent_id: 'builtin-aelix', agent: { type: 'acp', source: 'builtin', acp_backend: 'aelix' } },
      ...extra,
    });
    /** The user is signed in at one provider. Native itself would take its second model. */
    const signedIn = (defaultModel: string | null = 'two') => ({
      defaultProvider: 'fixture',
      providers: [
        {
          id: 'fixture',
          name: 'Loopback',
          configured: true,
          source: 'stored',
          defaultModel,
          models: ['one', 'two'].map((id) => ({ id, name: id, endpoint: '', api: '', available: true })),
        },
      ],
    });
    const agentRow = (current_value: string) => ({
      id: 'builtin-aelix',
      config_options: [
        { id: 'model', category: 'model', type: 'select', current_value, options: [{ value: current_value }] },
      ],
    });
    const resolve = () => resolveDefaultTeamAgentModel({ assistant_id: 'mine', assistant_backend: 'aelix' });

    it('gives a member the model with which the start page would start a chat', async () => {
      getAssistantMock.mockResolvedValue(assistant());
      loadCatalogMock.mockResolvedValue(signedIn());
      getManagedAgentsMock.mockResolvedValue([{ id: 'other' }, agentRow('fixture/one')]);
      await expect(resolve()).resolves.toBe('fixture/two');
      // The agent knows a model that the settings do not see, for example that of an extension.
      getManagedAgentsMock.mockResolvedValue([{ id: 'other' }, agentRow('extension/live')]);
      await expect(resolve()).resolves.toBe('extension/live');
    });

    it.each([
      ['its fixed model', { defaults: { model: { mode: 'fixed', value: 'fixture/fixed' } } }, 'fixture/fixed'],
      ['the remembered model', { preferences: { last_model_id: 'fixture/last' } }, 'fixture/last'],
      ['the model of its profile', { aelix_profile: profile }, 'default'],
    ])('leaves a member %s', async (_which, extra, expected) => {
      getAssistantMock.mockResolvedValue(assistant(extra));
      loadCatalogMock.mockResolvedValue(signedIn());
      await expect(resolve()).resolves.toBe(expected);
      expect(loadCatalogMock).not.toHaveBeenCalled();
    });

    it.each([
      ['the settings cannot be read', null],
      ['no provider has a default', signedIn(null)],
    ])('names no model while %s', async (_case, catalog) => {
      getAssistantMock.mockResolvedValue(assistant());
      loadCatalogMock.mockResolvedValue(catalog);
      await expect(resolve()).resolves.toBe('default');
    });

    it('looks once for all members of a new Team, and again for the next one', async () => {
      getAssistantMock.mockResolvedValue(assistant());
      loadCatalogMock.mockResolvedValue(signedIn());
      await expect(Promise.all([resolve(), resolve(), resolve()])).resolves.toEqual(Array(3).fill('fixture/two'));
      expect(loadCatalogMock).toHaveBeenCalledTimes(1);
      loadCatalogMock.mockResolvedValue(signedIn('one'));
      await expect(resolve()).resolves.toBe('fixture/one');
    });
  });

  it('keeps the default placeholder for aionrs assistants', async () => {
    await expect(
      resolveDefaultTeamAgentModel({
        assistant_backend: 'aionrs',
      })
    ).resolves.toBe('default');
  });

  it('keeps the default placeholder for other ACP backends such as claude', async () => {
    await expect(
      resolveDefaultTeamAgentModel({
        assistant_backend: 'claude',
      })
    ).resolves.toBe('default');
  });
});
