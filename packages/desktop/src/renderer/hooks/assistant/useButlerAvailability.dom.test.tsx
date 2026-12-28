/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IProvider } from '@/common/config/storage';
import type { Assistant } from '@/common/types/agent/assistantTypes';

const host = vi.hoisted(() => ({
  assistants: vi.fn(),
  providers: vi.fn(),
  setState: vi.fn(),
  put: vi.fn(),
  talkToButler: vi.fn(),
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    assistants: { list: { invoke: host.assistants }, setState: { invoke: host.setState } },
    mode: { listProviders: { invoke: host.providers } },
  },
}));
vi.mock('@/common/adapter/httpBridge', async (original) => ({
  ...(await original<typeof import('@/common/adapter/httpBridge')>()),
  httpRequest: host.put,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));
vi.mock('./useTalkToButler', () => ({ useTalkToButler: () => host.talkToButler }));

import { configService } from '@/common/config/configService';
import TalkToButlerButton from '@/renderer/components/base/TalkToButlerButton';
import { useCustomAgentsLoader } from '@/renderer/pages/guid/hooks/useCustomAgentsLoader';
import EnabledAssistantsList from '@/renderer/pages/settings/AssistantSettings/home/EnabledAssistantsList';
import MyAssistantsList from '@/renderer/pages/settings/AssistantSettings/home/MyAssistantsList';
import OfficialAssistantsGrid from '@/renderer/pages/settings/AssistantSettings/home/OfficialAssistantsGrid';
import { useAssistantEditor } from './useAssistantEditor';
import { useButlerCanAnswer, useButlerOffered } from './useButlerAvailability';

const assistant = (id: string, extra: Partial<Assistant> = {}): Assistant => ({
  id,
  name: id,
  name_i18n: {},
  description_i18n: {},
  source: 'generated',
  enabled: true,
  sort_order: 0,
  agent_id: 'aion',
  agent: { type: 'aionrs', source: 'internal' },
  agent_status: 'online',
  enabled_skills: [],
  custom_skill_names: [],
  disabled_builtin_skills: [],
  context_i18n: {},
  prompts: [],
  prompts_i18n: {},
  models: [],
  team_selectable: true,
  deletable: false,
  ...extra,
});
const butler = assistant('aionui-assistant', { source: 'builtin' });
const aion = assistant('bare:aion');
const official = assistant('cowork', { source: 'builtin' });
const provider = (extra: Partial<IProvider> = {}): IProvider =>
  ({ id: 'one', name: 'One', platform: 'custom', base_url: '', api_key: 'k', models: ['fast'], ...extra }) as IProvider;

const wrapper = ({ children }: React.PropsWithChildren) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
    {children}
  </SWRConfig>
);
const availability = () =>
  renderHook(() => ({ answers: useButlerCanAnswer(), offered: useButlerOffered() }), { wrapper });

beforeEach(() => {
  host.assistants.mockReset().mockResolvedValue([aion, butler, official]);
  host.providers.mockReset().mockResolvedValue([]);
  host.setState.mockReset().mockResolvedValue(undefined);
  host.put.mockReset().mockResolvedValue(undefined);
  host.talkToButler.mockReset();
  configService.reset();
});
afterEach(cleanup);

