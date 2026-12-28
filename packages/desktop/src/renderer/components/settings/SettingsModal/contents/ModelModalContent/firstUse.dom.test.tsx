/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 *
 * A new user, from the first screen to the first model, with the real pages and the real texts. This
 * walk once led in a circle: the first screen asked for a model, and the page that it opened showed one
 * strong button, which adds a model for Aion CLI or asks a Butler that has no model itself.
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createInstance, type i18n as I18n } from 'i18next';
import React from 'react';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeAuthCatalog, NativeAuthCommand } from '@aionui/web-host';
import { supportedLanguages } from '@/common/config/i18n-config.json';
import type { Assistant } from '@/common/types/agent/assistantTypes';

/** Every Host call answers with nothing unless the test gives an answer for it. */
const host = vi.hoisted(() => {
  const answers: Record<string, unknown> = {};
  const calls: [string, unknown][] = [];
  const at = (name: string): object =>
    new Proxy(
      {},
      {
        get: (_target, key) => {
          if (key === 'invoke')
            return async (request: unknown) => {
              calls.push([name, request]);
              return answers[name];
            };
          if (key === 'on') return () => (): void => {};
          return at(name ? `${name}.${String(key)}` : String(key));
        },
      }
    );
  return { answers, calls, ipcBridge: at(''), userChanges: [] as (() => void)[] };
});
vi.mock('@/common', () => ({ ipcBridge: host.ipcBridge }));
vi.mock('@/common/adapter/httpBridge', async (original) => ({
  ...(await original<typeof import('@/common/adapter/httpBridge')>()),
  httpRequest: async () => ({}),
}));
vi.mock('@/renderer/hooks/context/AuthContext', async (original) => ({
  ...(await original<typeof import('@/renderer/hooks/context/AuthContext')>()),
  onUserChange: (handler: () => void) => {
    host.userChanges.push(handler);
    return () => {};
  },
}));
vi.mock('@/renderer/hooks/context/ThemeContext', () => ({
  useThemeContext: () => ({ theme: 'light', fontScale: 1 }),
}));

import GuidPage from '@/renderer/pages/guid/GuidPage';
import { SettingsViewModeProvider } from '../../settingsViewContext';
import ModelModalContent from './index';

const LOCALES = 'packages/desktop/src/renderer/services/i18n/locales';
const textsOf = (language: string): Record<string, Record<string, unknown>> =>
  Object.fromEntries(
    readdirSync(path.join(LOCALES, language))
      .filter((file) => file.endsWith('.json'))
      .map((file) => [
        path.basename(file, '.json'),
        JSON.parse(readFileSync(path.join(LOCALES, language, file), 'utf8')) as Record<string, unknown>,
      ])
  );
const translate = async (language: string): Promise<I18n> => {
  const i18n = createInstance().use(initReactI18next);
  await i18n.init({ lng: language, resources: { [language]: { translation: textsOf(language) } } });
  return i18n;
};

const assistant = (
  id: string,
  name: string,
  agent_id: string,
  type: string,
  source: Assistant['source'] = 'generated'
): Partial<Assistant> => ({
  id,
  name,
  agent_id,
  source,
  agent: { type, source: 'internal' },
  agent_status: 'online',
  enabled: true,
  sort_order: 0,
  name_i18n: {},
  description_i18n: {},
  models: [],
  prompts: [],
  prompts_i18n: {},
  aelix_profile: null,
});

const catalog = (configured: boolean): NativeAuthCatalog => ({
  root: '/home',
  authPath: '/home/auth.json',
  modelsPath: '/home/models.json',
  revision: configured ? 'two' : 'one',
  concurrentLegacyMutation: false,
  appliesAt: 'new_session',
  defaultProvider: 'openai',
  providers: [
    {
      id: 'openai',
      name: 'OpenAI',
      configured,
      source: configured ? 'stored' : null,
      oauth: false,
      defaultModel: 'fast',
      models: [{ id: 'fast', name: 'Fast', endpoint: '', api: 'openai-completions', available: configured }],
    },
  ],
});

/** An assistant for which nothing is remembered yet. */
const detail = {
  defaults: Object.fromEntries(
    ['model', 'permission', 'thought_level', 'skills', 'mcps'].map((name) => [name, { mode: 'auto' }])
  ),
  preferences: {},
  capabilities: {},
  prompts: { recommended: [] as string[], recommended_i18n: {} },
};

const renderApp = (i18n: I18n) =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <I18nextProvider i18n={i18n}>
        <MemoryRouter initialEntries={['/guid']}>
          <Link to='/guid'>first screen</Link>
          <Link to='/settings/model'>settings</Link>
          <Routes>
            <Route path='/guid' element={<GuidPage />} />
            <Route path='/conversation/chat' element={<p>the chat</p>} />
            <Route
              path='/settings/model'
              element={
                <SettingsViewModeProvider value='page'>
                  <ModelModalContent />
                </SettingsViewModeProvider>
              }
            />
          </Routes>
        </MemoryRouter>
      </I18nextProvider>
    </SWRConfig>
  );

