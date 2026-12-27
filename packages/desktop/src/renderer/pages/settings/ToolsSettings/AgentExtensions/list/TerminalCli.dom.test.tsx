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
import { shownAddress } from '../state/secrets';
import { HELD_INTERVAL_MS } from '../state/useAgentExtensions';

// The screen answers through several async steps and dialog animations: room for a loaded runner.
configure({ asyncUtilTimeout: 8000 });
const LONG = process.env.CI ? 60_000 : 30_000;

const T = 'settings.agentExtensions.terminal';
const ID = 'e'.repeat(32);
const LOCATION = '~/.local/share/uv/tools/aelix';
const LOCK = 'lock-1';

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

/** Another aelix of the same user, which can be changed as well: the second one listed. */
const OTHER = { id: 'f'.repeat(32), location: '~/Library/Application Support/pipx/venvs/aelix' };
const other = (extra: Partial<TerminalCliEnvironment> = {}): TerminalCliEnvironment =>
  environment({ ...OTHER, foundBy: ['pipx'], launchers: [], ...extra });

/** How a change ends: its last phase (with a code after a colon) and what else the operation says then. */
type End = { phase: string; terminal?: TerminalChangeResult } & Partial<Pick<ExtensionOperation, 'detail' | 'output'>>;

let host: {
  settings: ExtensionSettingsState['settings'];
  listing: TerminalCliListing;
  extensions: ExtensionEntry[];
  /** How the changes asked for end, in order; or a code that refuses one at once. */
  ends: (End | { code: string })[];
  /** A change goes on until this is called. */
  hold?: Promise<void>;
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
        // As the helper does it: only the lock that is named goes.
        const environments = host.listing.environments.map(({ heldBy, ...rest }) =>
          heldBy && heldBy.lock !== command.lock ? { ...rest, heldBy } : rest
        );
        host.listing = { ...host.listing, environments };
        return reply({ ok: true, data: host.listing });
      }
      if (action === 'poll') {
        await host.hold;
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
/** Read the state of an environment, the first one unless told, which turns the given rows on or off. */
const readState = async (selections: TerminalSelection[], index = 0): Promise<void> => {
  const environmentId = host.listing.environments[index].id ?? '';
  host.ends.push({ phase: 'completed', terminal: { environmentId, changes: [], selections } });
  fireEvent.click(screen.getAllByTestId('terminal-check-state')[index]);
  await answer(true);
  await ended();
  await close();
};
/** The part of the screen for the environment at `index`. */
const listed = (index: number): HTMLElement => screen.getAllByTestId('terminal-environment')[index];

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
      environment({ status: 'no_cli', id: undefined, location: '~/.local/pipx/venvs/other', extensions: [] }),
      environment({ status: 'unreadable', id: undefined, location: '~/.local/share/uv/tools/x', extensions: [] })
    );
    await open();
    const [listed, outside, without, unreadable] = screen.getAllByTestId('terminal-environment');
    for (const action of ['terminal-check-state', 'terminal-install', 'terminal-remove']) {
      expect(within(listed).getByTestId(action)).toBeEnabled();
      expect(within(outside).queryByTestId(action)).toBeNull();
    }
    // Why not, said where there is an aelix that Studio cannot change.
    expect(within(listed).queryByTestId('terminal-unmanaged')).toBeNull();
    expect(within(outside).getByTestId('terminal-unmanaged')).toHaveTextContent(`${T}.unmanaged`);
    expect(within(without).queryByTestId('terminal-unmanaged')).toBeNull();
    // This one has an environment of its own: that is not why it cannot be changed.
    expect(within(unreadable).queryByTestId('terminal-unmanaged')).toBeNull();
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

      await readState([
        row('k1', 'memory', { identities: ['memory', 'aelix-memory'], problem: 'manifest: no such hook' }),
        row('k2', 'guardrail', { identities: ['guardrail', 'builtin:guardrail'], refusal: 'built-in: stays on' }),
        // Off by default, although nothing saved says so: what a run does counts, not the saved value.
        row('k3', 'agents', { refusal: 'built-in: off', on: true, inForce: false }),
      ]);
      expect(sent()).toEqual([{ action: 'terminal_state', environmentId: ID, confirmed: true }]);
      const [memory, builtIn, agents] = await screen.findAllByTestId('terminal-selection');
      expect(within(memory).getByRole('switch')).toBeEnabled();
      // Its package, by which the list above names it, and the problem aelix reports.
      expect(memory).toHaveTextContent('aelix-memory');
      expect(memory).toHaveTextContent('manifest: no such hook');
      expect(within(builtIn).getByRole('switch')).toBeDisabled();
      expect(within(builtIn).getByRole('switch')).toBeChecked();
      expect(builtIn).toHaveTextContent('built-in: stays on');
      // A name of aelix's own that nothing else here shows is no help.
      expect(builtIn).not.toHaveTextContent('builtin:guardrail');
      expect(within(agents).getByRole('switch')).toBeDisabled();
      expect(within(agents).getByRole('switch')).not.toBeChecked();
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
      // aelix keeps on and off once for all of the user's environments.
      expect(within(dialog).getByTestId('terminal-confirm-shared')).toHaveTextContent(`${T}.confirm.shared`);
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

  it(
    'shows no state another environment was read in once an extension was turned off: they share the setting',
    async () => {
      host.listing.environments.push(other());
      await open();
      await readState([row('k1', 'memory')], 1);
      await readState([row('k1', 'memory')]);
      expect(screen.getAllByTestId('terminal-selections')).toHaveLength(2);
      const selections = [row('k1', 'memory', { on: false })];
      host.ends.push({ phase: 'completed', terminal: { environmentId: ID, changes: [], selections } });
      fireEvent.click(within(listed(0)).getByRole('switch', { name: 'memory' }));
      await answer(true);
      await ended();
      await waitFor(() => expect(within(listed(1)).queryByTestId('terminal-selections')).toBeNull());
      expect(within(listed(0)).getByRole('switch', { name: 'memory' })).not.toBeChecked();
    },
    LONG
  );

  it(
    'shows no state from before the user read the list again',
    async () => {
      await open();
      await readState([row('k1', 'memory')]);
      // Removed in the terminal meanwhile.
      host.listing = { ...host.listing, environments: [environment({ extensions: [] })] };
      fireEvent.click(screen.getByTestId('terminal-refresh'));
      await waitFor(() => expect(screen.queryByTestId('terminal-extension')).toBeNull());
      expect(screen.queryByTestId('terminal-selections')).toBeNull();
    },
    LONG
  );

  it(
    'shows no state from before the extensions changed, once a removal has read the list again',
    async () => {
      host.listing.environments.push(other());
      await open();
      await readState([row('k1', 'memory')], 1);
      await readState([row('k1', 'memory')]);
      // Replaced in the terminal meanwhile, in the first environment only.
      const [memory] = environment().extensions;
      const now = environment({ extensions: [{ ...memory, version: '0.5.0' }] });
      host.listing = { ...host.listing, environments: [now, other()] };
      fireEvent.click(within(listed(0)).getByTestId('terminal-remove'));
      await answer(false);
      expect(listed(0)).toHaveTextContent('0.5.0');
      expect(within(listed(0)).queryByTestId('terminal-selections')).toBeNull();
      expect(within(listed(1)).getByTestId('terminal-selections')).toBeInTheDocument();
    },
    LONG
  );

  it(
    'shows the state just read, also when the extensions had changed since the list was',
    async () => {
      host.listing.environments.push(other());
      await open();
      await readState([row('k1', 'memory')], 1);
      host.listing = {
        ...host.listing,
        environments: [environment({ extensions: [] }), other({ extensions: [] })],
      };
      await readState([row('k2', 'guardrail')]);
      expect(within(listed(0)).getByRole('switch', { name: 'guardrail' })).toBeInTheDocument();
      expect(within(listed(1)).queryByTestId('terminal-selections')).toBeNull();
    },
    LONG
  );

  it.each(['CONNECTION_LOST', 'UNAVAILABLE'])(
    'reads the list again, and drops the state, when the answer to a change was lost (%s)',
    async (code) => {
      await open();
      await readState([row('k1', 'memory')]);
      const lists = () => host.requests.filter((request) => request.action === 'list_terminal').length;
      const before = lists();
      host.ends.push({ code });
      fireEvent.click(screen.getByRole('switch', { name: 'memory' }));
      await answer(true);
      await waitFor(() => expect(screen.queryByTestId('terminal-selections')).toBeNull());
      expect(Message.error).toHaveBeenCalledWith(failureKey(code));
      expect(lists()).toBe(before + 1);
    },
    LONG
  );
});

