/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExtensionListing, StudioExtensionsReply } from '@aionui/web-host';
import { Message } from '@arco-design/web-react';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createInstance } from 'i18next';
import React from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MobileActionSheet from '@/renderer/components/chat/MobileActionSheet';
import type { AelixSessionControls } from '@/renderer/pages/conversation/runtime/AelixSessionControls/useAelixSessionControls';
import {
  AelixSessionDrawer,
  AelixSessionPills,
  aelixSheetEntries,
  useAelixSessionControls,
} from '@/renderer/pages/conversation/runtime/AelixSessionControls';
import { notifyConversationRuntimeReady } from '@/renderer/pages/conversation/utils/ensureConversationRuntime';
import enConversation from '@/renderer/services/i18n/locales/en-US/conversation.json';
import type { HostTurnState } from '@/renderer/services/runtime/RunningInput/decideSend';
import d16 from '@/renderer/services/runtime/NativeResources/studio-7-d16-v1.json';
import { vector, type Json } from './vectors';

const i18n = createInstance();
void i18n.init({
  lng: 'en-US',
  initImmediate: false,
  interpolation: { escapeValue: false },
  resources: { 'en-US': { translation: { conversation: enConversation } } },
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: i18n.t, i18n }) }));

const runtime = vi.hoisted(() => ({ restart: vi.fn<() => Promise<void>>(), restarting: false }));
const { restart } = runtime;
vi.mock('@/renderer/components/agent/AcpRuntimeRestartButton', () => ({ useAcpRuntimeRestart: () => runtime }));

vi.mock('@/common/adapter/httpBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/common/adapter/httpBridge')>()),
  getBaseUrl: () => '',
  resolveCoreCsrfToken: () => 'csrf',
  wsEmitter: () => ({ on: () => () => undefined, emit: () => undefined }),
}));

const LIST = '_aelix/session/extensions/overrides/list';
const SET = '_aelix/session/extensions/overrides/set';
const LOOKUP = '_aelix/session/requests/lookup';
const NOTES = 'aelix-notes:notes';
const CALENDAR = 'aelix-calendar:calendar';
type Row = { extensionId: string; defaultEnabled: boolean | null; override: string } & Json;

const d16Result = (id: string) => structuredClone((d16 as Json[]).find((entry) => entry.id === id)?.result);
const listing = (id = 'list') => structuredClone(vector(id).result) as { generation: string; extensions: Row[] };
const relay = (result: unknown) => Response.json({ success: true, data: { result } });

let requests: unknown;
let bindingId: string;
/** The host has no running agent for this conversation. */
let detached: boolean;
let extensions: () => unknown;
let answer: () => unknown;
let receipt: () => unknown;
let tools: () => unknown;
/** Holds the change open, as the approval card and the restart do. */
let gate: Promise<void> | undefined;
const posts: { bindingId: string; method: string; payload: Json }[] = [];
const changes = () => posts.filter(({ method }) => method === SET).map(({ payload }) => payload);
const lost = () => Response.json({ success: false, code: 'EXT_OUTCOME_UNKNOWN', error: 'x' }, { status: 504 });

/** The tool rows of the v0.1.1 worker under a profile with `tools: [read]`: a lock can keep a tool on or off. */
const toolRow = (key: string, locked?: 'on' | 'off') => ({
  key,
  label: key,
  role: 'item',
  loaded: true,
  saved: true,
  decidedBy: null,
  applied: true,
  inForce: locked !== 'off',
  live: locked !== 'off',
  pending: false,
  problem: null,
  lock: locked ? { kind: 'profile', value: locked === 'on', reason: 'profile-locked' } : null,
});
const toolList = (...items: ReturnType<typeof toolRow>[]) => ({
  ...(d16Result('selections-list-tool-first') as Json),
  items,
  nextCursor: null,
  activeTools: null,
  toolOverride: null,
});
/** The rows of the extensions list with one of them changed. */
const withRow = (index: number, change: Partial<Row> & Json) => {
  const next = listing();
  Object.assign(next.extensions[index], change);
  return next;
};
const turnedOff = () => withRow(1, (vector('set-off').result as { extension: Row }).extension);

