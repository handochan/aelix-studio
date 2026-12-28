/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * How the assistants page shows an assistant that follows an Aelix profile.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Assistant } from '@/common/types/agent/assistantTypes';

const listAssistants = vi.hoisted(() => vi.fn<() => Promise<Assistant[]>>());
const getAssistant = vi.hoisted(() => vi.fn());

vi.mock('@/common', () => ({
  ipcBridge: {
    assistants: { list: { invoke: listAssistants }, get: { invoke: getAssistant } },
    acpConversation: { getAgents: { invoke: vi.fn(async () => []) } },
    conversation: { get: { invoke: vi.fn() } },
    fs: { listAvailableSkills: { invoke: vi.fn(async () => []) } },
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { profile?: string; defaultValue?: string }) =>
      values?.profile ? `${key}(${values.profile})` : (values?.defaultValue ?? key),
    i18n: { language: 'en-US' },
  }),
}));

vi.mock('@/common/config/configService', () => ({
  configService: { get: vi.fn(), set: vi.fn(), subscribe: () => () => undefined, whenReady: async () => {} },
}));
vi.mock('@/renderer/hooks/context/AuthContext', () => ({ onUserChange: () => () => undefined }));
vi.mock('@/renderer/hooks/assistant/useAssistantOrder', () => ({
  useAssistantOrder: () => ({ assistantOrder: [], setAssistantOrder: vi.fn() }),
}));
vi.mock('@/renderer/hooks/agent/useManagedAgents', () => ({
  useManagedAgentRuntimeCatalog: () => [
    {
      id: 'builtin-aelix',
      name: 'Aelix',
      agent_type: 'acp',
      agent_source: 'builtin',
      backend: 'aelix',
      enabled: true,
      installed: true,
      status: 'online',
      config_options: [
        {
          id: 'thinking',
          category: 'thought_level',
          type: 'select',
          current_value: 'high',
          options: [{ value: 'low' }, { value: 'high' }],
        },
      ],
    },
  ],
}));
vi.mock('@/renderer/hooks/agent/useModelProviderList', () => ({
  useModelProviderList: () => ({ providers: [], getAvailableModels: () => [] }),
  useProvidersQuery: () => ({ data: [] }),
}));
vi.mock('@/renderer/hooks/mcp/catalog', () => ({
  ensureBackendMcpCatalog: vi.fn(async () => ({ allServers: [] })),
}));
vi.mock('@/renderer/components/Markdown', () => ({ default: () => null }));
vi.mock('@/renderer/components/chat/EmojiPicker', () => ({
  default: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
vi.mock('@/renderer/pages/settings/components/SettingsPageWrapper', () => ({
  default: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));

import AssistantAvatar from '@/renderer/pages/settings/AssistantSettings/AssistantAvatar';
import AssistantSettings from '@/renderer/pages/settings/AssistantSettings';
import EnabledAssistantsList from '@/renderer/pages/settings/AssistantSettings/home/EnabledAssistantsList';
import MyAssistantCard from '@/renderer/pages/settings/AssistantSettings/home/MyAssistantCard';
import { resolveAgentLogo } from '@/renderer/utils/model/agentLogo';
import { aelixAssistant, installProfileHelper, REVIEWER, REVIEWER_EDITED, WRITER } from './helper';

const P = 'settings.aelixNative.assistantProfile';
const plainAelix = aelixAssistant({
  id: 'bare:builtin-aelix',
  source: 'generated',
  name: 'Aelix',
  aelix_profile: null,
});

const show = (ui: React.ReactElement, state?: unknown) =>
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <MemoryRouter initialEntries={[{ pathname: '/assistants', state }]}>{ui}</MemoryRouter>
    </SWRConfig>
  );
const listProps = {
  localeKey: 'en-US',
  onOpenDetail: vi.fn(),
  onToggleEnabled: vi.fn(),
  onStartChat: vi.fn(),
};

describe('an Aelix profile assistant on the assistants page', () => {
  let helper: ReturnType<typeof installProfileHelper>;

  beforeEach(() => {
    helper = installProfileHelper([REVIEWER, WRITER]);
    listAssistants.mockReset();
    getAssistant.mockReset().mockRejectedValue(new Error('no detail'));
  });

  afterEach(() => {
    cleanup();
    delete window.__studioNativeResources;
  });

  describe.each([
    ['card', (assistant: Assistant) => <MyAssistantCard {...listProps} assistant={assistant} onDelete={vi.fn()} />],
    [
      'row in the enabled list',
      (assistant: Assistant) => (
        <EnabledAssistantsList
          {...listProps}
          assistants={[assistant]}
          assistantOrder={[]}
          searchActive={false}
          onReorder={vi.fn()}
        />
      ),
    ],
  ])('as a %s', (_surface, surface) => {
    it('names the profile it follows', async () => {
      show(surface(aelixAssistant()));
      const badge = screen.getByTestId('assistant-profile-assistant-reviewer');
      expect(badge).toHaveTextContent(`${P}.badge(reviewer)`);
      await waitFor(() => expect(helper.listed()).toBe(1));
      await act(async () => {});
      expect(badge.querySelector('.i-icon-attention')).toBeNull();
    });

    it.each([
      ['changed', [REVIEWER_EDITED]],
      ['missing', [WRITER]],
    ])('warns when the profile is %s and says why', async (state, profiles) => {
      helper.state.profiles = profiles;
      show(surface(aelixAssistant()));
      const badge = screen.getByTestId('assistant-profile-assistant-reviewer');
      await waitFor(() => expect(badge.querySelector('.i-icon-attention')).not.toBeNull());

      const reason = `${P}.${state}(reviewer)`;
      fireEvent.mouseEnter(badge);
      expect(await screen.findByRole('tooltip')).toHaveTextContent(reason);
    });

    it('gives the reason to keyboard and screen reader users too', async () => {
      helper.state.profiles = [REVIEWER_EDITED];
      show(surface(aelixAssistant()));
      const badge = screen.getByTestId('assistant-profile-assistant-reviewer');
      expect(badge).toHaveAttribute('tabindex', '-1');
      const reason = `${P}.changed(reviewer)`;
      await waitFor(() => expect(badge).toHaveTextContent(reason));

      expect(badge).toHaveAttribute('tabindex', '0');
      fireEvent.focus(badge);
      expect(await screen.findByRole('tooltip')).toHaveTextContent(reason);
    });

    it('shows nothing about profiles for other assistants', async () => {
      show(surface(plainAelix));
      await act(async () => {});
      expect(screen.queryByTestId('assistant-profile-bare:builtin-aelix')).not.toBeInTheDocument();
      expect(helper.request).not.toHaveBeenCalled();
    });
  });

  it('wears the Aelix mark until the user gives it an avatar', () => {
    const mark = resolveAgentLogo({}, { backend: 'aelix' });
    expect(mark).toBeTruthy();
    const { container, unmount } = show(<AssistantAvatar assistant={aelixAssistant()} />);
    expect(container.querySelector('img')).toHaveAttribute('src', mark);
    unmount();

    const own = show(<AssistantAvatar assistant={aelixAssistant({ avatar: '🔎' })} />);
    expect(own.container).toHaveTextContent('🔎');
    expect(own.container.querySelector('img')).toBeNull();
  });

  describe('in its editor', () => {
    const openEditor = async (assistants: Assistant[], openAssistantId: string) => {
      listAssistants.mockResolvedValue(assistants);
      show(<AssistantSettings />, { openAssistantEditor: true, openAssistantId });
      return screen.findByTestId('assistant-card-defaults');
    };

    /** The row of the default configuration that explains when a last used value applies. */
    const rowWithRememberHint = (defaults: HTMLElement) =>
      within(defaults)
        .getByText(/^Remember last used only takes effect/)
        .closest('.items-start');

    it('shows the profile next to the agent, and that the profile sets the model', async () => {
      const defaults = await openEditor([plainAelix, aelixAssistant()], 'assistant-reviewer');
      expect(screen.getByTestId('select-assistant-aelix-profile')).toHaveTextContent('reviewer');
      const model = within(defaults).getByTestId('select-assistant-default-model');
      expect(model).toHaveTextContent(`${P}.fromProfile`);
      expect(within(defaults).getByTestId('select-assistant-default-thought-level')).toHaveTextContent(
        `${P}.fromProfile`
      );
      // The last used model does not apply, so the explanation moves to the permission.
      expect(rowWithRememberHint(defaults)).not.toContainElement(model);
    });

    it('returns to the version the assistant had when the same profile is chosen again', async () => {
      helper.state.profiles = [REVIEWER_EDITED];
      await openEditor([plainAelix, aelixAssistant()], 'assistant-reviewer');
      const choose = async (option: string) => {
        fireEvent.click(screen.getByTestId('select-assistant-aelix-profile'));
        const options = await screen.findAllByRole('option');
        fireEvent.click(options.find(({ textContent }) => textContent?.includes(option))!);
      };
      await screen.findByTestId('assistant-aelix-profile-changed');
      await choose(`${P}.none`);
      await waitFor(() => expect(screen.queryByTestId('assistant-aelix-profile-changed')).not.toBeInTheDocument());

      await choose('reviewer');
      expect(await screen.findByTestId('assistant-aelix-profile-changed')).toBeInTheDocument();
    });

    it('wears the same mark as in the lists', async () => {
      await openEditor([plainAelix, aelixAssistant()], 'assistant-reviewer');
      const identity = screen.getByTestId('assistant-card-identity');
      expect(identity.querySelector('img')).toHaveAttribute('src', resolveAgentLogo({}, { backend: 'aelix' }));
    });

    it('offers no profile while the host cannot start an assistant with one', async () => {
      const { aelix_profile: _aelix_profile, ...older } = aelixAssistant({ name: 'Older' });
      const defaults = await openEditor([older], 'assistant-reviewer');
      expect(screen.queryByTestId('select-assistant-aelix-profile')).not.toBeInTheDocument();
      const model = within(defaults).getByTestId('select-assistant-default-model');
      expect(model).not.toHaveTextContent(P);
      expect(rowWithRememberHint(defaults)).toContainElement(model);
      expect(helper.request).not.toHaveBeenCalled();
    });

    it.each([
      ['another agent', aelixAssistant({ id: 'claude', agent_id: 'agent-claude', aelix_profile: null })],
      ['the builtin Aelix assistant, whose identity is fixed', plainAelix],
    ])('offers no profile for %s', async (_case, assistant) => {
      await openEditor([plainAelix, aelixAssistant(), assistant], assistant.id);
      expect(screen.queryByTestId('select-assistant-aelix-profile')).not.toBeInTheDocument();
    });
  });
});