describe('an environment something still runs in', () => {
  const processes = [
    { pid: 4242, name: 'python' },
    { pid: 4243, name: '' },
  ];
  const held = { heldBy: { lock: LOCK, processes } };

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
      // The answer is the list as it is then. Only the lock that was shown is released.
      await waitFor(() => expect(screen.queryByTestId('terminal-held')).toBeNull());
      expect(sent()).toEqual([{ action: 'terminal_release', lock: LOCK, confirmed: true }]);
      expect(screen.getByTestId('terminal-install')).toBeEnabled();
    },
    LONG
  );

  it(
    'asks about what runs there now, not about what the list said before',
    async () => {
      host.listing.environments = [environment(held)];
      await open();
      const later = { lock: 'lock-2', processes: [{ pid: 5151, name: 'uv' }] };
      host.listing = { ...host.listing, environments: [environment({ heldBy: later })] };
      fireEvent.click(screen.getByTestId('terminal-release'));
      const dialog = await asking();
      expect(dialog).toHaveTextContent('uv (5151)');
      expect(dialog).not.toHaveTextContent('python (4242)');
      await answer(true);
      await waitFor(() => expect(screen.queryByTestId('terminal-held')).toBeNull());
      expect(sent()).toEqual([{ action: 'terminal_release', lock: 'lock-2', confirmed: true }]);
    },
    LONG
  );

  it(
    'releases nothing, and says why, when another lock took its place while the question was open',
    async () => {
      host.listing.environments = [environment(held)];
      await open();
      fireEvent.click(screen.getByTestId('terminal-release'));
      await asking();
      const later = { lock: 'lock-2', processes: [{ pid: 5151, name: 'uv' }] };
      host.listing = { ...host.listing, environments: [environment({ heldBy: later })] };
      await answer(true);
      await waitFor(() => expect(Message.error).toHaveBeenCalledWith(failureKey('TERMINAL_LOCK_CHANGED')));
      expect(screen.getByTestId('terminal-held')).toHaveTextContent('uv (5151)');
      expect(sent()).toEqual([{ action: 'terminal_release', lock: LOCK, confirmed: true }]);
    },
    LONG
  );

  it(
    'shows no state from before the extensions changed, once an environment was unlocked',
    async () => {
      host.listing.environments = [environment(held), other()];
      await open();
      await readState([row('k1', 'memory')], 1);
      fireEvent.click(screen.getByTestId('terminal-release'));
      await asking();
      expect(within(listed(1)).getByTestId('terminal-selections')).toBeInTheDocument();
      host.listing = { ...host.listing, environments: [environment(held), other({ extensions: [] })] };
      await answer(true);
      await waitFor(() => expect(screen.queryByTestId('terminal-held')).toBeNull());
      expect(within(listed(1)).queryByTestId('terminal-selections')).toBeNull();
    },
    LONG
  );

  it(
    'asks nothing when all of it has ended meanwhile, and shows the environment unlocked',
    async () => {
      host.listing.environments = [environment(held)];
      await open();
      host.listing = { ...host.listing, environments: [environment()] };
      fireEvent.click(screen.getByTestId('terminal-release'));
      await waitFor(() => expect(screen.queryByTestId('terminal-held')).toBeNull());
      await settle();
      expect(document.querySelector('[data-testid="terminal-confirm"][data-open="true"]')).toBeNull();
      expect(sent()).toEqual([]);
    },
    LONG
  );

  it(
    'shows it unlocked by itself once nothing runs there any more, and then reads no more',
    async () => {
      host.listing.environments = [environment(held)];
      await open();
      const lists = () => host.requests.filter((request) => request.action === 'list_terminal').length;
      const before = lists();
      host.listing = { ...host.listing, environments: [environment()] };
      await waitFor(() => expect(screen.queryByTestId('terminal-held')).toBeNull(), {
        timeout: HELD_INTERVAL_MS + 8000,
      });
      expect(screen.getByTestId('terminal-install')).toBeEnabled();
      await act(() => new Promise((resolve) => setTimeout(resolve, HELD_INTERVAL_MS + 500)));
      expect(lists()).toBe(before + 1);
    },
    LONG
  );

  it(
    'shows what holds it when a change is refused for that',
    async () => {
      await open();
      host.ends.push({ phase: 'failed:TERMINAL_STILL_RUNNING' });
      host.listing = { ...host.listing, environments: [environment(held)] };
      fireEvent.click(screen.getByTestId('terminal-check-state'));
      await answer(true);
      expect(within(await ended()).getByTestId('operation-failure')).toHaveTextContent(
        failureKey('TERMINAL_STILL_RUNNING')
      );
      expect(await screen.findByTestId('terminal-held')).toBeInTheDocument();
    },
    LONG
  );

  it(
    'takes no change in any environment while one runs',
    async () => {
      let end = () => {};
      host.hold = new Promise((resolve) => (end = resolve));
      host.listing.environments.push(other());
      await open();
      fireEvent.click(within(listed(0)).getByTestId('terminal-check-state'));
      await answer(true);
      await screen.findByTestId('operation-cancel');
      for (const action of ['terminal-check-state', 'terminal-install', 'terminal-remove'])
        for (const button of screen.getAllByTestId(action)) expect(button).toBeDisabled();
      end();
      await ended();
      expect(within(listed(1)).getByTestId('terminal-install')).toBeEnabled();
    },
    LONG
  );
});