/** What the app itself has installed, over the desktop window's own channel. */
const installed = vi.fn<() => Promise<StudioExtensionsReply>>();
const entry = (managedId: string, name: string, defaultEnabled: boolean) => ({ managedId, name, defaultEnabled });
const app = (entries: ReturnType<typeof entry>[], current = 'g00000012-feed'): StudioExtensionsReply => ({
  ok: true,
  data: { current, extensions: entries } as unknown as ExtensionListing,
});
const CURRENT = [entry(NOTES, 'Notes', true), entry(CALENDAR, 'Calendar', false)];

const Location = () => <output data-testid='location'>{useLocation().pathname}</output>;
const Harness: React.FC<{ hostState?: HostTurnState; mobile?: boolean }> = ({ hostState = 'idle', mobile = false }) => {
  const controls = useAelixSessionControls({ conversationId: 'c-17', enabled: true, hostState });
  return mobile ? (
    <>
      <MobileActionSheet open onClose={() => undefined} entries={aelixSheetEntries(i18n.t, controls)} />
      <AelixSessionDrawer controls={controls} />
    </>
  ) : (
    <AelixSessionPills controls={controls} />
  );
};
const show = (props: React.ComponentProps<typeof Harness> = {}) =>
  render(
    <MemoryRouter initialEntries={['/conversation/c-17']}>
      <Harness {...props} />
      <Location />
    </MemoryRouter>
  );

async function settle() {
  for (let round = 0; round < 8; round++) {
    // oxlint-disable-next-line no-await-in-loop -- flush chained relay reads in order
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}
async function openPanel(props?: React.ComponentProps<typeof Harness>) {
  const view = show(props);
  await settle();
  fireEvent.click(screen.getByTestId('aelix-extensions-pill'));
  await settle();
  return { ...view, panel: within(await screen.findByTestId('aelix-extensions-popover')) };
}
const row = (id: string) => within(screen.getByTestId(`aelix-extension-${id}`));
const choices = (id: string) =>
  row(id)
    .getAllByRole<HTMLInputElement>('radio')
    .map((radio) => [radio.closest('label')?.textContent, radio.checked, radio.disabled]);
async function choose(id: string, label: string) {
  const radio = row(id)
    .getAllByRole('radio')
    .find((candidate) => candidate.closest('label')?.textContent === label);
  if (!radio) throw new Error(`No choice ${label}`);
  fireEvent.click(radio);
  await settle();
}
const notice = () => screen.getByTestId('aelix-controls-notice').textContent;
const closePanel = async () => {
  fireEvent.click(screen.getByTestId('aelix-extensions-pill'));
  await panelGone();
};
/** The popover leaves the page after its closing animation. */
const panelGone = () => waitFor(() => expect(screen.queryByTestId('aelix-extensions-panel')).toBeNull());
/** Hold the change open until the returned function is called, as an unanswered card does. */
const holdChange = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  gate = promise;
  return async () => {
    resolve();
    await settle();
  };
};
const told = (['success', 'info', 'warning', 'error'] as const).map(
  (tone) => [tone, vi.spyOn(Message, tone).mockReturnValue(() => undefined)] as const
);
/** What was shown over the conversation, with its tone. */
const messages = () => told.flatMap(([tone, spy]) => spy.mock.calls.map(([text]) => [tone, text]));

