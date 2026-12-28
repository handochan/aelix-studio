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
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  const at = (name: string): object =>
    new Proxy(
      {},
      {
        get: (_target, key) => {
          if (key === 'invoke') return async () => answers[name];
          if (key === 'on') return () => (): void => {};
          return at(name ? `${name}.${String(key)}` : String(key));
        },
      }
    );
  return { answers, ipcBridge: at('') };
});
vi.mock('@/common', () => ({ ipcBridge: host.ipcBridge }));
vi.mock('@/common/adapter/httpBridge', async (original) => ({
  ...(await original<typeof import('@/common/adapter/httpBridge')>()),
  httpRequest: async () => ({}),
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

describe('the way of a new user to a first model', () => {
  const requests: NativeAuthCommand[] = [];

  beforeEach(() => {
    host.answers['assistants.list'] = [
      assistant('bare:builtin-aelix', 'Aelix', 'builtin-aelix', 'acp'),
      assistant('bare:aion', 'Aion CLI', 'aion', 'aionrs'),
      assistant('aionui-assistant', 'AionUi Butler', 'aion', 'aionrs', 'builtin'),
    ];
    host.answers['mode.listProviders'] = [];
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
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <I18nextProvider i18n={i18n}>
          <MemoryRouter initialEntries={['/guid']}>
            <Link to='/guid'>first screen</Link>
            <Routes>
              <Route path='/guid' element={<GuidPage />} />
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

    // The first screen offers who can answer, and says what to do there.
    await screen.findByText('Aelix');
    expect(screen.getByText('Aion CLI')).toBeInTheDocument();
    expect(screen.queryByText('AionUi Butler')).not.toBeInTheDocument();
    expect(await screen.findByText(t('conversation.welcome.addModelToSend'))).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('guid-model-setup'));
    fireEvent.click(await screen.findByText(t('settings.pleaseSelectProvider')));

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
    fireEvent.click(within(form).getByText(t('settings.nativeAuth.exclusive')));
    fireEvent.click(within(form).getByRole('button', { name: t('settings.nativeAuth.saveKey') }));
    await waitFor(() => expect(requests.map(({ action }) => action)).toContain('setKey'));

    // Back on the first screen Aelix has a model.
    fireEvent.click(screen.getByText('first screen'));
    await screen.findByText('Aion CLI');
    await waitFor(() => expect(screen.queryByTestId('guid-model-setup')).not.toBeInTheDocument());
    expect(screen.queryByText(t('conversation.welcome.addModelToSend'))).not.toBeInTheDocument();
    expect(screen.getByText(t('conversation.welcome.selectModelToSend'))).toBeInTheDocument();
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