describe('installing and removing', () => {
  const typeName = async (name: string): Promise<void> => {
    fireEvent.change(await screen.findByTestId('install-name'), { target: { value: name } });
    fireEvent.click(screen.getByTestId('install-submit'));
  };
  /** Choose the wheel on the file tab, and install it. */
  const chooseWheel = async (): Promise<void> => {
    fireEvent.click(await screen.findByText('settings.agentExtensions.install.tabs.file'));
    fireEvent.click(await screen.findByTestId('install-pick-wheel'));
    await waitFor(() => expect(screen.getByTestId('install-submit')).toBeEnabled());
    fireEvent.click(screen.getByTestId('install-submit'));
  };
  const WHEEL = 'aelix_notes-1.0-py3-none-any.whl';

  it.each<{
    what: string;
    press: (there: HTMLElement) => void | Promise<void>;
    body: string;
    subject?: string;
    sends: Record<string, unknown>;
  }>([
    {
      what: 'a state read',
      press: (there) => void fireEvent.click(within(there).getByTestId('terminal-check-state')),
      body: 'state',
      sends: { action: 'terminal_state' },
    },
    {
      what: 'turning an extension off',
      press: (there) => void fireEvent.click(within(there).getByRole('switch', { name: 'calendar' })),
      body: 'disable',
      subject: 'calendar',
      sends: { action: 'terminal_set_enabled', key: 'k9', enabled: false },
    },
    {
      what: 'a removal',
      press: (there) => void fireEvent.click(within(there).getByTestId('terminal-remove')),
      body: 'remove',
      subject: 'calendar',
      sends: { action: 'terminal_remove', distribution: 'aelix-calendar', extensions: ['calendar'] },
    },
    {
      what: 'an install of a wheel',
      press: async (there) => {
        fireEvent.click(within(there).getByTestId('terminal-install'));
        expect(await screen.findByTestId('install-terminal-location')).toHaveTextContent(OTHER.location);
        await chooseWheel();
      },
      body: 'install',
      subject: WHEEL,
      sends: { action: 'terminal_install', source: { kind: 'file', path: `/host/wheels/${WHEEL}` } },
    },
  ])(
    'asks about $what where it was pressed, by name and place, and sends it there',
    async ({ press, body, subject, sends }) => {
      const calendar = { name: 'calendar', distribution: 'aelix-calendar', version: '2.0', reference: 'c:setup' };
      host.listing.environments.push(other({ extensions: [calendar] }));
      await open();
      if (body === 'disable') await readState([row('k9', 'calendar')], 1);
      const before = sent().length;
      await press(listed(1));
      const dialog = await asking();
      expect(dialog).toHaveTextContent(`${T}.confirm.title.${body}`);
      expect(dialog).toHaveTextContent(`${T}.confirm.body.${body} ${JSON.stringify({ subject: subject ?? '' })}`);
      expect(within(dialog).getByTestId('terminal-confirm-location').textContent).toBe(OTHER.location);
      // Studio cannot undo what changes something there; reading changes nothing.
      expect(within(dialog).queryByText(`${T}.confirm.noUndo`) !== null).toBe(body !== 'state');
      expect(sent()).toHaveLength(before);
      await answer(true);
      await waitFor(() => expect(sent()).toHaveLength(before + 1));
      expect(sent().at(-1)).toEqual({ ...sends, environmentId: OTHER.id, confirmed: true });
    },
    LONG
  );

  it(
    'takes the second click of a double click for no answer, on a button and beside the dialog',
    async () => {
      await open();
      fireEvent.click(screen.getByTestId('terminal-install'));
      // The install dialog opens under the pointer as well: it stays, and its fields get every click.
      const beside = (await screen.findByTestId('install-submit')).closest('.arco-modal-wrapper')!;
      fireEvent.mouseDown(beside, { detail: 2 });
      fireEvent.click(beside, { detail: 2 });
      await act(() => new Promise((resolve) => setTimeout(resolve, 400)));
      fireEvent.click(await screen.findByText('settings.agentExtensions.install.tabs.file'));
      const folder = await screen.findByRole('checkbox');
      fireEvent.click(folder, { detail: 1 });
      fireEvent.click(folder, { detail: 2 });
      expect(folder).not.toBeChecked();
      await chooseWheel();
      const dialog = await asking();
      const go = within(dialog).getByText(`${T}.confirm.ok.install`, { selector: 'button span' });
      // A browser counts the clicks: this one belongs to the press that opened the question.
      fireEvent.click(go, { detail: 2 });
      fireEvent.mouseDown(dialog, { detail: 2 });
      fireEvent.click(dialog, { detail: 2 });
      await act(() => new Promise((resolve) => setTimeout(resolve, 400)));
      expect(dialog.dataset.open).toBe('true');
      expect(sent()).toEqual([]);
      fireEvent.click(go, { detail: 1 });
      // Nor does a double click on that answer stop what it started.
      fireEvent.click(await screen.findByTestId('operation-cancel'), { detail: 2 });
      await ended();
      expect(sent()).toHaveLength(1);
      expect(host.requests.some((request) => request.action === 'cancel')).toBe(false);
    },
    LONG
  );

  it(
    'names the package a removal takes away, and the other extensions that go with it',
    async () => {
      const [memory] = environment().extensions;
      host.listing.environments = [
        environment({
          extensions: [memory, { ...memory, name: 'notes' }, { ...memory, name: 'web', distribution: 'aelix-web' }],
        }),
      ];
      await open();
      fireEvent.click(screen.getAllByTestId('terminal-remove')[0]);
      const removes = within(await asking()).getByTestId('terminal-confirm-removes');
      expect(removes).toHaveTextContent(`${T}.confirm.package {"package":"aelix-memory"}`);
      expect(removes).toHaveTextContent(`${T}.confirm.alsoRemoved {"extensions":"notes"}`);
      await answer(false);
      await settle();
      // Alone in its package: nothing else goes.
      fireEvent.click(screen.getAllByTestId('terminal-remove')[2]);
      await waitFor(() => expect(screen.getByTestId('terminal-confirm-removes')).toHaveTextContent('aelix-web'));
      expect(screen.getByTestId('terminal-confirm-removes')).not.toHaveTextContent('alsoRemoved');
    },
    LONG
  );

  it(
    'asks about a package as it is there now, and sends all the question named',
    async () => {
      await open();
      const [memory] = environment().extensions;
      // Updated in the terminal since the list was read: it brings another extension now.
      host.listing = {
        ...host.listing,
        environments: [
          environment({
            extensions: [
              { ...memory, version: '2.0' },
              { ...memory, name: 'notes' },
            ],
          }),
        ],
      };
      fireEvent.click(screen.getByTestId('terminal-remove'));
      const removes = within(await asking()).getByTestId('terminal-confirm-removes');
      expect(removes).toHaveTextContent(`${T}.confirm.alsoRemoved {"extensions":"notes"}`);
      host.ends.push({ phase: 'failed:TERMINAL_PACKAGE_CHANGED', detail: ['shown: memory, notes; now: memory'] });
      await answer(true);
      expect(within(await ended()).getByTestId('operation-failure')).toHaveTextContent(
        failureKey('TERMINAL_PACKAGE_CHANGED')
      );
      expect(sent()).toEqual([
        {
          action: 'terminal_remove',
          environmentId: ID,
          distribution: 'aelix-memory',
          extensions: ['memory', 'notes'],
          confirmed: true,
        },
      ]);
    },
    LONG
  );

  it.each([
    ['another package has taken over the name', [{ name: 'memory', distribution: 'acme-suite' }]],
    ['it is gone', []],
  ])(
    'asks nothing about a removal once %s',
    async (_what, extensions) => {
      await open();
      const [memory] = environment().extensions;
      host.listing = {
        ...host.listing,
        environments: [environment({ extensions: extensions.map((extension) => ({ ...memory, ...extension })) })],
      };
      fireEvent.click(screen.getByTestId('terminal-remove'));
      await waitFor(() => expect(Message.error).toHaveBeenCalledWith(failureKey('NOT_INSTALLED')));
      await settle();
      expect(document.querySelector('[data-testid="terminal-confirm"][data-open="true"]')).toBeNull();
      expect(sent()).toEqual([]);
    },
    LONG
  );

  it(
    'names the other uv tool environments an install may reach, which share its record',
    async () => {
      host.listing.environments.push(
        other(),
        other({ id: 'a'.repeat(32), location: '~/tools/aelix', foundBy: ['uv_tool'] })
      );
      await open();
      // Pressed in the pipx one: both uv tools may install it at their next start.
      fireEvent.click(within(listed(1)).getByTestId('terminal-install'));
      await typeName('aelix-notes');
      expect(within(await asking()).getByTestId('terminal-confirm-others')).toHaveTextContent(
        `${T}.confirm.alsoInstalls {"locations":"${LOCATION}, ~/tools/aelix"}`
      );
      await answer(false);
      await settle();
      // Nothing of the kind where there is no other.
      host.listing = { ...host.listing, environments: [environment(), other()] };
      fireEvent.click(screen.getByTestId('terminal-refresh'));
      await waitFor(() => expect(screen.getAllByTestId('terminal-environment')).toHaveLength(2));
      fireEvent.click(within(listed(0)).getByTestId('terminal-install'));
      await typeName('aelix-notes');
      expect(within(await asking()).queryByTestId('terminal-confirm-others')).toBeNull();
    },
    LONG
  );

  it(
    'names the package index that was typed, without a user part',
    async () => {
      await open();
      fireEvent.click(screen.getByTestId('terminal-install'));
      fireEvent.change(await screen.findByLabelText('settings.agentExtensions.install.indexUrl'), {
        target: { value: 'https://ops:s3cret@pkgs.example/simple' },
      });
      await typeName('aelix-notes');
      const dialog = await asking();
      expect(within(dialog).getByTestId('terminal-confirm-index')).toHaveTextContent('https://pkgs.example/simple');
      expect(document.body.textContent).not.toContain('s3cret');
    },
    LONG
  );

  it(
    'keeps what was asked on the dialog while it closes',
    async () => {
      await open();
      fireEvent.click(screen.getByTestId('terminal-remove'));
      const dialog = await asking();
      await answer(false);
      expect(dialog).toHaveTextContent(`${T}.confirm.title.remove`);
      expect(dialog).not.toHaveTextContent(`${T}.confirm.title.install`);
    },
    LONG
  );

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

  /** Type a repository on the Git tab, and a subdirectory of it, if any, and install it. */
  const typeRepository = async (url: string, subdirectory?: string): Promise<void> => {
    fireEvent.click(await screen.findByTestId('install-git-tab'));
    fireEvent.change(await screen.findByTestId('install-git-url'), { target: { value: url } });
    if (subdirectory) fireEvent.change(screen.getByTestId('install-subdirectory'), { target: { value: subdirectory } });
    fireEvent.click(screen.getByTestId('install-submit'));
  };

  it(
    'names the repository and revision it leaves to aelix and its installer',
    async () => {
      await open();
      fireEvent.click(screen.getByTestId('terminal-install'));
      await typeRepository('https://git.example/pack.git@v1');
      const dialog = await asking();
      expect(dialog).toHaveTextContent('"subject":"https://git.example/pack.git@v1"');
      expect(within(dialog).getByTestId('terminal-confirm-runs')).toHaveTextContent(`${T}.confirm.runs.install`);
      expect(within(dialog).queryByTestId('terminal-confirm-private-git')).toBeNull();
    },
    LONG
  );

  it(
    'says that Studio fetches and builds a subdirectory first, sends it, and tells the commit it was built from',
    async () => {
      host.ends.push({
        phase: 'completed',
        terminal: { environmentId: ID, exitCode: 0, changes: [], cliStarts: true, commit: 'c0ffee' },
      });
      await open();
      fireEvent.click(screen.getByTestId('terminal-install'));
      await typeRepository('https://git.example/pack.git@v1', 'packages/demo');
      const dialog = await asking();
      expect(dialog).toHaveTextContent('"subject":"https://git.example/pack.git@v1 (packages/demo)"');
      expect(within(dialog).getByTestId('terminal-confirm-runs')).toHaveTextContent(`${T}.confirm.runs.checkout`);
      // Without private Git, that Git has nothing of the user's.
      expect(within(dialog).queryByTestId('terminal-confirm-private-git')).toBeNull();
      await answer(true);
      expect(within(await ended()).getByTestId('terminal-result-commit')).toHaveTextContent('"commit":"c0ffee"');
      expect(sent()).toEqual([
        {
          action: 'terminal_install',
          environmentId: ID,
          source: { kind: 'git', url: 'https://git.example/pack.git@v1', subdirectory: 'packages/demo' },
          confirmed: true,
        },
      ]);
    },
    LONG
  );

  it(
    'says that Git may use the user’s access once private Git is on, as the settings are when it asks',
    async () => {
      await open();
      // Turned on in another window, after this screen read the settings.
      host.settings = { ...host.settings, privateGit: true };
      fireEvent.click(screen.getByTestId('terminal-install'));
      await typeRepository('https://git.example/pack.git');
      const dialog = await asking();
      expect(within(dialog).getByTestId('terminal-confirm-private-git')).toHaveTextContent(`${T}.confirm.privateGit`);
      expect(within(dialog).getByTestId('terminal-confirm-runs')).toHaveTextContent(`${T}.confirm.runs.checkout`);
      expect(sent()).toEqual([]);
      // The helper is told that this was asked: without it, it uses nothing of the user's.
      await answer(true);
      await ended();
      const source = { kind: 'git', url: 'https://git.example/pack.git' };
      expect(sent()).toEqual([
        { action: 'terminal_install', environmentId: ID, source, privateGit: true, confirmed: true },
      ]);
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
      expect(sent()).toEqual([
        {
          action: 'terminal_remove',
          environmentId: ID,
          distribution: 'aelix-memory',
          extensions: ['memory'],
          confirmed: true,
        },
      ]);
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

  it('is a success, with every stage done, when nothing of it is in doubt', () => {
    show({ phase: 'completed', terminal: { environmentId: ID, exitCode: 0, changes: [], cliStarts: true } });
    expect(screen.getByTestId('terminal-result-done')).toHaveClass('arco-alert-success');
    expect(screen.getByTestId('terminal-result-done')).toHaveTextContent(`${T}.result.done.terminal_install`);
    expect(screen.getByTestId('operation-steps')).toBeInTheDocument();
  });

  it.each<[string, Partial<TerminalChangeResult>, string]>([
    ['something could not be established', { unverified: ['HEALTH_NOT_CHECKED'] }, 'terminal-result-unverified'],
    ['aelix may not load it (exit code 3)', { exitCode: 3, cliStarts: true }, 'terminal-result-unbound'],
    ['aelix does not start any more', { exitCode: 0, cliStarts: false }, 'terminal-result-broken'],
  ])('is told as something to check, with no stages done, when %s', (_what, extra, why) => {
    show({ phase: 'completed', terminal: { environmentId: ID, changes: [], ...extra } });
    expect(screen.getByTestId('terminal-result-done')).toHaveClass('arco-alert-warning');
    expect(screen.getByTestId('terminal-result-done')).toHaveTextContent(`${T}.result.check.terminal_install`);
    expect(screen.getByTestId(why)).toBeInTheDocument();
    expect(screen.queryByTestId('operation-steps')).toBeNull();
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
    show({ phase: 'completed', action: 'terminal_install', terminal: { ...terminal, processes: [], held: true } });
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
    const detail = ['the change installed startup code: brought.pth'];
    show({ phase: 'cancelled', code: 'CANCELLED', detail, terminal: { environmentId: ID, changes: [] } });
    expect(screen.getByText(`${T}.result.cancelled`)).toBeInTheDocument();
    expect(screen.queryByText('settings.agentExtensions.progress.cancelled')).toBeNull();
    // Also what no list of packages shows.
    expect(screen.getByText('settings.agentExtensions.runtime.details')).toBeInTheDocument();
  });

  it('says once that a change brought startup code, which no list of packages shows', () => {
    const terminal: TerminalChangeResult = { environmentId: ID, changes: [], startup: ['brought.pth'] };
    show({ phase: 'cancelled', code: 'CANCELLED', terminal });
    expect(screen.getByTestId('terminal-result-startup')).toHaveTextContent(`${T}.errors.STARTUP_CODE`);
    cleanup();
    show({ code: 'INSTALLER_FAILED', terminal });
    expect(screen.getByTestId('terminal-result-startup')).toBeInTheDocument();
    cleanup();
    show({ code: 'STARTUP_CODE', terminal });
    expect(screen.getAllByText(`${T}.errors.STARTUP_CODE`)).toHaveLength(1);
  });

  it.each<[string, Partial<ExtensionOperation>]>([
    ['an install before its installer ran', {}],
    ['a state read', { action: 'terminal_state' }],
    // What an extension left running is told, and still nothing was changed.
    [
      'a switch before it was sent',
      {
        action: 'terminal_set_enabled',
        terminal: { environmentId: ID, changes: [], processes: [], unverified: ['PROCESSES_REMAINING'] },
      },
    ],
  ])('says that nothing was changed when %s was stopped', (_what, extra) => {
    show({ phase: 'cancelled', code: 'CANCELLED', ...extra });
    expect(screen.getByText('settings.agentExtensions.progress.cancelled')).toBeInTheDocument();
    expect(screen.queryByText(`${T}.result.cancelled`)).toBeNull();
  });

  it('uses its own text where the general one speaks of Studio’s runtime', () => {
    const terminal: TerminalChangeResult = { environmentId: ID, changes: [] };
    const result = { terminal };
    expect(operationFailureKey(operation({ code: 'REQUEST_MISMATCH', ...result }))).toBe(
      `${T}.errors.REQUEST_MISMATCH`
    );
    // It is the aelix there that is too old, not a library of Studio.
    expect(operationFailureKey(operation({ code: 'BUNDLE_VERSION_CONFLICT' }))).toBe(
      `${T}.errors.BUNDLE_VERSION_CONFLICT`
    );
    // An installer there that Studio cannot use has a reason of its own, shown with the text.
    show({ code: 'INSTALLER_NOT_RUN', detail: ['pip 21.3 there cannot say what it would install'] });
    expect(screen.getByTestId('operation-failure')).toHaveTextContent(`${T}.errors.INSTALLER_NOT_RUN`);
    expect(screen.getByText('settings.agentExtensions.runtime.details')).toBeInTheDocument();
    // Gone, as the helper says with a reason; or a change Studio no longer knows.
    const gone = { action: 'terminal_set_enabled' as const, code: 'NOT_FOUND' as const };
    expect(operationFailureKey(operation({ ...gone, detail: ['the extension is no longer in that CLI'] }))).toBe(
      `${T}.errors.EXTENSION_GONE`
    );
    expect(operationFailureKey(operation(gone))).toBe(failureKey('NOT_FOUND'));
    // A package refused for its startup code is told as for Studio, also after a build that ran there.
    expect(operationFailureKey(operation({ code: 'STARTUP_CODE' }))).toBe(failureKey('STARTUP_CODE'));
    expect(operationFailureKey(operation({ code: 'STARTUP_CODE', ...result }))).toBe(failureKey('STARTUP_CODE'));
    const brought = { terminal: { ...terminal, startup: ['brought.pth'] } };
    expect(operationFailureKey(operation({ code: 'STARTUP_CODE', ...brought }))).toBe(`${T}.errors.STARTUP_CODE`);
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

describe('naming a repository or an index in a confirmation', () => {
  it.each([
    ['https://git.example/owner/pack.git', 'https://git.example/owner/pack.git'],
    ['https://git.example/owner/pack.git@v1.2', 'https://git.example/owner/pack.git@v1.2'],
    ['git+https://git.example/pack.git@main', 'git+https://git.example/pack.git@main'],
    ['https://ops:s3cret@git.example/pack.git@v1', 'https://git.example/pack.git@v1'],
    ['git@git.example:owner/pack.git', 'pack.git'],
    ['https://ops@s3cret@git.example/pack.git', 'https://git.example/pack.git'],
    ['https://git.example/x@s3cret@v1', 'v1'],
    ['https://pkgs.example/simple/?token=s3cret', 'https://pkgs.example/simple/'],
    ['git+file:///srv/repositories/pack@main', 'git+file:///srv/repositories/pack@main'],
    ['git+file:///srv/repositories/pack@feature/x', 'git+file:///srv/repositories/pack@feature/x'],
    ['https://git.example/owner/pack.git@feature/x', 'https://git.example/owner/pack.git@feature/x'],
    ['https://gitserver:8443/owner/pack.git@v1.2', 'https://gitserver:8443/owner/pack.git@v1.2'],
    ['ssh://git@git.example:22/owner/pack.git@v1', 'ssh://git.example:22/owner/pack.git@v1'],
    // Written wrong: a slash too many, or a password with a `/`, `#` or `?` that is not escaped.
    ['https:///ops:s3cret@git.example/pack.git', 'pack.git'],
    ['https:////ops:s3cret@git.example/pack.git@v1', 'v1'],
    ['https:/ops:s3cret@git.example/pack.git', 'pack.git'],
    ['git+ssh:///ops:s3cret@git.example/pack.git', 'pack.git'],
    ['git+file:///ops:s3cret@git.example/pack.git', 'pack.git'],
    ['https://ops:s3cret/1@git.example/pack.git', 'pack.git'],
    ['https://ops:1/s3cret@git.example/pack.git', 'pack.git'],
    ['https://ops:1@2/s3cret@git.example/pack.git', 'pack.git'],
    ['https://s3cret/1@git.example/pack.git', 'pack.git'],
    ['https://ops:s3cret#1@git.example/pack.git', '…'],
    ['https://ops:1?s3cret@git.example/pack.git', '…'],
    ['https://s3cret/1#2@git.example/pack.git', '…'],
    ['https:///ops:s3cret@', '…'],
  ])('shows %s as %s', (url, shown) => {
    expect(shownAddress(url)).toBe(shown);
    expect(shownAddress(url)).not.toContain('s3cret');
  });
});