beforeEach(() => {
  posts.length = 0;
  requests = vector('discovery').withSnapshot;
  bindingId = 'b-21';
  detached = false;
  extensions = () => listing();
  answer = () => vector('set-off').result;
  receipt = () => ({ status: 'unknown' });
  tools = () => toolList(toolRow('read'));
  gate = undefined;
  runtime.restarting = false;
  told.forEach(([, spy]) => spy.mockClear());
  installed.mockReset().mockResolvedValue(app(CURRENT));
  restart.mockReset().mockResolvedValue(undefined);
  window.__studioExtensions = { request: installed };
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'GET') {
      if (detached) return Response.json({ success: false, code: 'EXT_NO_LIVE_TASK', error: 'x' }, { status: 409 });
      return Response.json({ success: true, data: { version: 1, bindingId, requests, notifications: [] } });
    }
    const post = JSON.parse(String(init.body)) as (typeof posts)[number];
    posts.push(post);
    if (post.method === LIST) return relay(await extensions());
    if (post.method === SET) {
      await gate;
      const result = answer();
      return result instanceof Response ? result : relay(result);
    }
    if (post.method === LOOKUP) return relay(receipt());
    if (post.method.endsWith('/profiles/list')) return relay({ ...(d16Result('profiles-list-page-2') as Json) });
    if (post.method.endsWith('/selections/list')) {
      return relay(post.payload.kind === 'tool' ? tools() : d16Result('selections-list-skill'));
    }
    return Response.json({ success: false, code: 'INTERNAL_ERROR', error: 'x' }, { status: 500 });
  });
});

afterEach(() => {
  delete window.__studioExtensions;
  vi.unstubAllGlobals();
});

describe('extensions pill', () => {
  it('counts the choices made in this conversation, or says that it follows the app', async () => {
    const view = show();
    await settle();
    expect(screen.getByTestId('aelix-extensions-pill').textContent).toContain('Set here: 1');
    view.unmount();
    extensions = () => ({ ...listing(), extensions: listing().extensions.slice(0, 2) });
    show();
    await settle();
    expect(screen.getByTestId('aelix-extensions-pill').textContent).toContain('App defaults');
  });

  it.each([
    ['the agent has no installed set', () => (requests = vector('discovery').withoutSnapshot)],
    ['nothing is installed', () => (extensions = () => ({ ...listing(), extensions: [] }))],
  ])('is not shown when %s', async (_case, arrange) => {
    arrange();
    show();
    await settle();
    expect(screen.getByTestId('aelix-tools-pill')).toBeTruthy();
    expect(screen.queryByTestId('aelix-extensions-pill')).toBeNull();
  });

  it('opens the same panel from the mobile sheet', async () => {
    show({ mobile: true });
    await settle();
    fireEvent.click(screen.getByText("This conversation's extensions"));
    await settle();
    expect(within(screen.getByTestId('aelix-extensions-drawer')).getByText('Notes')).toBeTruthy();
  });
});