describe('whether the Butler can answer', () => {
  it.each<[string, Assistant[], IProvider[], boolean]>([
    ['no model for Aion CLI', [butler], [], false],
    ['a model for Aion CLI', [butler], [provider()], true],
    [
      'a model, with the prefix that built-in ids can have',
      [{ ...butler, id: 'builtin-aionui-assistant' }],
      [provider()],
      true,
    ],
    ['a provider without a model', [butler], [provider({ models: [] })], false],
    ['only a provider that is switched off', [butler], [provider({ enabled: false })], false],
    ['only a model that is switched off', [butler], [provider({ model_enabled: { fast: false } })], false],
    ['a Butler that is switched off, which asking it switches on', [{ ...butler, enabled: false }], [provider()], true],
    [
      'a Butler that the user moved to another agent',
      [{ ...butler, agent: { type: 'acp', source: 'builtin', acp_backend: 'claude' } }],
      [],
      true,
    ],
    ['a Butler whose agent is missing', [{ ...butler, agent_status: 'missing' }], [provider()], false],
    ['a Host that names no agent', [{ ...butler, agent: undefined }], [], false],
    ['no Butler', [aion], [provider()], false],
  ])('with %s', async (_case, assistants, providers, expected) => {
    host.assistants.mockResolvedValue(assistants);
    host.providers.mockResolvedValue(providers);
    const { result } = availability();
    expect(result.current).toEqual({ answers: undefined, offered: undefined });
    await waitFor(() => expect(result.current).toEqual({ answers: expected, offered: expected }));
  });

  it.each(['assistants', 'providers'] as const)('is a no when the list of %s cannot be read', async (list) => {
    host.providers.mockResolvedValue([provider()]);
    host[list].mockRejectedValue(new Error('unreachable'));
    const { result } = availability();
    await waitFor(() => expect(result.current).toEqual({ answers: false, offered: false }));
  });

  it('offers a Butler that the user switched on by hand, but does not send anybody to it', async () => {
    configService.setLocal('assistants.butlerSwitchedOn', true);
    const { result } = availability();
    await waitFor(() => expect(result.current).toEqual({ answers: false, offered: true }));
  });
});

describe('the assistants of the first screen', () => {
  const lists = () => {
    const seen: string[][] = [];
    renderHook(() => seen.push(useCustomAgentsLoader().assistants.map(({ id }) => id)), { wrapper });
    // What the page chooses from: every list that is not empty, without repetitions.
    return () => [...new Set(seen.filter((ids) => ids.length).map((ids) => ids.join()))];
  };

  it('leaves out the Butler while it cannot answer, from the first list on', async () => {
    let answer: (providers: IProvider[]) => void = () => {};
    host.providers.mockReturnValue(new Promise<IProvider[]>((resolve) => (answer = resolve)));
    const shown = lists();
    await act(async () => {});
    expect(shown()).toEqual([]);
    await act(async () => answer([]));
    expect(shown()).toEqual(['bare:aion,cowork']);
  });

  it.each([
    ['who has a model for Aion CLI', () => host.providers.mockResolvedValue([provider()])],
    ['who switched it on by hand', () => configService.setLocal('assistants.butlerSwitchedOn', true)],
  ])('keeps the Butler for a user %s, from the first list on', async (_who, prepare) => {
    prepare();
    const shown = lists();
    await waitFor(() => expect(shown()).toEqual(['bare:aion,aionui-assistant,cowork']));
  });

  it('does not wait for the models when the Butler is switched off', async () => {
    host.providers.mockReturnValue(new Promise(() => {}));
    host.assistants.mockResolvedValue([aion, { ...butler, enabled: false }]);
    const shown = lists();
    await waitFor(() => expect(shown()).toEqual(['bare:aion,aionui-assistant']));
  });
});

describe('the buttons that open the Butler', () => {
  const button = (extra: Partial<React.ComponentProps<typeof TalkToButlerButton>> = {}) =>
    render(<TalkToButlerButton label='Add' chatLabel='Add via chat' prompt='Help me' data-testid='add' {...extra} />, {
      wrapper,
    });
  const read = () => act(async () => {});

  it('leave out the chat while the Butler cannot answer; what remains needs no menu', async () => {
    const onManual = vi.fn();
    button({ onManual, manualLabel: 'Add manually' });
    await read();
    fireEvent.click(screen.getByTestId('add'));
    expect(onManual).toHaveBeenCalledOnce();
    expect(screen.queryByText('Add via chat')).not.toBeInTheDocument();
    expect(screen.queryByText('Add manually')).not.toBeInTheDocument();
  });

  it('offer both ways when it can', async () => {
    host.providers.mockResolvedValue([provider()]);
    const onManual = vi.fn();
    button({ onManual, manualLabel: 'Add manually' });
    await read();
    fireEvent.click(screen.getByTestId('add'));
    expect(onManual).not.toHaveBeenCalled();
    expect(await screen.findByText('Add manually')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Add via chat'));
    expect(host.talkToButler).toHaveBeenCalledExactlyOnceWith({ prompt: 'Help me', files: undefined });
  });

  it('keep a chat that is not one with the Butler, and the other actions', async () => {
    const onChat = vi.fn();
    const json = vi.fn();
    button({ onChat, extraActions: [{ key: 'json', label: 'From JSON', onClick: json }] });
    await read();
    fireEvent.click(screen.getByTestId('add'));
    fireEvent.click(await screen.findByText('From JSON'));
    expect(json).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId('add'));
    fireEvent.click(await screen.findByText('Add via chat'));
    expect(onChat).toHaveBeenCalledOnce();
  });

  it('are not there when nothing is left to offer', async () => {
    button();
    await read();
    expect(screen.queryByTestId('add')).not.toBeInTheDocument();
  });
});

