/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExtensionListing, StudioExtensionsReply } from '@aionui/web-host';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import React from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MobileActionSheet from '@/renderer/components/chat/MobileActionSheet';
import {
  AelixSessionDrawer,
  AelixSessionPills,
  aelixSheetEntries,
  useAelixSessionControls,
} from '@/renderer/pages/conversation/runtime/AelixSessionControls';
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

const restart = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock('@/renderer/components/agent/AcpRuntimeRestartButton', () => ({
  useAcpRuntimeRestart: () => ({ restart, restarting: false }),
}));

vi.mock('@/common/adapter/httpBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/common/adapter/httpBridge')>()),
  getBaseUrl: () => '',
  resolveCoreCsrfToken: () => 'csrf',
  wsEmitter: () => ({ on: () => () => undefined, emit: () => undefined }),
}));

const LIST = '_aelix/session/extensions/overrides/list';
const SET = '_aelix/session/extensions/overrides/set';
const NOTES = 'aelix-notes:notes';
const CALENDAR = 'aelix-calendar:calendar';
type Row = { extensionId: string; defaultEnabled: boolean | null; override: string } & Json;

const d16Result = (id: string) => structuredClone((d16 as Json[]).find((entry) => entry.id === id)?.result);
const listing = (id = 'list') => structuredClone(vector(id).result) as { generation: string; extensions: Row[] };
const relay = (result: unknown) => Response.json({ success: true, data: { result } });

let requests: unknown;
let bindingId: string;
let extensions: () => unknown;
let answer: () => unknown;
/** Holds the change open, as the approval card and the restart do. */
let gate: Promise<void> | undefined;
const posts: { bindingId: string; method: string; payload: Json }[] = [];
const changes = () => posts.filter(({ method }) => method === SET).map(({ payload }) => payload);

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

beforeEach(() => {
  posts.length = 0;
  requests = vector('discovery').withSnapshot;
  bindingId = 'b-21';
  extensions = () => listing();
  answer = () => vector('set-off').result;
  gate = undefined;
  installed.mockReset().mockResolvedValue(app(CURRENT));
  restart.mockReset().mockResolvedValue(undefined);
  window.__studioExtensions = { request: installed };
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'GET') {
      return Response.json({ success: true, data: { version: 1, bindingId, requests, notifications: [] } });
    }
    const post = JSON.parse(String(init.body)) as (typeof posts)[number];
    posts.push(post);
    if (post.method === LIST) return relay(extensions());
    if (post.method === SET) {
      await gate;
      return relay(answer());
    }
    if (post.method.endsWith('/profiles/list')) return relay({ ...(d16Result('profiles-list-page-2') as Json) });
    if (post.method.endsWith('/selections/list')) return relay(d16Result('selections-list-skill'));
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
      extensions = () => {
        const next = listing();
        Object.assign(next.extensions[1], { defaultEnabled: false, desiredEnabled: false, state: 'disabled' });
        return next;
      };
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
    const { promise, resolve: release } = Promise.withResolvers<void>();
    gate = promise;
    await openPanel();
    await choose(NOTES, 'Off');
    // The approval card is open in the conversation. The choice is shown, and nothing else can be chosen.
    expect(screen.getByTestId('aelix-controls-writing').textContent).toContain('answer it in the conversation');
    expect(choices(NOTES)[2]).toEqual(['Off', true, true]);
    expect(choices(CALENDAR).every(([, , disabled]) => disabled)).toBe(true);
    await choose(CALENDAR, 'On');
    expect(changes()).toHaveLength(1);

    extensions = () => {
      const next = listing();
      next.extensions[1] = (vector('set-off').result as { extension: Row }).extension;
      return next;
    };
    const toolReads = posts.filter(({ method }) => method.endsWith('/selections/list')).length;
    release();
    await settle();
    expect(changes()).toEqual([
      { extensionId: NOTES, value: 'off', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) },
    ]);
    expect(notice()).toBe('Notes is off in this conversation. This applies from your next message.');
    expect(choices(NOTES)[2]).toEqual(['Off', true, false]);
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

  it('returns to the app default with the third choice', async () => {
    extensions = () => {
      const next = listing();
      next.extensions[1] = (vector('set-off').result as { extension: Row }).extension;
      return next;
    };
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
  ])('explains %s and keeps the previous choice', async (id, text) => {
    answer = () => vector(id).result;
    await openPanel();
    await choose(NOTES, 'Off');
    expect(notice()).toBe(text);
    expect(choices(NOTES)[0]).toEqual(['App default (on)', true, false]);
    expect(changes()).toHaveLength(1);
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