describe('extensions panel', () => {
  it('offers three states per extension and names the current app default', async () => {
    const { panel } = await openPanel();
    expect(panel.getByTestId('aelix-extensions-effect').textContent).toBe(
      "A change applies from your next message. Once you approve it, Aelix restarts this conversation's agent."
    );
    expect(row(NOTES).getByText('Notes')).toBeTruthy();
    expect(row(NOTES).getByTestId('aelix-extension-state').textContent).toBe('Loaded');
    expect(choices(NOTES)).toEqual([
      ['App default (on)', true, false],
      ['On', false, false],
      ['Off', false, false],
    ]);
    expect(choices(CALENDAR)[0]).toEqual(['App default (off)', true, false]);
    expect(panel.queryByTestId('aelix-extensions-outdated')).toBeNull();
  });

  it('lets a choice for an extension that is not installed only be dropped', async () => {
    await openPanel();
    expect(row('aelix-retired:retired').getByTestId('aelix-extension-state').textContent).toBe('Not installed');
    expect(choices('aelix-retired:retired')).toEqual([
      ['App default', false, false],
      ['On', true, true],
      ['Off', false, true],
    ]);
  });

  it('shows the app default of now, not the one the agent was started with, and offers to reconnect', async () => {
    installed.mockResolvedValue(app([entry(NOTES, 'Notes', false), CURRENT[1]]));
    const { panel } = await openPanel();
    expect(choices(NOTES)[0]).toEqual(['App default (off)', true, false]);
    expect(row(NOTES).getByTestId('aelix-extension-state').textContent).toBe('Loaded');
    expect(panel.getByTestId('aelix-extensions-outdated')).toBeTruthy();

    // The restarted agent reports the new default under a new binding.
    restart.mockImplementation(async () => {
      bindingId = 'b-22';
      extensions = () => withRow(1, { defaultEnabled: false, desiredEnabled: false, state: 'disabled' });
    });
    fireEvent.click(panel.getByTestId('aelix-extensions-reconnect'));
    await settle();
    expect(restart).toHaveBeenCalledOnce();
    expect(row(NOTES).getByTestId('aelix-extension-state').textContent).toBe('Not loaded');
    expect(screen.queryByTestId('aelix-extensions-outdated')).toBeNull();
  });

  it('says so when the app has another installed set than the running agent', async () => {
    installed.mockResolvedValue(app(CURRENT, 'g00000013-beef'));
    const { panel } = await openPanel();
    expect(panel.getByTestId('aelix-extensions-outdated')).toBeTruthy();
  });

  it('names no app default for an extension that was removed in Settings', async () => {
    installed.mockResolvedValue(app([CURRENT[1]], 'g00000013-beef'));
    const { panel } = await openPanel();
    expect(choices(NOTES)[0]).toEqual(['App default', true, false]);
    expect(row(NOTES).getByTestId('aelix-extension-state').textContent).toBe('Loaded');
    expect(panel.getByTestId('aelix-extensions-outdated')).toBeTruthy();
  });

  it('names every entry point of one installed pack', async () => {
    installed.mockResolvedValue(app([CURRENT[0], entry(NOTES, 'Notes sync', true), CURRENT[1]]));
    await openPanel();
    expect(row(NOTES).getByText('Notes, Notes sync')).toBeTruthy();
  });

  it.each([
    ['could not be loaded', 'load_failed', 'Could not load (load_failed)'],
    ['is loaded although it is off', 'unexpectedly_loaded', 'Loaded although it is off'],
  ])('says that an extension %s', async (_case, reason, text) => {
    extensions = () => withRow(1, { state: 'error', reason });
    await openPanel();
    expect(row(NOTES).getByTestId('aelix-extension-state').textContent).toBe(text);
  });

  it('says that the profile keeps tools off, but not that it keeps some on', async () => {
    tools = () => toolList(toolRow('read', 'on'));
    const view = await openPanel();
    expect(view.panel.queryByTestId('aelix-extensions-profile')).toBeNull();
    view.unmount();
    tools = () => toolList(toolRow('bash', 'off'), toolRow('read', 'on'));
    const { panel } = await openPanel();
    expect(panel.getByTestId('aelix-extensions-profile').textContent).toBe(
      "This conversation's profile keeps some tools off. That can include tools of an extension."
    );
  });

  it('lets nothing be chosen while the agent reconnects', async () => {
    runtime.restarting = true;
    await openPanel();
    expect(choices(NOTES).every(([, , disabled]) => disabled)).toBe(true);
  });

  it('does not show the list of a replaced binding while the new one is read', async () => {
    await openPanel();
    bindingId = 'b-22';
    extensions = () => new Promise(() => undefined);
    act(() => notifyConversationRuntimeReady('c-17'));
    await settle();
    expect(screen.getByTestId('aelix-extensions-panel')).toBeTruthy();
    expect(screen.queryByTestId(`aelix-extension-${NOTES}`)).toBeNull();
  });

  it('falls back to what the agent reports when the app list cannot be read', async () => {
    installed.mockResolvedValue({ ok: false, code: 'FORBIDDEN' });
    const { panel } = await openPanel();
    expect(row(NOTES).getByText(NOTES)).toBeTruthy();
    expect(choices(NOTES)[0]).toEqual(['App default (on)', true, false]);
    expect(panel.queryByTestId('aelix-extensions-outdated')).toBeNull();
  });

  it('links to where the app defaults are set', async () => {
    const { panel } = await openPanel();
    fireEvent.click(panel.getByTestId('aelix-extensions-settings'));
    expect(screen.getByTestId('location').textContent).toBe('/settings/tools');
  });

  it('shows a failed read with a retry instead of an empty list', async () => {
    extensions = () => vector('unreadable').result;
    const { panel } = await openPanel();
    expect(panel.queryByTestId(`aelix-extension-${NOTES}`)).toBeNull();
    extensions = () => listing();
    fireEvent.click(within(panel.getByTestId('aelix-extensions-read-failed')).getByRole('button'));
    await settle();
    expect(row(NOTES).getByText('Notes')).toBeTruthy();
  });

  it.each([['busy'], ['unknown'], ['starting']] as [HostTurnState][])(
    'does not let a choice be made while the host is %s',
    async (hostState) => {
      await openPanel({ hostState });
      expect(choices(NOTES).every(([, , disabled]) => disabled)).toBe(true);
      expect(screen.getByTestId('aelix-controls-blocked').textContent).not.toBe('');
      expect(changes()).toEqual([]);
    }
  );
});