describe('the assistants page', () => {
  const list = {
    localeKey: 'en-US',
    onOpenDetail: vi.fn(),
    onOpenSettings: vi.fn(),
    onDuplicate: vi.fn(),
    onDelete: vi.fn(),
    onToggleEnabled: vi.fn(),
    onStartChat: vi.fn(),
    onGoOfficial: vi.fn(),
  };
  const assistants = [aion, butler, official];

  it.each([
    [
      'the enabled ones',
      <EnabledAssistantsList
        {...list}
        assistants={assistants}
        assistantOrder={[]}
        searchActive={false}
        onReorder={vi.fn()}
      />,
    ],
    ['the official ones', <OfficialAssistantsGrid {...list} assistants={assistants} />],
  ])('starts no chat with a Butler that cannot answer from %s', async (_which, view) => {
    const { rerender, unmount } = render(view, { wrapper });
    await act(async () => {});
    expect(screen.getByTestId('switch-enabled-aionui-assistant')).toBeInTheDocument();
    expect(screen.queryByTestId('btn-chat-aionui-assistant')).not.toBeInTheDocument();
    expect(screen.getByTestId('btn-chat-cowork')).toBeInTheDocument();
    act(() => configService.setLocal('assistants.butlerSwitchedOn', true));
    rerender(view);
    expect(screen.getByTestId('btn-chat-aionui-assistant')).toBeInTheDocument();
    unmount();
  });

  it('creates the first own assistant with the form while the Butler cannot answer', async () => {
    const onCreate = vi.fn();
    const view = <MyAssistantsList {...list} assistants={[]} onCreate={onCreate} />;
    render(view, { wrapper }).unmount();
    const { unmount } = render(view, { wrapper });
    await act(async () => {});
    expect(screen.getByTestId('created-empty-create')).toHaveTextContent('settings.talkToButler.createManually');
    fireEvent.click(screen.getByTestId('created-empty-create'));
    expect(onCreate).toHaveBeenCalledOnce();
    unmount();

    host.providers.mockResolvedValue([provider()]);
    render(view, { wrapper });
    await waitFor(() =>
      expect(screen.getByTestId('created-empty-create')).toHaveTextContent('settings.customEmptyCreate')
    );
    fireEvent.click(screen.getByTestId('created-empty-create'));
    expect(host.talkToButler).toHaveBeenCalledOnce();
    expect(onCreate).toHaveBeenCalledOnce();
  });

  it('remembers that the user switched the Butler on or off, and nothing for the others', async () => {
    const message = { success: vi.fn(), error: vi.fn(), warning: vi.fn() };
    const { result } = renderHook(
      () =>
        useAssistantEditor({
          localeKey: 'en-US',
          activeAssistant: null,
          setActiveAssistantId: vi.fn(),
          loadAssistants: async () => {},
          assistants: [],
          assistantOrder: [],
          setAssistantOrder: async () => {},
          message: message as unknown as Parameters<typeof useAssistantEditor>[0]['message'],
        }),
      { wrapper }
    );
    await act(() => result.current.handleToggleEnabled(official, true));
    expect(configService.get('assistants.butlerSwitchedOn')).toBeUndefined();
    for (const enabled of [false, true]) {
      await act(() => result.current.handleToggleEnabled(butler, enabled));
      expect(configService.get('assistants.butlerSwitchedOn')).toBe(enabled);
    }
    expect(host.put).toHaveBeenLastCalledWith(
      'PUT',
      '/api/settings/client',
      { 'assistants.butlerSwitchedOn': true },
      expect.anything()
    );
  });
});