describe('the way of a new user to a first model', () => {
  const requests: NativeAuthCommand[] = [];

  beforeEach(() => {
    host.answers['assistants.list'] = [
      assistant('bare:builtin-aelix', 'Aelix', 'builtin-aelix', 'acp'),
      assistant('bare:aion', 'Aion CLI', 'aion', 'aionrs'),
      assistant('aionui-assistant', 'AionUi Butler', 'aion', 'aionrs', 'builtin'),
    ];
    host.answers['mode.listProviders'] = [];
    host.answers['assistants.get'] = detail;
    host.answers['conversation.create'] = { id: 'chat' };
    host.answers['conversation.ensureRuntime'] = {
      config_options: [
        {
          id: 'model',
          category: 'model',
          type: 'select',
          current_value: 'openai/fast',
          options: [{ value: 'openai/fast' }],
        },
      ],
    };
    host.calls.length = 0;
    sessionStorage.clear();
    let configured = false;
    requests.length = 0;
    window.__studioNativeAuth = {
      request: async (command) => {
        requests.push(command);
        if (command.action === 'setKey') configured = true;
        return { ok: true, data: catalog(configured) };
      },
    };
    vi.stubGlobal('matchMedia', () => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete window.__studioNativeAuth;
  });

  it.each(['en-US', 'ko-KR'])('leads to a provider for Aelix and back (%s)', async (language) => {
    const i18n = await translate(language);
    const t = (key: string): string => i18n.t(key);
    renderApp(i18n);

    // The first screen offers who can answer, and says what to do there.
    await screen.findByText('Aelix');
    expect(screen.getByText('Aion CLI')).toBeInTheDocument();
    expect(screen.queryByText('AionUi Butler')).not.toBeInTheDocument();
    expect(await screen.findByText(t('conversation.welcome.addModelToSend'))).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('guid-model-setup'));
    expect(await screen.findByText(t('settings.pleaseSelectProvider'))).toBeInTheDocument();

    // Neither Enter nor the pale arrow can send yet. Both say so at the text, which stays.
    expect(screen.queryByTestId('guid-missing-model')).not.toBeInTheDocument();
    const box = screen.getByTestId('guid-input');
    fireEvent.change(box, { target: { value: 'My first question' } });
    if (language === 'ko-KR') fireEvent.click(screen.getByTestId('guid-send-hint'));
    else fireEvent.keyDown(box, { key: 'Enter' });
    const notice = await screen.findByTestId('guid-missing-model');
    expect(notice).toHaveTextContent(t('conversation.welcome.addModelToSend'));
    expect(box).toHaveValue('My first question');
    fireEvent.click(
      within(notice).getByRole('button', { name: t('conversation.agentError.actions.openModelSettings') })
    );

    // On the page the form for Aelix comes first, and only that form has a strong button.
    const form = await screen.findByTestId('native-provider-settings');
    expect(await within(form).findByText('/home/auth.json')).toBeInTheDocument();
    expect(within(screen.getByTestId('model-header')).queryAllByRole('button')).toEqual([]);
    const strong = [...document.querySelectorAll('.arco-btn-primary')];
    expect(strong.map((button) => button.textContent)).toEqual([t('settings.nativeAuth.startConversation')]);
    expect(form).toContainElement(strong[0] as HTMLElement);
    const forAionCli = screen.getByTestId('btn-add-aion-model');
    expect(forAionCli).toHaveTextContent('Aion CLI');
    expect(forAionCli).toHaveClass('arco-btn-secondary');
    expect(form.compareDocumentPosition(forAionCli)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByText(t('settings.noConfiguredModels'))).toBeInTheDocument();
    // Without the Butler one way is left, so the button takes it instead of opening a menu.
    fireEvent.click(forAionCli);
    expect(await screen.findByText(t('settings.modelPlatform'))).toBeInTheDocument();
    expect(screen.queryByText(t('settings.talkToButler.addViaChat'))).not.toBeInTheDocument();

    // The user does what the texts say.
    fireEvent.click(within(form).getByLabelText(t('settings.nativeAuth.provider')));
    fireEvent.click(await screen.findByText('OpenAI'));
    fireEvent.change(within(form).getByLabelText(t('settings.nativeAuth.key')), { target: { value: 'synthetic' } });
    const save = within(form).getByRole('button', { name: t('settings.nativeAuth.saveKey') });
    fireEvent.click(save);
    expect(within(form).getByText(t('settings.nativeAuth.exclusiveFirst'))).toBeInTheDocument();
    expect(requests.map(({ action }) => action)).not.toContain('setKey');
    fireEvent.click(within(form).getByText(t('settings.nativeAuth.exclusive')));
    fireEvent.click(save);
    expect(
      await within(form).findByText(i18n.t('settings.nativeAuth.keySaved', { provider: 'OpenAI' }))
    ).toBeInTheDocument();
    expect(requests.filter(({ action }) => action === 'setKey')).toHaveLength(1);

    // Back on the first screen the text is still there, Aelix has the model of the settings, and Enter sends.
    fireEvent.click(screen.getByText('first screen'));
    expect(await screen.findByDisplayValue('My first question')).toBe(screen.getByTestId('guid-input'));
    expect(await screen.findByText('Fast')).toBeInTheDocument();
    expect(screen.queryByTestId('guid-missing-model')).not.toBeInTheDocument();
    expect(screen.queryByText(t('conversation.welcome.selectModelToSend'))).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('guid-input'), { key: 'Enter' });
    expect(await screen.findByText('the chat')).toBeInTheDocument();
    expect(host.calls.filter(([name]) => name === 'conversation.create')).toEqual([
      [
        'conversation.create',
        expect.objectContaining({
          assistant: expect.objectContaining({
            id: 'bare:builtin-aelix',
            conversation_overrides: expect.objectContaining({ model: 'openai/fast' }),
          }),
          extra: expect.objectContaining({ studio_initial_model: 'openai/fast' }),
        }),
      ],
    ]);
    expect(sessionStorage.getItem('acp_initial_message_chat')).toContain('My first question');
  });

  it('always shows a model for Aelix, also after a pick by hand and a look at another assistant', async () => {
    const signedIn = catalog(true);
    signedIn.providers[0].models.push({ ...signedIn.providers[0].models[0], id: 'slow', name: 'Slow' });
    window.__studioNativeAuth = { request: async () => ({ ok: true, data: signedIn }) };
    host.answers['assistants.list'] = [
      assistant('bare:builtin-aelix', 'Aelix', 'builtin-aelix', 'acp'),
      assistant('helper', 'Helper', 'builtin-aelix', 'acp', 'user'),
    ];
    renderApp(await translate('en-US'));
    const label = () => document.querySelector('.guid-model-label')?.textContent;
    const look = async (name: string) => {
      fireEvent.click(await screen.findByText(name));
      await act(async () => {});
      await waitFor(() => expect(label()).toBe('Fast'));
    };
    // From the second look on, the page knows the details of both and does not pass through "loading".
    await look('Helper');
    await look('Aelix');
    fireEvent.click(screen.getByText('Fast'));
    fireEvent.click(await screen.findByText('Slow'));
    await waitFor(() => expect(label()).toBe('Slow'));
    await look('Helper');
    await look('Aelix');
  });

  it.each(['on the start page', 'in the settings'])(
    'does not show the text to the next person after signing out %s',
    async (where) => {
      renderApp(await translate('en-US'));
      await screen.findByText('Aelix');
      const open = async (link: string, testId: string) => {
        fireEvent.click(screen.getByText(link));
        return screen.findByTestId(testId);
      };
      const write = () =>
        fireEvent.change(screen.getByTestId('guid-input'), { target: { value: 'Something private' } });
      write();
      await open('settings', 'native-provider-settings');
      expect(await open('first screen', 'guid-input')).toHaveValue('Something private');

      if (where === 'in the settings') await open('settings', 'native-provider-settings');
      // The app tells that the user changed, and closes the page after it.
      for (const changed of host.userChanges) changed();
      if (where === 'on the start page') await open('settings', 'native-provider-settings');
      expect(await open('first screen', 'guid-input')).toHaveValue('');

      // The next person has the same comfort.
      write();
      await open('settings', 'native-provider-settings');
      expect(await open('first screen', 'guid-input')).toHaveValue('Something private');
    }
  );

  it('keeps the text when Aion CLI has no model, and leads to the settings too', async () => {
    const i18n = await translate('en-US');
    renderApp(i18n);
    fireEvent.click(await screen.findByText('Aion CLI'));
    const box = screen.getByTestId('guid-input');
    fireEvent.change(box, { target: { value: 'My first question' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    const notice = await screen.findByTestId('guid-missing-model');
    expect(notice).toHaveTextContent(i18n.t('conversation.noModelConfigured'));
    expect(box).toHaveValue('My first question');
    // Another assistant without a model needs something else.
    fireEvent.click(screen.getByText('Aelix'));
    await waitFor(() => expect(notice).toHaveTextContent(i18n.t('conversation.welcome.addModelToSend')));
    fireEvent.click(screen.getByText('Aion CLI'));
    fireEvent.click(within(await screen.findByTestId('guid-missing-model')).getByRole('button'));
    expect(await screen.findByTestId('native-provider-settings')).toBeInTheDocument();
    expect(host.calls.filter(([name]) => name === 'conversation.create')).toEqual([]);
  });

  it.each(supportedLanguages)('names the steps and Aion CLI in %s', (language) => {
    const { settings, conversation } = textsOf(language) as {
      settings: Record<string, string>;
      conversation: { welcome: Record<string, string>; agentError: { codes: Record<string, never> } };
    };
    const refused = conversation.agentError.codes['USER_AGENT_OPERATION_REFUSED'] as {
      modelSelectionRequired: Record<string, string>;
    };
    for (const text of [conversation.welcome.addModelToSend, refused.modelSelectionRequired.noModelsBody]) {
      expect(text).toContain(settings.model);
      expect(text).toContain('API');
    }
    for (const key of ['addAionModel', 'noConfiguredModels', 'modelDescription'])
      expect(settings[key]).toContain('Aion CLI');
    expect(settings.aionModelsOptional).toContain('Aelix');
  });
});