describe('changing an extension', () => {
  it('sends the choice once, waits for the approval, and then says when it applies', async () => {
    const release = holdChange();
    await openPanel();
    await choose(NOTES, 'Off');
    // The approval card is open in the conversation. The setting is still the old one, and only that is selected.
    expect(screen.getByTestId('aelix-controls-writing').textContent).toContain('answer it in the conversation');
    expect(choices(NOTES)).toEqual([
      ['App default (on)', true, true],
      ['On', false, true],
      ['Off', false, true],
    ]);
    expect(row(NOTES).getByTestId('aelix-extension-changing').textContent).toBe('Changing to Off...');
    expect(row(CALENDAR).queryByTestId('aelix-extension-changing')).toBeNull();
    expect(choices(CALENDAR).every(([, , disabled]) => disabled)).toBe(true);
    await choose(CALENDAR, 'On');
    expect(changes()).toHaveLength(1);

    extensions = turnedOff;
    const toolReads = posts.filter(({ method }) => method.endsWith('/selections/list')).length;
    await release();
    expect(changes()).toEqual([
      { extensionId: NOTES, value: 'off', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) },
    ]);
    expect(notice()).toBe('Notes is off in this conversation. This applies from your next message.');
    expect(choices(NOTES)[2]).toEqual(['Off', true, false]);
    expect(row(NOTES).queryByTestId('aelix-extension-changing')).toBeNull();
    expect(messages()).toEqual([]);
    // The restart replaced the tools and profiles too.
    expect(posts.filter(({ method }) => method.endsWith('/selections/list')).length).toBeGreaterThan(toolReads);
  });

  it.each([
    ['the host is busy', { hostState: 'busy' as HostTurnState }, 'b-21'],
    ['the binding was replaced', { hostState: 'idle' as HostTurnState }, 'b-20'],
  ])('sends nothing when %s, whatever the panel shows', async (_case, { hostState }, from) => {
    const { result } = renderHook(() => useAelixSessionControls({ conversationId: 'c-17', enabled: true, hostState }));
    await settle();
    await act(() => result.current.changeExtension(from, NOTES, 'off', 'Notes'));
    expect(changes()).toEqual([]);
  });

  it('tells the result over the conversation once answering the card has closed the panel', async () => {
    const release = holdChange();
    await openPanel();
    await choose(NOTES, 'Off');
    await closePanel();
    await release();
    expect(messages()).toEqual([
      ['success', 'Notes is off in this conversation. This applies from your next message.'],
    ]);
    fireEvent.click(screen.getByTestId('aelix-extensions-pill'));
    await settle();
    expect(screen.queryByTestId('aelix-controls-notice')).toBeNull();
  });

  it('says nothing over the next screen when the user leaves the conversation during a change', async () => {
    const release = holdChange();
    const { unmount } = await openPanel();
    await choose(NOTES, 'Off');
    await closePanel();
    unmount();
    // The host still finishes the change, so "not sent" would be wrong.
    await release();
    expect(changes()).toHaveLength(1);
    expect(messages()).toEqual([]);
  });

  it('still says which change is running when the panel is opened again', async () => {
    const release = holdChange();
    await openPanel();
    await choose(NOTES, 'Off');
    await closePanel();
    fireEvent.click(screen.getByTestId('aelix-extensions-pill'));
    await settle();
    expect(row(NOTES).getByTestId('aelix-extension-changing').textContent).toBe('Changing to Off...');
    await release();
    expect(row(NOTES).queryByTestId('aelix-extension-changing')).toBeNull();
  });

  it('keeps the arrow keys inside one extension', async () => {
    const user = userEvent.setup();
    await openPanel();
    const [inherit, on] = row(CALENDAR).getAllByRole('radio');
    inherit.focus();
    await user.keyboard('{ArrowRight}');
    await settle();
    expect(changes()).toMatchObject([{ extensionId: CALENDAR, value: 'on' }]);
    posts.length = 0;
    on.focus();
    await user.keyboard('{ArrowRight}{ArrowRight}');
    await settle();
    expect(changes().every(({ extensionId }) => extensionId === CALENDAR)).toBe(true);
  });

  it('keeps the focus in the panel, so that Escape still closes it', async () => {
    const release = holdChange();
    await openPanel();
    row(NOTES).getAllByRole('radio')[2].focus();
    await choose(NOTES, 'Off');
    expect(screen.getByTestId('aelix-extensions-panel').contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await panelGone();
    expect(screen.getByTestId('aelix-extensions-pill').contains(document.activeElement)).toBe(true);
    await release();
  });

  it('gives the focus back to the row, unless the user has moved on', async () => {
    let release = holdChange();
    const { panel } = await openPanel();
    await choose(NOTES, 'Off');
    extensions = turnedOff;
    await release();
    expect(document.activeElement).toBe(row(NOTES).getAllByRole('radio')[2]);

    release = holdChange();
    await choose(NOTES, 'App default (on)');
    const settings = panel.getByTestId('aelix-extensions-settings');
    settings.focus();
    await release();
    expect(document.activeElement).toBe(settings);
  });

  it.each([
    [
      'locks',
      'off',
      "Notes is on from your next message, but this conversation's profile keeps some of its tools off.",
    ],
    ['lists', 'on', 'Notes is on in this conversation. This applies from your next message.'],
  ] as const)('says whether its tools can be used when the profile %s them', async (_case, locked, text) => {
    extensions = turnedOff;
    tools = () => toolList(toolRow('bash', 'off'), toolRow('read', 'on'));
    answer = () => ({ accepted: true, generation: 'g00000012-feed', extension: on });
    const on = { ...listing().extensions[1], override: 'on' };
    const release = holdChange();
    await openPanel();
    await choose(NOTES, 'On');
    tools = () => toolList(toolRow('bash', 'off'), toolRow('notes_add', locked), toolRow('read', 'on'));
    await release();
    expect(notice()).toBe(text);
  });

  it('returns to the app default with the third choice', async () => {
    extensions = turnedOff;
    answer = () => vector('set-inherit').result;
    await openPanel();
    await choose(NOTES, 'App default (on)');
    expect(changes()).toMatchObject([{ extensionId: NOTES, value: 'inherit' }]);
    expect(notice()).toBe('Notes follows the app default again. This applies from your next message.');
  });

  it('does not send the choice that is already made', async () => {
    await openPanel();
    await choose(NOTES, 'App default (on)');
    expect(changes()).toEqual([]);
  });

  it.each([
    ['declined', 'Not approved. Notes keeps its setting.'],
    ['cancelled', 'Cancelled. Notes keeps its setting.'],
    ['unanswered', 'The approval was not answered. Notes keeps its setting.'],
    ['busy', 'Aelix is busy. Try again when it is idle.'],
    [
      'children-running',
      'Background agents are still running in this conversation. Wait for them or stop them, then try again.',
    ],
    ['profile-changed', "This conversation's profile file changed. Choose the profile again first, then change Notes."],
    ['extension-unavailable', "This conversation's agent does not have Notes. Reconnect the agent, then try again."],
    ['dedup-capacity', 'Notes could not be changed.'],
    ['apply-failed', 'Notes could not be applied (load_failed). This conversation keeps its previous extensions.'],
    ['apply-stopped', 'Cancelled. Notes keeps its setting.'],
    ['retry-failed', 'Notes could not be applied (load_failed). This conversation keeps its previous extensions.'],
  ])('explains %s and keeps the previous choice', async (id, text) => {
    answer = () => vector(id).result;
    await openPanel();
    await choose(NOTES, 'Off');
    expect(notice()).toBe(text);
    expect(choices(NOTES)[0]).toEqual(['App default (on)', true, false]);
    expect(changes()).toHaveLength(1);
  });

  it.each([
    [409, 'EXT_UNAVAILABLE'],
    [429, 'EXT_RATE_LIMITED'],
  ])('says that nothing was sent when the host held the change back (%i %s)', async (status, code) => {
    answer = () => Response.json({ success: false, code, error: 'x' }, { status });
    await openPanel();
    await choose(NOTES, 'Off');
    expect(notice()).toContain('The change was not sent to Aelix, so nothing changed.');
  });

  it.each([
    ['an unknown receipt', 'The result is unknown. The current state was read again; choose again if needed.'],
    [
      'an unknown receipt and an unreadable list',
      'The result of changing Notes is unknown, and the current setting could not be read. Check it before you send a message.',
    ],
  ])('does not claim a result after %s', async (_case, text) => {
    const release = holdChange();
    answer = lost;
    await openPanel();
    await choose(NOTES, 'Off');
    if (text.includes('could not be read')) extensions = () => vector('unreadable').result;
    await release();
    expect(notice()).toBe(text);
    expect(changes()).toHaveLength(1);
  });

  it('keeps applying until the receipt of a slow change is there, then shows what was read', async () => {
    answer = lost;
    receipt = () => ({ status: 'pending' });
    await openPanel();
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      fireEvent.click(row(NOTES).getAllByRole('radio')[2]);
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(screen.getByTestId('aelix-controls-writing')).toBeTruthy();
      expect(choices(NOTES)[0]).toEqual(['App default (on)', true, true]);
      receipt = () => vector('lookup-done').result;
      extensions = turnedOff;
      await act(() => vi.advanceTimersByTimeAsync(2_000));
    } finally {
      vi.useRealTimers();
    }
    await settle();
    expect(notice()).toBe('Notes is off in this conversation. This applies from your next message.');
    expect(choices(NOTES)[2]).toEqual(['Off', true, false]);
    expect(changes()).toHaveLength(1);
  });

  it('closes a result that was read', async () => {
    await openPanel();
    await choose(NOTES, 'Off');
    fireEvent.click(within(screen.getByTestId('aelix-controls-notice')).getByRole('button'));
    expect(screen.queryByTestId('aelix-controls-notice')).toBeNull();
  });

  it('does not reconnect the agent in the middle of a change', async () => {
    installed.mockResolvedValue(app(CURRENT, 'g00000013-beef'));
    const release = holdChange();
    await openPanel();
    await choose(NOTES, 'Off');
    expect(screen.getByTestId<HTMLButtonElement>('aelix-extensions-reconnect').disabled).toBe(true);
    await release();
    expect(screen.getByTestId<HTMLButtonElement>('aelix-extensions-reconnect').disabled).toBe(false);
  });

  describe('when the agent does not start again and the panel is closed', () => {
    /** Leave the conversation without an agent session. `reading` runs while the lists are read after the change. */
    async function stopAgent({
      letGo = false,
      reading,
    }: { letGo?: boolean; reading?: (controls: AelixSessionControls) => void } = {}) {
      const unreadable = vector('unreadable').result as unknown;
      const { promise, resolve } = Promise.withResolvers<unknown>();
      answer = () => vector('apply-closed').result;
      const release = holdChange();
      const view = renderHook(
        (hostState: HostTurnState) => useAelixSessionControls({ conversationId: 'c-17', enabled: true, hostState }),
        { initialProps: 'idle' }
      );
      await settle();
      let change: Promise<void> | undefined;
      act(() => void (change = view.result.current.changeExtension('b-21', NOTES, 'off', 'Notes')));
      await settle();
      expect(view.result.current).toMatchObject({ writing: 'extension', changing: { id: NOTES, value: 'off' } });
      // The change reads this list once itself, and all lists are read again when it has ended.
      let reads = 0;
      extensions = () => (reading && ++reads > 1 ? promise : unreadable);
      detached = letGo;
      await release();
      reading?.(view.result.current);
      resolve(unreadable);
      await act(async () => void (await change));
      return view;
    }
    const STOPPED = 'The agent did not start again after the change. Reconnect it before you send a message.';
    const ENDED = { writing: null, agentStopped: true };

    it('knows it until the agent is restarted from anywhere', async () => {
      const { result } = await stopAgent();
      expect(result.current.agentStopped).toBe(true);
      expect(messages()).toEqual([]);
      // The header can restart the agent too. The new agent has a new binding.
      bindingId = 'b-22';
      extensions = () => listing();
      act(() => notifyConversationRuntimeReady('c-17'));
      await settle();
      expect(result.current.agentStopped).toBeFalsy();
      expect(result.current.extensions?.extensions).toHaveLength(3);
    });

    it('knows it as soon as the change has ended, so that no waiting message is sent', async () => {
      const { result } = await stopAgent({
        reading: ({ writing, agentStopped }) => expect({ writing, agentStopped }).toEqual(ENDED),
      });
      expect(result.current.agentStopped).toBe(true);
    });

    it('knows it although another read takes over at the same moment', async () => {
      const { result } = await stopAgent({
        reading: ({ writing, openPanel: open }) => {
          expect(writing).toBeNull();
          act(() => open('profile'));
        },
      });
      await settle();
      expect(result.current.agentStopped).toBe(true);
    });

    it('only says so when the host has let the agent go, because the next message starts it', async () => {
      const { result } = await stopAgent({ letGo: true });
      expect(result.current.agentStopped).toBeFalsy();
      expect(messages()).toEqual([['error', STOPPED]]);
    });

    it('does not hold the composer for good when the agent is gone and the reconnect is refused', async () => {
      const { result, rerender } = await stopAgent();
      detached = true;
      rerender('busy');
      await settle();
      rerender('idle');
      await settle();
      expect(result.current.availability.kind).toBe('detached');
      expect(result.current.agentStopped).toBeFalsy();
    });
  });

  it('offers to reconnect when the agent did not come back after the change', async () => {
    answer = () => vector('apply-closed').result;
    await openPanel();
    extensions = () => vector('unreadable').result;
    await choose(NOTES, 'Off');
    const stopped = within(screen.getByTestId('aelix-extensions-agent-stopped'));
    expect(stopped.getByText(/did not start again after the change/)).toBeTruthy();
    expect(screen.queryByTestId('aelix-extensions-read-failed')).toBeNull();
    restart.mockImplementation(async () => {
      bindingId = 'b-22';
      extensions = () => listing();
    });
    fireEvent.click(stopped.getByTestId('aelix-extensions-reconnect'));
    await waitFor(() => expect(screen.queryByTestId('aelix-extensions-agent-stopped')).toBeNull());
    await settle();
    expect(row(NOTES).getByText('Notes')).toBeTruthy();
  });

  it('keeps the message when reconnecting fails', async () => {
    answer = () => vector('apply-closed').result;
    restart.mockRejectedValue(new Error('restart failed'));
    await openPanel();
    await choose(NOTES, 'Off');
    fireEvent.click(screen.getByTestId('aelix-extensions-reconnect'));
    await settle();
    expect(screen.getByTestId('aelix-extensions-agent-stopped')).toBeTruthy();
  });
});
