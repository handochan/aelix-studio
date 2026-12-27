/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The user's terminal CLI in Settings › Agent Extensions (Studio #165), through the whole screen
 * with a fake helper: what is asked before anything runs, what is then sent, and how each end is
 * told. The helper itself and a real `aelix` are covered in `packages/web-host`.
 */

import type {
  ExtensionEntry,
  ExtensionOperation,
  ExtensionSettingsState,
  StudioExtensionsReply,
  StudioExtensionsRequest,
  TerminalChangeResult,
  TerminalCliEnvironment,
  TerminalCliListing,
  TerminalSelection,
} from '@aionui/web-host';
import english from '@/renderer/services/i18n/locales/en-US/settings.json';
import korean from '@/renderer/services/i18n/locales/ko-KR/settings.json';
import { Message } from '@arco-design/web-react';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/renderer/hooks/context/AuthContext', () => ({
  useAuth: (): { user: null } => ({ user: null }),
  onUserChange: () => () => {},
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    application: { systemInfo: { invoke: async () => ({ platform: 'darwin' }) } },
    dialog: { showOpen: { invoke: async (): Promise<string[]> => ['/host/wheels/aelix_notes-1.0-py3-none-any.whl'] } },
  },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key),
  }),
}));
vi.mock('../../../components/SettingsPageWrapper', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import OperationView from '../dialogs/OperationView';
import AgentExtensionsSettings from '../index';
import { failureKey, operationFailureKey, TERMINAL_TEXTS } from '../messages';
import { resetShownOperation } from '../state/operation';
import { repositoryName } from '../state/secrets';

// The screen answers through several async steps and dialog animations: room for a loaded runner.
configure({ asyncUtilTimeout: 8000 });
const LONG = process.env.CI ? 60_000 : 30_000;

const T = 'settings.agentExtensions.terminal';
const ID = 'e'.repeat(32);
const LOCATION = '~/.local/share/uv/tools/aelix';

const environment = (extra: Partial<TerminalCliEnvironment> = {}): TerminalCliEnvironment => ({
  status: 'listed',
  id: ID,
  location: LOCATION,
  foundBy: ['uv_tool'],
  launchers: ['~/.local/bin/aelix'],
  nativeVersion: '0.1.1',
  extensions: [{ name: 'memory', distribution: 'aelix-memory', version: '0.4.0', reference: 'aelix_memory:setup' }],
  issues: [],
  truncated: false,
  ...extra,
});
const row = (key: string, label: string, extra: Partial<TerminalSelection> = {}): TerminalSelection => ({
  key,
  label,
  identities: [label],
  on: true,
  inForce: true,
  refusal: null,
  problem: null,
  ...extra,
});

/** How a change ends: its last phase (with a code after a colon) and what else the operation says then. */
type End = { phase: string; terminal?: TerminalChangeResult } & Partial<Pick<ExtensionOperation, 'detail' | 'output'>>;

let host: {
  settings: ExtensionSettingsState['settings'];
  listing: TerminalCliListing;
  extensions: ExtensionEntry[];
  /** How the changes asked for end, in order; or a code that refuses one at once. */
  ends: (End | { code: string })[];
  requests: StudioExtensionsRequest[];
};

/** A fake helper behind the desktop channel: a change runs until its first poll, then ends as told. */
function fakeHelper(): void {
  const running = new Map<string, { action: ExtensionOperation['action']; end: End }>();
  const reply = (body: Record<string, unknown>): StudioExtensionsReply =>
    ({ ...body, transport: 'secure' }) as unknown as StudioExtensionsReply;
  window.__studioExtensions = {
    request: vi.fn(async (command: StudioExtensionsRequest) => {
      host.requests.push(command);
      const { action } = command;
      if (action === 'get_settings')
        return reply({
          ok: true,
          data: {
            settings: host.settings,
            credentialMode: 'memory-only',
            hasSavedCredentials: false,
            unreadable: false,
            onlineInstallLocked: false,
          },
        });
      if (action === 'list')
        return reply({
          ok: true,
          data: {
            current: 'g1',
            previous: null,
            revision: 1,
            appliesAt: 'next_adapter_start',
            rollbackAvailable: false,
            extensions: host.extensions,
          },
        });
      if (action === 'list_terminal') return reply({ ok: true, data: host.listing });
      if (action === 'terminal_release') {
        host.listing = { ...host.listing, environments: [environment()] };
        return reply({ ok: true, data: host.listing });
      }
      if (action === 'poll') {
        const { end, action: started } = running.get(command.operationId)!;
        const [phase, code] = end.phase.split(':');
        return reply({
          ok: true,
          data: { ...end, operationId: command.operationId, action: started, phase, ...(code ? { code } : {}) },
        });
      }
      const end = host.ends.shift() ?? { phase: 'completed', terminal: { environmentId: ID, changes: [] } };
      if ('code' in end) return reply({ ok: false, code: end.code });
      const operationId = `op-${running.size + 1}`;
      running.set(operationId, { action: action as ExtensionOperation['action'], end });
      return reply({ ok: true, data: { operationId, action, phase: 'checking' } });
    }),
  };
}

/** What was sent for the terminal CLI, beyond reading its list from files. */
const sent = () => host.requests.filter((request) => request.action.startsWith('terminal_'));
const settle = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

/** Open the screen and the section, folded under its summary line. */
const open = async (): Promise<HTMLElement> => {
  render(<AgentExtensionsSettings />);
  fireEvent.click(await screen.findByText(new RegExp(`${T}\\.summary`)));
  return (await screen.findAllByTestId('terminal-environment'))[0];
};
/** The confirmation that asks now (never one that was answered and is still leaving). */
const asking = (): Promise<HTMLElement> =>
  waitFor(() => {
    const dialog = document.querySelector<HTMLElement>('[data-testid="terminal-confirm"][data-open="true"]');
    if (!dialog) throw new Error('nothing is asked');
    return dialog;
  });
const answer = async (go: boolean): Promise<void> => {
  const button = go ? new RegExp(`${T}\\.confirm\\.ok\\.`) : 'settings.agentExtensions.actions.cancel';
  fireEvent.click(within(await asking()).getByText(button, { selector: 'button span' }));
};
/** The operation dialog once its change ended. */
const ended = async (): Promise<HTMLElement> => {
  await screen.findByTestId('operation-close');
  return screen.getByTestId('operation-view');
};
const close = async (): Promise<void> => {
  fireEvent.click(await screen.findByTestId('operation-close'));
  await waitFor(() => expect(screen.queryByTestId('operation-close')).toBeNull());
};
/** Read the state of the first environment, which turns the given rows on or off. */
const readState = async (selections: TerminalSelection[]): Promise<void> => {
  host.ends.push({ phase: 'completed', terminal: { environmentId: ID, changes: [], selections } });
  fireEvent.click(screen.getAllByTestId('terminal-check-state')[0]);
  await answer(true);
  await ended();
  await close();
};

beforeEach(() => {
  resetShownOperation();
  vi.spyOn(Message, 'error').mockImplementation(() => () => {});
  host = {
    settings: { onlineInstall: true, proxy: null, proxyAuthentication: false, privateGit: false },
    listing: {
      environments: [environment()],
      globalExtensions: { location: '~/.aelix/agent/extensions', status: 'absent', extensions: [], truncated: false },
      searched: ['~/.local/share/uv/tools'],
      truncated: false,
      timedOut: false,
    },
    extensions: [],
    ends: [],
    requests: [],
  };
  fakeHelper();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.__studioExtensions;
});

describe('opening the screen', () => {
  it('runs nothing of the terminal CLI, and offers changes only where Studio can make them', async () => {
    host.listing.environments.push(
      environment({ status: 'not_a_venv', id: undefined, location: '/usr/bin/python3', extensions: [] }),
      environment({ status: 'no_cli', id: undefined, location: '~/.local/pipx/venvs/other', extensions: [] })
    );
    await open();
    const [listed, outside, without] = screen.getAllByTestId('terminal-environment');
    for (const action of ['terminal-check-state', 'terminal-install', 'terminal-remove']) {
      expect(within(listed).getByTestId(action)).toBeEnabled();
      expect(within(outside).queryByTestId(action)).toBeNull();
    }
    // Why not, said where there is an aelix that Studio cannot change.
    expect(within(listed).queryByTestId('terminal-unmanaged')).toBeNull();
    expect(within(outside).getByTestId('terminal-unmanaged')).toHaveTextContent(`${T}.unmanaged`);
    expect(within(without).queryByTestId('terminal-unmanaged')).toBeNull();
    await settle();
    expect(sent()).toEqual([]);
  });

  it('says what can be done with global entries, which are not removed here', async () => {
    host.listing.globalExtensions = {
      location: '~/.aelix/agent/extensions',
      status: 'listed',
      extensions: [{ name: 'notes.py', kind: 'file' }],
      truncated: false,
    };
    await open();
    expect(screen.getByTestId('terminal-global-hint')).toHaveTextContent(`${T}.globalHint`);
  });
});

describe('the state, and turning extensions off and on', () => {
  it(
    'reads the state only when asked and confirmed, and shows aelix’s own reasons',
    async () => {
      const listed = await open();
      fireEvent.click(within(listed).getByTestId('terminal-check-state'));
      const dialog = await asking();
      expect(within(dialog).getByTestId('terminal-confirm-runs')).toHaveTextContent(`${T}.confirm.runs.state`);
      expect(within(dialog).getByTestId('terminal-confirm-location')).toHaveTextContent(LOCATION);
      // Reading changes nothing: there is nothing to say about undoing it.
      expect(within(dialog).queryByText(`${T}.confirm.noUndo`)).toBeNull();
      await answer(false);
      await settle();
      expect(sent()).toEqual([]);

      await readState([row('k1', 'memory'), row('k2', 'guardrail', { refusal: 'built-in: stays on' })]);
      expect(sent()).toEqual([{ action: 'terminal_state', environmentId: ID, confirmed: true }]);
      const [memory, builtIn] = await screen.findAllByTestId('terminal-selection');
      expect(within(memory).getByRole('switch')).toBeEnabled();
      expect(within(builtIn).getByRole('switch')).toBeDisabled();
      expect(builtIn).toHaveTextContent('built-in: stays on');
    },
    LONG
  );

  it.each([false, true])(
    'asks before turning an extension on (%s) that the CLI runs with its extensions, then shows the new state',
    async (enabled) => {
      await open();
      await readState([row('k1', 'memory', { on: !enabled })]);
      host.ends.push({
        phase: 'completed',
        terminal: { environmentId: ID, changes: [], selections: [row('k1', 'memory', { on: enabled })] },
      });
      fireEvent.click(await screen.findByRole('switch', { name: 'memory' }));
      const dialog = await asking();
      expect(dialog).toHaveTextContent(`${T}.confirm.body.${enabled ? 'enable' : 'disable'}`);
      expect(within(dialog).getByTestId('terminal-confirm-runs')).toHaveTextContent(`${T}.confirm.runs.change`);
      expect(within(dialog).getByText(`${T}.confirm.noUndo`)).toBeInTheDocument();
      expect(sent()).toHaveLength(1);
      await answer(true);
      expect(await ended()).toHaveTextContent(`${T}.result.done.terminal_set_enabled`);
      expect(sent().at(-1)).toEqual({
        action: 'terminal_set_enabled',
        environmentId: ID,
        key: 'k1',
        enabled,
        confirmed: true,
      });
      await close();
      expect(screen.getByRole('switch', { name: 'memory' }).getAttribute('aria-checked')).toBe(String(enabled));
    },
    LONG
  );

  it.each<{ what: string; press: () => HTMLElement; end: End }>([
    {
      what: 'a change that was sent and not confirmed',
      press: () => screen.getByRole('switch', { name: 'memory' }),
      end: {
        phase: 'failed:SELECTION_NOT_CONFIRMED',
        terminal: { environmentId: ID, changes: [], selections: [row('k1', 'memory')] },
      },
    },
    {
      what: 'an extension that is gone, told without a result',
      press: () => screen.getByRole('switch', { name: 'memory' }),
      end: { phase: 'failed:NOT_FOUND' },
    },
    {
      what: 'a removal, which changes what there is to turn on',
      press: () => screen.getByTestId('terminal-remove'),
      end: { phase: 'completed', terminal: { environmentId: ID, exitCode: 0, changes: [], cliStarts: true } },
    },
  ])(
    'shows no state read before $what',
    async ({ press, end }) => {
      await open();
      await readState([row('k1', 'memory')]);
      expect(screen.getByTestId('terminal-selections')).toBeInTheDocument();
      host.ends.push(end);
      fireEvent.click(press());
      await answer(true);
      await ended();
      await waitFor(() => expect(screen.queryByTestId('terminal-selections')).toBeNull());
    },
    LONG
  );
});

describe('an environment something still runs in', () => {
  const held = {
    heldBy: [
      { pid: 4242, name: 'python' },
      { pid: 4243, name: '' },
    ],
  };

  it(
    'names what runs, takes no change, and is unlocked only after a confirmation that names it too',
    async () => {
      host.listing.environments = [environment(held)];
      const listed = await open();
      expect(within(listed).getByTestId('terminal-held')).toHaveTextContent(
        `python (4242), ${T}.unnamedProcess (4243)`
      );
      for (const action of ['terminal-check-state', 'terminal-install', 'terminal-remove'])
        expect(within(listed).getByTestId(action)).toBeDisabled();
      fireEvent.click(within(listed).getByTestId('terminal-release'));
      const dialog = await asking();
      expect(dialog).toHaveTextContent(`${T}.confirm.body.release`);
      expect(dialog).toHaveTextContent('python (4242)');
      // What can go wrong is said; that Studio cannot undo a change is not what is asked here.
      expect(within(dialog).getByTestId('terminal-confirm-runs')).toHaveTextContent(`${T}.confirm.runs.release`);
      expect(within(dialog).queryByText(`${T}.confirm.noUndo`)).toBeNull();
      await answer(false);
      await settle();
      expect(sent()).toEqual([]);

      fireEvent.click(within(listed).getByTestId('terminal-release'));
      await answer(true);
      // The answer is the list as it is then.
      await waitFor(() => expect(screen.queryByTestId('terminal-held')).toBeNull());
      expect(sent()).toEqual([{ action: 'terminal_release', environmentId: ID, confirmed: true }]);
      expect(screen.getByTestId('terminal-install')).toBeEnabled();
    },
    LONG
  );

  it(
    'shows what holds it when a change is refused for that',
    async () => {
      await open();
      host.ends.push({ code: 'TERMINAL_STILL_RUNNING' });
      host.listing = { ...host.listing, environments: [environment(held)] };
      fireEvent.click(screen.getByTestId('terminal-remove'));
      await answer(true);
      expect(await screen.findByTestId('terminal-held')).toBeInTheDocument();
      expect(Message.error).toHaveBeenCalledWith(failureKey('TERMINAL_STILL_RUNNING'));
    },
    LONG
  );
});

describe('installing and removing', () => {
  const typeName = async (name: string): Promise<void> => {
    fireEvent.change(await screen.findByTestId('install-name'), { target: { value: name } });
    fireEvent.click(screen.getByTestId('install-submit'));
  };

  it(
    'installs into the environment chosen, after naming it, the package and what runs',
    async () => {
      host.ends.push({
        phase: 'completed',
        terminal: {
          environmentId: ID,
          exitCode: 0,
          changes: [{ name: 'aelix-notes', before: null, after: '1.0.0' }],
          cliStarts: true,
        },
      });
      const listed = await open();
      fireEvent.click(within(listed).getByTestId('terminal-install'));
      expect(await screen.findByTestId('install-terminal-location')).toHaveTextContent(LOCATION);
      await typeName('aelix-notes');
      const dialog = await asking();
      expect(dialog).toHaveTextContent('"subject":"aelix-notes"');
      expect(within(dialog).getByTestId('terminal-confirm-runs')).toHaveTextContent(`${T}.confirm.runs.install`);
      expect(sent()).toEqual([]);
      await answer(true);
      const view = await ended();
      expect(sent()).toEqual([
        {
          action: 'terminal_install',
          environmentId: ID,
          source: { kind: 'index', name: 'aelix-notes' },
          confirmed: true,
        },
      ]);
      expect(host.requests.some((request) => request.action === 'install')).toBe(false);
      expect(within(view).getByTestId('terminal-result-done')).toHaveClass('arco-alert-success');
      expect(within(view).getByTestId('terminal-result-changes')).toHaveTextContent('aelix-notes');
    },
    LONG
  );

  it(
    'installs into Studio again once the terminal dialog was closed, however it is opened next',
    async () => {
      host.extensions = [
        {
          name: 'pinned-one',
          distribution: 'pinned-one',
          version: '1.0.0',
          reference: 'pinned_one:setup',
          origin: { kind: 'index', indexUrl: 'https://pypi.org/simple' },
          status: 'ready',
          upgrade: 'pinned',
        } as ExtensionEntry,
      ];
      const listed = await open();
      fireEvent.click(within(listed).getByTestId('terminal-install'));
      expect(await screen.findByText(`${T}.installTitle`)).toBeInTheDocument();
      fireEvent.click(screen.getByText('settings.agentExtensions.actions.cancel', { selector: 'button span' }));
      await waitFor(() => expect(screen.queryByTestId('install-name')).toBeNull());
      // A pinned Studio extension offers another version: the same dialog, for Studio's own runtime.
      fireEvent.click(screen.getByTestId('agent-extension-upgrade'));
      fireEvent.click(await screen.findByText('settings.agentExtensions.upgrade.installOther'));
      expect(await screen.findByText('settings.agentExtensions.install.title')).toBeInTheDocument();
      expect(screen.queryByTestId('install-terminal-location')).toBeNull();
      host.ends.push({ phase: 'switched' });
      fireEvent.click(screen.getByTestId('install-submit'));
      await waitFor(() => expect(host.requests.some((request) => request.action === 'install')).toBe(true));
      expect(sent()).toEqual([]);
    },
    LONG
  );

  it(
    'says on the Git tab what is not offered there yet, and names the revision to confirm',
    async () => {
      const listed = await open();
      fireEvent.click(within(listed).getByTestId('terminal-install'));
      fireEvent.click(await screen.findByTestId('install-git-tab'));
      expect(await screen.findByTestId('install-terminal-git')).toHaveTextContent(
        failureKey('TERMINAL_GIT_SUBDIRECTORY')
      );
      expect(screen.getByLabelText('settings.agentExtensions.install.subdirectory')).toBeDisabled();
      fireEvent.change(screen.getByTestId('install-git-url'), {
        target: { value: 'https://git.example/pack.git@v1' },
      });
      fireEvent.click(screen.getByTestId('install-submit'));
      expect(await asking()).toHaveTextContent('"subject":"https://git.example/pack.git@v1"');
    },
    LONG
  );

  it(
    'offers no Git install into the terminal CLI while private Git is on',
    async () => {
      host.settings = { ...host.settings, privateGit: true };
      const listed = await open();
      fireEvent.click(within(listed).getByTestId('terminal-install'));
      fireEvent.click(await screen.findByTestId('install-git-tab'));
      expect(await screen.findByTestId('install-terminal-git')).toHaveTextContent(failureKey('TERMINAL_PRIVATE_GIT'));
      expect(screen.getByTestId('install-git-url')).toBeDisabled();
      expect(screen.getByTestId('install-submit')).toBeDisabled();
    },
    LONG
  );

  it(
    'tells a failed removal as it is: the exit code, what went anyway, and that it stays',
    async () => {
      host.ends.push({
        phase: 'failed:INSTALLER_FAILED',
        detail: ['aelix extension remove ended with exit code 1'],
        output: 'ERROR: the installer said why',
        terminal: {
          environmentId: ID,
          exitCode: 1,
          changes: [{ name: 'aelix-memory', before: '0.4.0', after: null }],
          cliStarts: false,
          unverified: ['METADATA_PROBLEMS'],
        },
      });
      await open();
      fireEvent.click(screen.getByTestId('terminal-remove'));
      const dialog = await asking();
      expect(within(dialog).getByTestId('terminal-confirm-runs')).toHaveTextContent(`${T}.confirm.runs.remove`);
      await answer(true);
      const view = await ended();
      expect(sent()).toEqual([{ action: 'terminal_remove', environmentId: ID, name: 'memory', confirmed: true }]);
      expect(within(view).getByTestId('operation-failure')).toHaveTextContent(
        'settings.agentExtensions.errors.INSTALLER_FAILED'
      );
      expect(within(view).queryByTestId('terminal-result-done')).toBeNull();
      fireEvent.click(within(view).getByText('settings.agentExtensions.runtime.details'));
      expect(await within(view).findByText('aelix extension remove ended with exit code 1')).toBeInTheDocument();
      expect(within(view).getByTestId('terminal-result-exit')).toHaveTextContent('"code":1');
      expect(within(view).getByTestId('terminal-result-changes')).toHaveTextContent('aelix-memory');
      expect(within(view).getByText(`${T}.result.noRollback`)).toBeInTheDocument();
      expect(within(view).getByTestId('terminal-result-broken')).toBeInTheDocument();
      expect(within(view).getByTestId('terminal-result-unverified')).toHaveTextContent(
        `${T}.result.unverified.METADATA_PROBLEMS`
      );
      // The terminal list is read again.
      await waitFor(() =>
        expect(host.requests.filter((request) => request.action === 'list_terminal').length).toBeGreaterThan(1)
      );
    },
    LONG
  );

  it(
    'asks again before an install that ran once is sent again with new proxy credentials',
    async () => {
      host.settings = { ...host.settings, proxy: 'http://proxy.corp:3128', proxyAuthentication: true };
      host.ends.push({ phase: 'failed:PROXY_CREDENTIALS_REJECTED' });
      const listed = await open();
      fireEvent.click(within(listed).getByTestId('terminal-install'));
      await typeName('aelix-notes');
      await answer(true);
      fireEvent.change(await screen.findByTestId('credentials-username'), { target: { value: 'ops' } });
      fireEvent.change(screen.getByTestId('credentials-password'), { target: { value: 'wrong' } });
      fireEvent.click(screen.getByTestId('credentials-submit'));
      await ended();
      fireEvent.click(await screen.findByTestId('operation-retry'));
      expect(await asking()).toHaveTextContent('"subject":"aelix-notes"');
      await answer(false);
      await settle();
      expect(sent()).toHaveLength(1);
    },
    LONG
  );
});

describe('how a terminal change is told', () => {
  const operation = (extra: Partial<ExtensionOperation>): ExtensionOperation => ({
    operationId: 'op',
    action: 'terminal_install',
    phase: 'failed',
    ...extra,
  });
  const show = (extra: Partial<ExtensionOperation>) =>
    render(<OperationView operation={operation(extra)} onCancel={vi.fn()} onClose={vi.fn()} />);

  it('is no plain success while something of it is in doubt', () => {
    show({
      phase: 'completed',
      terminal: { environmentId: ID, exitCode: 0, changes: [], unverified: ['PROCESSES_REMAINING'] },
    });
    expect(screen.getByTestId('terminal-result-done')).not.toHaveClass('arco-alert-success');
    expect(screen.getByTestId('terminal-result-unverified')).toHaveClass('arco-alert-warning');
  });

  it('says what an installer left holds the environment, and what an extension left does not', () => {
    const terminal: TerminalChangeResult = {
      environmentId: ID,
      changes: [],
      unverified: ['PROCESSES_REMAINING'],
      processes: [{ pid: 4242, name: 'node' }],
    };
    show({ phase: 'completed', action: 'terminal_state', terminal });
    expect(screen.getByTestId('terminal-result-unverified')).toHaveTextContent(`${T}.result.extensionProcesses`);
    expect(screen.getByTestId('terminal-result-unverified')).toHaveTextContent('node (4242)');
    cleanup();
    // One that left its process group shows no name.
    show({ phase: 'completed', action: 'terminal_install', terminal: { ...terminal, processes: [] } });
    expect(screen.getByTestId('terminal-result-unverified')).toHaveTextContent(
      `${T}.result.unverified.PROCESSES_REMAINING`
    );
    expect(screen.getByTestId('terminal-result-unverified')).toHaveTextContent(`${T}.unnamedProcess`);
  });

  it('does not say that nothing changed when that could not be read', () => {
    show({
      code: 'TIMEOUT',
      terminal: { environmentId: ID, changes: [], unverified: ['AFTER_UNREADABLE', 'HEALTH_NOT_CHECKED'] },
    });
    expect(screen.queryByText(`${T}.result.noChanges`)).toBeNull();
    expect(screen.getAllByTestId('terminal-result-unverified')).toHaveLength(2);
  });

  it('says what stopping leaves, which is not "nothing changed"', () => {
    show({ phase: 'cancelled', code: 'CANCELLED', terminal: { environmentId: ID, changes: [] } });
    expect(screen.getByText(`${T}.result.cancelled`)).toBeInTheDocument();
    expect(screen.queryByText('settings.agentExtensions.progress.cancelled')).toBeNull();
  });

  it('uses its own text where the general one speaks of Studio’s runtime', () => {
    const terminal: TerminalChangeResult = { environmentId: ID, changes: [] };
    const result = { terminal };
    expect(operationFailureKey(operation({ code: 'REQUEST_MISMATCH', ...result }))).toBe(
      `${T}.errors.REQUEST_MISMATCH`
    );
    // Refused before the install, startup code is told as for Studio; found after it, it is there.
    expect(operationFailureKey(operation({ code: 'STARTUP_CODE' }))).toBe(failureKey('STARTUP_CODE'));
    expect(operationFailureKey(operation({ code: 'STARTUP_CODE', ...result }))).toBe(`${T}.errors.STARTUP_CODE`);
    // Nothing is saved by reading the state.
    const unconfirmed = { code: 'SELECTION_NOT_CONFIRMED' as const, ...result };
    expect(operationFailureKey(operation({ action: 'terminal_state', ...unconfirmed }))).toBe(
      `${T}.errors.STATE_NOT_CONFIRMED`
    );
    expect(operationFailureKey(operation({ action: 'terminal_set_enabled', ...unconfirmed }))).toBe(
      failureKey('SELECTION_NOT_CONFIRMED')
    );
    // A Studio change keeps the general text.
    expect(operationFailureKey(operation({ action: 'install', code: 'REQUEST_MISMATCH' }))).toBe(
      failureKey('REQUEST_MISMATCH')
    );
  });

  it('has every terminal text, and one that says what changed stays', () => {
    const texts: Record<string, string> = english.agentExtensions.terminal.errors;
    expect(TERMINAL_TEXTS.filter((name) => typeof texts[name] !== 'string')).toEqual([]);
    expect(texts.REQUEST_MISMATCH).toMatch(/stays in this environment/);
  });

  it('says plainly that the CLI and its extensions run to apply the change (2026-12-27 decision)', () => {
    expect(korean.agentExtensions.terminal.confirm.runs.change).toContain(
      '그 CLI에 설치된 확장을 실행해 변경을 적용합니다'
    );
    expect(english.agentExtensions.terminal.confirm.runs.change).toContain(
      'runs the terminal CLI (aelix) and the extensions installed in it to apply the change'
    );
  });
});

describe('naming a repository in a confirmation', () => {
  it.each([
    ['https://git.example/owner/pack.git', 'https://git.example/owner/pack.git'],
    ['https://git.example/owner/pack.git@v1.2', 'https://git.example/owner/pack.git@v1.2'],
    ['git+https://git.example/pack.git@main', 'git+https://git.example/pack.git@main'],
    ['https://ops:s3cret@git.example/pack.git@v1', 'https://git.example/pack.git@v1'],
    ['git@git.example:owner/pack.git', 'pack.git'],
    ['https://ops@s3cret@git.example/pack.git', 'https://git.example/pack.git'],
    ['https://git.example/x@s3cret@v1', 'v1'],
  ])('shows %s as %s', (url, shown) => {
    expect(repositoryName(url)).toBe(shown);
    expect(repositoryName(url)).not.toContain('s3cret');
  });
});
