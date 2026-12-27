/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * DOM tests for the settings-side "Aelix global defaults" panel (#7 unit F). The panel runs on
 * the real NativeResources client; only the helper bridge and the conversation relay are faked.
 */

import React from 'react';
import type { IResponseMessage } from '@/common/adapter/ipcBridge';
import manualApproval from '@/renderer/services/runtime/NativeResources/acp-manual-approval-v1.json';
import d16 from '@/renderer/services/runtime/NativeResources/studio-7-d16-v1.json';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { hostManualCard } from '../_helpers/manualApprovalCard';

type Row = { saved: boolean; lock: { kind: string; value: boolean; reason: string } | null };
type Kind = 'tool' | 'skill' | 'mcp';
type Command = {
  action: string;
  kind: Kind;
  scope?: string;
  expectedRevision?: string;
  changes?: { key: string; on: boolean }[];
};

const fake = vi.hoisted(() => ({
  helper: vi.fn<(command: Command) => Promise<unknown>>(),
  relay: vi.fn<(path: string, body?: string) => Promise<unknown>>(),
  conversationGet: vi.fn(),
  ensureRuntime: vi.fn(),
  releaseRuntime: vi.fn(),
  confirm: vi.fn(),
  pendingApprovals: vi.fn(),
  reconnect: new Set<() => void>(),
  connected: new Set<() => void>(),
  approvals: new Set<(event: IResponseMessage) => void>(),
  removeApproval: new Set<(event: { conversation_id: string; id: string }) => void>(),
  userChange: new Set<() => void>(),
}));

/** Simulate sign-out or another user's sign-in. */
const changeUser = () => fake.userChange.forEach((handler) => handler());

vi.mock('@/renderer/hooks/context/AuthContext', () => ({
  onUserChange: (handler: () => void) => {
    fake.userChange.add(handler);
    return () => fake.userChange.delete(handler);
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key}(${Object.values(values).map(String).join('|')})` : key,
  }),
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    conversation: {
      get: { invoke: fake.conversationGet },
      ensureRuntime: { invoke: fake.ensureRuntime },
      renewViewLease: { invoke: vi.fn().mockResolvedValue(undefined) },
      releaseRuntime: { invoke: fake.releaseRuntime },
      releaseRuntimeOnPageHide: { invoke: fake.releaseRuntime },
      responseStream: {
        on: (handler: (event: IResponseMessage) => void) => {
          fake.approvals.add(handler);
          return () => fake.approvals.delete(handler);
        },
      },
      confirmation: {
        list: { invoke: fake.pendingApprovals },
        confirm: { invoke: fake.confirm },
        remove: {
          on: (handler: (event: { conversation_id: string; id: string }) => void) => {
            fake.removeApproval.add(handler);
            return () => fake.removeApproval.delete(handler);
          },
        },
      },
    },
  },
}));

vi.mock('@/common/adapter/httpBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/common/adapter/httpBridge')>()),
  wsEmitter: (name: string) => ({
    on: (run: () => void) => {
      const handlers = name === 'realtime.connected' ? fake.connected : fake.reconnect;
      handlers.add(run);
      return () => handlers.delete(run);
    },
  }),
}));

vi.mock('@/renderer/services/runtime/RunningInput/transport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/renderer/services/runtime/RunningInput/transport')>();
  return { ...actual, requestRelay: fake.relay };
});

import { AelixDefaultsPanel, resetRecoveryForRuntimeChange } from '@/renderer/pages/settings/ToolsSettings/AelixNative';

// ---------------------------------------------------------------------------
// Global helper fake: one store per kind with a revision guarded like the native writer.

type Store = { revision: number; writable: boolean; reason: string | null; rows: Record<string, Row> };
let stores: Record<Kind, Store>;
/** When set, the next global write commits nothing and reports no changed rows. */
let helperNoop: boolean;
let runtimeId: string;

const globalRow = (key: string, row: Row) => ({
  key,
  label: key,
  role: 'item',
  saved: row.saved,
  decidedBy: 'global',
  lock: row.lock,
  problem: null,
});

function helperReply(command: Command): unknown {
  if (command.action === 'runtime/identity') return { ok: true, data: { runtimeId } };
  const store = stores[command.kind];
  const revision = `g.${command.kind}.${store.revision}`;
  if (command.action === 'selections/list') {
    return {
      ok: true,
      data: {
        scope: 'global',
        kind: command.kind,
        revision,
        effect: command.kind === 'mcp' ? 'restart' : 'next_request',
        writable: store.writable,
        reason: store.reason,
        exists: true,
        items: Object.entries(store.rows).map(([key, row]) => globalRow(key, row)),
        diagnostics: [],
        nextCursor: null,
      },
    };
  }
  if (command.action === 'selections/set') {
    if (command.expectedRevision !== revision)
      return { ok: false, code: 'REVISION_CONFLICT', currentRevision: revision };
    if (helperNoop) {
      return {
        ok: true,
        data: {
          scope: 'global',
          kind: command.kind,
          revision,
          saved: true,
          changed: [],
          mismatches: [],
          appliesAt: 'next_worker',
        },
      };
    }
    for (const change of command.changes ?? []) store.rows[change.key].saved = change.on;
    store.revision++;
    return {
      ok: true,
      data: {
        scope: 'global',
        kind: command.kind,
        revision: `g.${command.kind}.${store.revision}`,
        saved: true,
        changed: (command.changes ?? []).map(({ key, on }) => ({ key, saved: on })),
        mismatches: [],
        appliesAt: 'next_worker',
      },
    };
  }
  throw new Error('unexpected helper action ' + command.action);
}

/** Simulate the Aelix CLI writing the global store outside Studio. */
function cliWrite(kind: Kind, key: string, on: boolean) {
  stores[kind].rows[key].saved = on;
  stores[kind].revision++;
}

const resourceCommands = () =>
  fake.helper.mock.calls.map(([command]) => command).filter(({ action }) => action !== 'runtime/identity');

const helperWrites = () =>
  fake.helper.mock.calls.map(([command]) => command).filter((c) => c.action === 'selections/set');

// ---------------------------------------------------------------------------
// Conversation relay fake: discovery plus session selections for c-17.

type SessionRow = Row & {
  applied: boolean;
  inForce: boolean;
  live: boolean | null;
  pending: boolean;
  decidedBy?: 'global' | 'project';
};
let session: Record<Kind, Record<string, SessionRow>>;
/** When set, the next project write's outcome is lost and its binding is replaced. */
let loseNextWrite: boolean;
/** Set after a lost write: the next list finds the conversation detached. */
let detachNextList = false;
let applyMode: 'applied' | 'deferred';
let writeMismatches: { key: string; reason: string }[];

const DISCOVERY = {
  version: 1,
  bindingId: 'b-21',
  requests: [
    '_aelix/session/requests/lookup',
    '_aelix/session/profiles/list',
    '_aelix/session/selections/list',
    '_aelix/session/selections/set',
  ],
  notifications: [],
};

function sessionList(kind: Kind) {
  return {
    kind,
    effect: kind === 'mcp' ? 'restart' : 'next_request',
    scopes: {
      global: { writable: false, reason: 'management-helper', exists: true },
      project: { writable: true, reason: null, exists: true },
    },
    items: Object.entries(session[kind]).map(([key, row]) => ({
      key,
      label: key === 'opaque:review' ? 'Review skill' : key,
      role: 'item',
      loaded: true,
      saved: row.saved,
      decidedBy: row.decidedBy ?? 'project',
      applied: row.applied,
      inForce: row.inForce,
      live: row.live,
      pending: row.pending,
      lock: row.lock,
      problem: null,
    })),
    policyPending: false,
    diagnostics: [],
    toolOverride: null,
    activeTools: kind === 'tool' ? Object.keys(session.tool).filter((key) => session.tool[key].inForce) : null,
    nextCursor: null,
  };
}

function relayReply(path: string, body?: string): unknown {
  if (!/^\/api\/conversations\/c-1[78]\/acp-extensions$/.test(path)) throw new Error('unexpected relay path ' + path);
  if (body === undefined) return { kind: 'success', data: DISCOVERY };
  const { method, payload } = JSON.parse(body) as { method: string; payload: Command & { requestId?: string } };
  if (method === '_aelix/session/requests/lookup') {
    return { kind: 'failure', failure: { status: 409, code: 'EXT_STALE_BINDING' } };
  }
  if (method === '_aelix/session/selections/list' && detachNextList) {
    detachNextList = false;
    return { kind: 'failure', failure: { status: 409, code: 'EXT_NO_LIVE_TASK' } };
  }
  if (method === '_aelix/session/selections/set' && loseNextWrite) {
    loseNextWrite = false;
    detachNextList = true;
    return { kind: 'failure', failure: { status: 502, code: 'EXT_OUTCOME_UNKNOWN' } };
  }
  if (method === '_aelix/session/selections/list')
    return { kind: 'success', data: { result: sessionList(payload.kind) } };
  if (method === '_aelix/session/selections/set') {
    for (const change of payload.changes ?? []) {
      const row = session[payload.kind][change.key];
      row.saved = change.on;
      row.pending = true;
    }
    const mcp = payload.kind === 'mcp';
    return {
      kind: 'success',
      data: {
        result: {
          accepted: true,
          scope: 'project',
          kind: payload.kind,
          effect: mcp ? 'restart' : 'next_request',
          written: [mcp ? '.aelix/mcp.json' : '.aelix/settings.json'],
          changed: (payload.changes ?? []).map(({ key, on }) => ({ key, saved: on })),
          mismatches: writeMismatches,
          apply: mcp
            ? null
            : {
                applied: applyMode === 'applied',
                deferred: applyMode === 'deferred',
                turnedOn: [],
                turnedOff: [],
                warning: null,
              },
        },
      },
    };
  }
  throw new Error('unexpected relay method ' + method);
}

const relayWrites = () =>
  fake.relay.mock.calls
    .filter(([, body]) => body !== undefined)
    .map(([, body]) => JSON.parse(body ?? '{}') as { method: string; payload: Command })
    .filter(({ method }) => method === '_aelix/session/selections/set');

beforeEach(() => {
  changeUser();
  helperNoop = false;
  runtimeId = 'a'.repeat(64);
  fake.confirm.mockReset().mockResolvedValue(undefined);
  fake.pendingApprovals.mockReset().mockResolvedValue([]);
  loseNextWrite = false;
  stores = {
    tool: {
      revision: 1,
      writable: true,
      reason: null,
      rows: {
        bash: { saved: true, lock: { kind: 'cli', value: false, reason: 'launch-locked' } },
        read: { saved: true, lock: null },
        write: { saved: false, lock: null },
      },
    },
    skill: { revision: 1, writable: true, reason: null, rows: { review: { saved: true, lock: null } } },
    mcp: { revision: 1, writable: true, reason: null, rows: { 'local-docs': { saved: true, lock: null } } },
  };
  session = {
    tool: { read: { saved: true, lock: null, applied: true, inForce: true, live: true, pending: false } },
    skill: { review: { saved: true, lock: null, applied: true, inForce: true, live: null, pending: false } },
    mcp: { 'local-docs': { saved: true, lock: null, applied: true, inForce: true, live: true, pending: false } },
  };
  applyMode = 'deferred';
  writeMismatches = [];
  fake.helper.mockReset().mockImplementation(async (command) => helperReply(command));
  fake.relay.mockReset().mockImplementation(async (path, body) => relayReply(path, body));
  fake.ensureRuntime.mockReset().mockResolvedValue({ recovered: false, config_options: [], runtime: null });
  fake.releaseRuntime.mockReset().mockResolvedValue(undefined);
  fake.conversationGet
    .mockReset()
    .mockResolvedValue({ id: 'c-17', type: 'acp', name: 'Demo', extra: { backend: 'aelix', workspace: '/work/demo' } });
  window.__studioNativeResources = { request: (command) => fake.helper(command as Command) };
});

afterEach(() => {
  cleanup();
  delete window.__studioNativeResources;
});

const switchOf = (key: string) => within(screen.getByTestId(`aelix-row-${key}`)).getByRole('switch');

describe('Aelix global defaults panel', () => {
  it('lists global tool defaults with lock reasons and the sessionless effective-state note', async () => {
    render(<AelixDefaultsPanel kinds={['tool', 'mcp']} />);

    await screen.findByTestId('aelix-row-read');
    expect(screen.queryByTestId('aelix-scope')).not.toBeInTheDocument();
    expect(screen.getByTestId('aelix-effective-unknown')).toHaveTextContent('settings.aelixNative.effectiveUnknown');
    expect(screen.getByTestId('aelix-lock-bash')).toHaveTextContent(
      'settings.aelixNative.lock.title(settings.aelixNative.off|settings.aelixNative.lock.reason.launchLocked)'
    );
    expect(switchOf('bash')).toBeDisabled();
    expect(switchOf('read')).not.toBeDisabled();
    expect(fake.helper).toHaveBeenCalledWith({ action: 'selections/list', scope: 'global', kind: 'tool' });
    expect(fake.relay).not.toHaveBeenCalled();
  });

  it('shows a read-only scope reason and disables every switch', async () => {
    stores.mcp.writable = false;
    stores.mcp.reason = 'env-config';
    render(<AelixDefaultsPanel kinds={['mcp']} />);

    await screen.findByTestId('aelix-row-local-docs');
    expect(screen.getByTestId('aelix-scope-readonly')).toHaveTextContent('settings.aelixNative.scopeReason.envConfig');
    expect(switchOf('local-docs')).toBeDisabled();
  });

  it('saves a global change with the listed revision and reports when it applies', async () => {
    render(<AelixDefaultsPanel kinds={['tool', 'mcp']} />);

    fireEvent.click(await waitFor(() => switchOf('write')));
    fireEvent.click(screen.getByTestId('aelix-save'));

    expect(await screen.findByTestId('aelix-save-notice')).toHaveTextContent('settings.aelixNative.saved.nextWorker');
    expect(helperWrites()).toEqual([
      expect.objectContaining({ kind: 'tool', expectedRevision: 'g.tool.1', changes: [{ key: 'write', on: true }] }),
    ]);
    expect(stores.tool.rows.write.saved).toBe(true);
    expect(switchOf('write')).toBeChecked();
  });

  it('reports a saved global MCP change as applying at the next worker start', async () => {
    render(<AelixDefaultsPanel kinds={['tool', 'mcp']} />);
    await screen.findByTestId('aelix-row-read');

    fireEvent.click(screen.getByText('settings.aelixNative.kind.mcp'));
    fireEvent.click(await waitFor(() => switchOf('local-docs')));
    fireEvent.click(screen.getByTestId('aelix-save'));

    expect(await screen.findByTestId('aelix-save-notice')).toHaveTextContent('settings.aelixNative.saved.nextWorker');
  });

  it('names a row with a blank contract label with the localized fallback', async () => {
    fake.helper.mockImplementation(async (command) => {
      const reply = helperReply(command) as { ok: boolean; data?: { items?: { key: string; label: string }[] } };
      for (const item of reply.data?.items ?? []) if (item.key === 'write') item.label = ' ';
      return reply;
    });
    render(<AelixDefaultsPanel kinds={['tool']} />);
    const row = await screen.findByTestId('aelix-row-settings.aelixNative.unknownValue');
    expect(row).toHaveTextContent('settings.aelixNative.unknownValue');
    expect(within(row).getByRole('switch', { name: 'settings.aelixNative.unknownValue' })).toBeInTheDocument();
  });

  it('sends the staged choice again when Save is pressed after a busy refusal', async () => {
    let refuse = true;
    fake.helper.mockImplementation(async (command) => {
      if (command.action === 'selections/set' && refuse) {
        refuse = false;
        return { ok: false, code: 'BUSY' };
      }
      return helperReply(command);
    });
    render(<AelixDefaultsPanel kinds={['tool']} />);
    fireEvent.click(await waitFor(() => switchOf('write')));
    fireEvent.click(screen.getByTestId('aelix-save'));
    await screen.findByTestId('aelix-save-failure');
    expect(switchOf('write')).toBeChecked();

    fireEvent.click(screen.getByTestId('aelix-save'));
    await screen.findByTestId('aelix-save-notice');
    expect(helperWrites()).toHaveLength(2);
    expect(helperWrites()[1]).toMatchObject({ changes: [{ key: 'write', on: true }] });
  });

  it('keeps earlier staged choices when another switch is toggled after a busy refusal', async () => {
    let refuse = true;
    fake.helper.mockImplementation(async (command) => {
      if (command.action === 'selections/set' && refuse) {
        refuse = false;
        return { ok: false, code: 'BUSY' };
      }
      return helperReply(command);
    });
    render(<AelixDefaultsPanel kinds={['tool']} />);
    fireEvent.click(await waitFor(() => switchOf('write')));
    fireEvent.click(screen.getByTestId('aelix-save'));
    await screen.findByTestId('aelix-save-failure');

    fireEvent.click(switchOf('read'));
    fireEvent.click(screen.getByTestId('aelix-save'));
    await screen.findByTestId('aelix-save-notice');
    expect(helperWrites()).toHaveLength(2);
    expect(helperWrites()[1].changes).toEqual(
      expect.arrayContaining([
        { key: 'write', on: true },
        { key: 'read', on: false },
      ])
    );
    expect(helperWrites()[1].changes).toHaveLength(2);
  });

  it('shows the current value after a CLI conflict and writes again only when the user re-applies', async () => {
    render(<AelixDefaultsPanel kinds={['tool']} />);
    fireEvent.click(await waitFor(() => switchOf('read')));
    // The CLI changes another key after Studio listed the store.
    cliWrite('tool', 'write', true);
    fireEvent.click(screen.getByTestId('aelix-save'));

    const retry = await screen.findByTestId('aelix-retry-conflict');
    expect(within(retry).getByTestId('aelix-retry-row-read')).toHaveTextContent(
      'settings.aelixNative.retry.current(settings.aelixNative.on)'
    );
    expect(within(retry).getByTestId('aelix-retry-row-read')).toHaveTextContent(
      'settings.aelixNative.retry.choice(settings.aelixNative.off)'
    );
    // The fresh list shows the CLI's value; nothing was overwritten or retried silently.
    expect(switchOf('write')).toBeChecked();
    expect(helperWrites()).toHaveLength(1);
    expect(stores.tool.rows.read.saved).toBe(true);

    fireEvent.click(within(retry).getByTestId('aelix-reapply'));
    await screen.findByTestId('aelix-save-notice');
    expect(helperWrites()).toHaveLength(2);
    expect(helperWrites()[1]).toMatchObject({ expectedRevision: 'g.tool.2', changes: [{ key: 'read', on: false }] });
    expect(stores.tool.rows).toMatchObject({ read: { saved: false }, write: { saved: true } });
  });

  it('restores only the picked items to the original scope and flags later CLI changes', async () => {
    render(<AelixDefaultsPanel kinds={['tool']} />);
    fireEvent.click(await waitFor(() => switchOf('read')));
    fireEvent.click(switchOf('write'));
    fireEvent.click(screen.getByTestId('aelix-save'));
    await screen.findByTestId('aelix-save-notice');
    expect(stores.tool.rows).toMatchObject({ read: { saved: false }, write: { saved: true } });

    // The CLI changes the store afterwards; reload to observe it.
    cliWrite('tool', 'write', true);
    fireEvent.click(screen.getByText('settings.aelixNative.reload'));
    await waitFor(() => expect(resourceCommands()).toHaveLength(4));

    fireEvent.click(await screen.findByTestId('aelix-recovery-open'));
    const modal = await screen.findByTestId('aelix-recovery-modal');
    expect(modal).toHaveTextContent('settings.aelixNative.recovery.changedElsewhere');
    const readRow = within(modal).getByTestId('aelix-recovery-row-read');
    expect(readRow).toHaveTextContent('settings.aelixNative.recovery.previous(settings.aelixNative.on)');
    expect(readRow).toHaveTextContent('settings.aelixNative.recovery.current(settings.aelixNative.off)');
    expect(screen.getByTestId('aelix-recovery-restore')).toBeDisabled();

    fireEvent.click(within(readRow).getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('aelix-recovery-restore'));

    await screen.findByText(/settings\.aelixNative\.recovery\.restored/);
    expect(helperWrites()).toHaveLength(2);
    expect(helperWrites()[1]).toMatchObject({
      scope: 'global',
      kind: 'tool',
      expectedRevision: 'g.tool.3',
      changes: [{ key: 'read', on: true }],
    });
    expect(stores.tool.rows).toMatchObject({ read: { saved: true }, write: { saved: true } });
    // The unpicked item stays available for a later restore.
    fireEvent.click(screen.getByTestId('aelix-recovery-open'));
    const remaining = await screen.findByTestId('aelix-recovery-modal');
    expect(within(remaining).queryByTestId('aelix-recovery-row-read')).not.toBeInTheDocument();
    expect(within(remaining).getByTestId('aelix-recovery-row-write')).toBeInTheDocument();
  });

  it('opens on "This project" from a conversation, shows the workspace and switches scopes', async () => {
    render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);

    expect(await screen.findByTestId('aelix-workspace')).toHaveTextContent(
      'settings.aelixNative.workspace(/work/demo)'
    );
    expect(screen.getByTestId('aelix-project-impact')).toHaveTextContent('settings.aelixNative.projectImpact');
    expect(screen.getByTestId('aelix-project-impact')).toHaveTextContent('settings.aelixNative.noConversationOverride');
    expect(await screen.findByTestId('aelix-effective-review')).toHaveTextContent(
      'settings.aelixNative.state.applied · settings.aelixNative.state.inForce · settings.aelixNative.state.liveUnknown'
    );
    expect(fake.helper.mock.calls.map(([command]) => command.action)).not.toContain('selections/list');

    fireEvent.click(screen.getByText('settings.aelixNative.scope.global'));
    await screen.findByTestId('aelix-effective-unknown');
    expect(screen.queryByTestId('aelix-project-impact')).not.toBeInTheDocument();
    expect(fake.helper).toHaveBeenCalledWith({ action: 'selections/list', scope: 'global', kind: 'skill' });

    fireEvent.click(screen.getByText('settings.aelixNative.scope.project'));
    await screen.findByTestId('aelix-effective-review');
    const lists = fake.relay.mock.calls.filter(([, body]) => body?.includes('selections/list'));
    const discoveries = fake.relay.mock.calls.filter(([, body]) => body === undefined);
    expect(lists).toHaveLength(2);
    expect(discoveries).toHaveLength(2);
  });

  it('attaches a settings view only for the builtin Aelix conversation and releases it on departure', async () => {
    let attached = false;
    fake.ensureRuntime.mockImplementation(async () => {
      attached = true;
      return { recovered: false, config_options: [], runtime: null };
    });
    fake.relay.mockImplementation(async (path, body) =>
      attached ? relayReply(path, body) : { kind: 'failure', failure: { status: 409, code: 'EXT_NO_LIVE_TASK' } }
    );
    const view = render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
    await screen.findByTestId('aelix-row-review');
    const { view_id } = fake.ensureRuntime.mock.calls[0][0];
    expect(view_id).toEqual(expect.any(String));
    view.unmount();
    expect(fake.releaseRuntime).toHaveBeenCalledWith({ conversation_id: 'c-17', view_id });
  });

  it('does not attach an unrelated conversation from the settings URL', async () => {
    fake.conversationGet.mockResolvedValue({ id: 'c-17', type: 'acp', extra: { backend: 'claude' } });
    render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
    await screen.findByTestId('aelix-project-failure');
    expect(fake.ensureRuntime).not.toHaveBeenCalled();
    expect(fake.relay).not.toHaveBeenCalled();
  });

  it('marks a project skill save as pending until the next request', async () => {
    render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
    fireEvent.click(await waitFor(() => switchOf('review')));
    fireEvent.click(screen.getByTestId('aelix-save'));

    expect(await screen.findByTestId('aelix-save-notice')).toHaveTextContent('settings.aelixNative.saved.deferred');
    expect(screen.getByTestId('aelix-pending-review')).toHaveTextContent(
      'settings.aelixNative.state.pendingNextRequest'
    );
    expect(relayWrites()).toEqual([
      expect.objectContaining({
        method: '_aelix/session/selections/set',
        payload: expect.objectContaining({ scope: 'project', kind: 'skill', changes: [{ key: 'review', on: false }] }),
      }),
    ]);
    expect(fake.helper.mock.calls.map(([command]) => command.action)).not.toContain('selections/list');
  });

  it('drops prior recovery when the helper reports a different runtime or root', async () => {
    render(<AelixDefaultsPanel kinds={['skill']} />);
    fireEvent.click(await waitFor(() => switchOf('review')));
    fireEvent.click(screen.getByTestId('aelix-save'));
    await screen.findByTestId('aelix-recovery-open');

    runtimeId = 'b'.repeat(64);
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(screen.queryByTestId('aelix-recovery-open')).toBeNull());
    await waitFor(() => expect(switchOf('review')).toBeEnabled());
  });

  it('saves a fresh project change through the relay if the global helper is unavailable', async () => {
    fake.helper.mockResolvedValue({ ok: false, code: 'HELPER_UNAVAILABLE' });
    render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
    fireEvent.click(await waitFor(() => switchOf('review')));
    fireEvent.click(screen.getByTestId('aelix-save'));
    await screen.findByTestId('aelix-save-notice');
    expect(relayWrites()).toHaveLength(1);
    expect(screen.queryByTestId('aelix-recovery-open')).toBeNull();
  });

  it('blocks project recovery when the runtime identity cannot be verified', async () => {
    render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
    fireEvent.click(await waitFor(() => switchOf('review')));
    fireEvent.click(screen.getByTestId('aelix-save'));
    fireEvent.click(await screen.findByTestId('aelix-recovery-open'));
    fireEvent.click(within(await screen.findByTestId('aelix-recovery-row-review')).getByRole('checkbox'));
    fake.helper.mockResolvedValue({ ok: false, code: 'HELPER_UNAVAILABLE' });
    fireEvent.click(screen.getByTestId('aelix-recovery-restore'));
    await screen.findByTestId('aelix-save-failure');
    expect(relayWrites()).toHaveLength(1);
  });

  it('retires project recovery when the same conversation gets a replacement binding', async () => {
    let bindingId = 'b-21';
    fake.relay.mockImplementation(async (path, body) =>
      body === undefined ? { kind: 'success', data: { ...DISCOVERY, bindingId } } : relayReply(path, body)
    );
    render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
    fireEvent.click(await waitFor(() => switchOf('review')));
    fireEvent.click(screen.getByTestId('aelix-save'));
    await screen.findByTestId('aelix-recovery-open');

    fireEvent.click(screen.getByText('settings.aelixNative.scope.global'));
    await screen.findByTestId('aelix-effective-unknown');
    bindingId = 'replacement-binding';
    fireEvent.click(screen.getByText('settings.aelixNative.scope.project'));
    await screen.findByTestId('aelix-effective-review');
    expect(screen.queryByTestId('aelix-recovery-open')).toBeNull();
    expect(relayWrites()).toHaveLength(1);
  });

  it('discards a project draft visibly when its binding was replaced during the save', async () => {
    let bindingId = 'b-21';
    fake.relay.mockImplementation(async (path, body) => {
      if (body === undefined) return { kind: 'success', data: { ...DISCOVERY, bindingId } };
      if (body.includes('selections/set')) {
        bindingId = 'replacement-binding';
        return { kind: 'failure', failure: { status: 409, code: 'EXT_STALE_BINDING' } };
      }
      return relayReply(path, body);
    });
    render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
    fireEvent.click(await waitFor(() => switchOf('review')));
    fireEvent.click(screen.getByTestId('aelix-save'));
    await waitFor(() => expect(relayWrites()).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId('aelix-save')).toBeNull());
    expect(screen.queryByTestId('aelix-save-failure') ?? screen.queryByTestId('aelix-list-failure')).not.toBeNull();
    expect(relayWrites()).toHaveLength(1);
  });

  it('shows a partial project save from the D16 missing-row refusal and reads back without replaying', async () => {
    const base = d16.find((row) => row.id === 'relay-error-unknown-row')!.result;
    const original = session.skill.review;
    delete session.skill.review;
    session.skill['opaque:review'] = original;
    fake.relay.mockImplementation(async (path, body) => {
      if (!body?.includes('selections/set')) return relayReply(path, body);
      delete session.skill['opaque:review'];
      return {
        kind: 'success',
        data: {
          result: {
            ...base,
            written: ['.aelix/settings.json'],
            mismatches: [{ key: 'opaque:review', reason: 'missing' }],
          },
        },
      };
    });

    const { container } = render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
    const row = await screen.findByRole('switch', { name: 'Review skill' });
    expect(container.innerHTML).not.toContain('opaque:review');
    fireEvent.click(row);
    fireEvent.click(screen.getByTestId('aelix-save'));

    expect(await screen.findByTestId('aelix-partial-save')).toHaveTextContent('Review skill');
    expect(relayWrites().map(({ payload }) => payload.changes)).toEqual([[{ key: 'opaque:review', on: false }]]);
    expect(screen.queryByTestId('aelix-row-opaque:review')).toBeNull();
  });

  it.each(['first socket open', 'reconnect'] as const)(
    'reconciles cards across %s without answering them',
    async (event) => {
      fake.relay.mockImplementation(async (path, body) =>
        body?.includes('selections/set') ? new Promise(() => {}) : relayReply(path, body)
      );
      render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
      fireEvent.click(await waitFor(() => switchOf('review')));
      fireEvent.click(screen.getByTestId('aelix-save'));
      await waitFor(() => expect(relayWrites()).toHaveLength(1));
      const id = 'studio-manual-reconnected-fixture';
      fake.pendingApprovals.mockResolvedValue([
        {
          id,
          call_id: id,
          title: 'Create project settings?',
          command_type: 'edit',
          options: [
            { label: 'Create once', value: 'allow-once' },
            { label: 'Decline', value: 'reject-once' },
          ],
        },
      ]);
      const listeners = event === 'first socket open' ? fake.connected : fake.reconnect;
      act(() => listeners.forEach((notify) => notify()));
      await screen.findByTestId('message-permission-option-allow-once');

      fake.pendingApprovals.mockResolvedValue([]);
      act(() => fake.reconnect.forEach((notify) => notify()));
      await waitFor(() => expect(screen.queryByTestId('message-permission-option-allow-once')).toBeNull());
      expect(fake.confirm).not.toHaveBeenCalled();
    }
  );

  it('answers a first-file approval through the existing card from project settings', async () => {
    const id = 'studio-manual-project-fixture';
    let finishWrite!: () => void;
    const waiting = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    fake.relay.mockImplementation(async (path, body) => {
      if (body?.includes('selections/set')) await waiting;
      return relayReply(path, body);
    });
    render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
    fireEvent.click(await waitFor(() => switchOf('review')));
    fireEvent.click(screen.getByTestId('aelix-save'));
    await waitFor(() => expect(relayWrites()).toHaveLength(1));

    act(() =>
      fake.approvals.forEach((stream) =>
        stream({
          type: 'permission',
          msg_id: id,
          turn_id: '',
          conversation_id: 'c-17',
          data: hostManualCard('project', id),
        })
      )
    );
    expect(fake.confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('message-permission-option-allow-once'));
    expect(fake.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        conversation_id: 'c-17',
        call_id: id,
        data: { value: 'allow-once' },
        always_allow: false,
      })
    );
    act(() => {
      fake.removeApproval.forEach((remove) => remove({ conversation_id: 'c-17', id }));
      finishWrite();
    });
    await screen.findByTestId('aelix-save-notice');
    expect(screen.queryByTestId('message-permission-option-allow-once')).toBeNull();
  });

  it.each([
    ['notSent', { kind: 'failure', failure: { status: 409, code: 'EXT_UNAVAILABLE' } }],
    ['undisplayable', { kind: 'success', data: { result: manualApproval.undisplayableSelection } }],
  ])('explains a project save that is %s and keeps the choice for an explicit retry', async (key, reply) => {
    fake.relay.mockImplementation(async (path, body) =>
      body?.includes('selections/set') ? reply : relayReply(path, body)
    );
    render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
    fireEvent.click(await waitFor(() => switchOf('review')));
    fireEvent.click(screen.getByTestId('aelix-save'));

    expect(await screen.findByTestId('aelix-save-failure')).toHaveTextContent(`settings.aelixNative.failure.${key}`);
    expect(switchOf('review')).not.toBeChecked();
    expect(screen.getByTestId('aelix-save')).toBeEnabled();
    expect(relayWrites()).toHaveLength(1);
  });

  it('attaches a reported mismatch to the saved row after a project save', async () => {
    applyMode = 'applied';
    writeMismatches = [{ key: 'review', reason: 'saved-value-differs' }];
    render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
    fireEvent.click(await waitFor(() => switchOf('review')));
    fireEvent.click(screen.getByTestId('aelix-save'));

    expect(await screen.findByTestId('aelix-save-notice')).toHaveTextContent('settings.aelixNative.saved.applied');
    expect(screen.getByTestId('aelix-mismatch-review')).toHaveTextContent(
      'settings.aelixNative.mismatch(settings.aelixNative.mismatchReason.savedValueDiffers)'
    );
    expect(screen.getByTestId('aelix-save-notice')).toHaveTextContent('settings.aelixNative.saved.mismatch');
  });

  it('marks a project MCP save as restart pending', async () => {
    render(<AelixDefaultsPanel kinds={['tool', 'mcp']} conversationId='c-17' />);
    await screen.findByTestId('aelix-row-read');
    expect(screen.getByTestId('aelix-project-impact')).toHaveTextContent('settings.aelixNative.toolOverrideHint');

    fireEvent.click(screen.getByText('settings.aelixNative.kind.mcp'));
    fireEvent.click(await waitFor(() => switchOf('local-docs')));
    fireEvent.click(screen.getByTestId('aelix-save'));

    expect(await screen.findByTestId('aelix-save-notice')).toHaveTextContent('settings.aelixNative.saved.restart');
    expect(screen.getByTestId('aelix-pending-local-docs')).toHaveTextContent(
      'settings.aelixNative.state.pendingRestart'
    );
  });

  it('asks to open the conversation when it has no live session', async () => {
    fake.relay.mockImplementation(async () => ({
      kind: 'failure',
      failure: { status: 409, code: 'EXT_NO_LIVE_TASK' },
    }));
    render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);

    expect(await screen.findByTestId('aelix-project-failure')).toHaveTextContent(
      'settings.aelixNative.failure.detached'
    );
    expect(fake.helper.mock.calls.map(([command]) => command.action)).not.toContain('selections/list');
  });
  it('drops restore records when the signed-in user changes or the runtime changes', async () => {
    const saveRead = async () => {
      fireEvent.click(await waitFor(() => switchOf('read')));
      fireEvent.click(screen.getByTestId('aelix-save'));
      await screen.findByTestId('aelix-save-notice');
      expect(screen.getByTestId('aelix-recovery-open')).toBeInTheDocument();
    };
    const first = render(<AelixDefaultsPanel kinds={['tool']} />);
    await saveRead();
    first.unmount();

    changeUser();
    const second = render(<AelixDefaultsPanel kinds={['tool']} />);
    await screen.findByTestId('aelix-row-read');
    expect(screen.queryByTestId('aelix-recovery-open')).not.toBeInTheDocument();
    await saveRead();
    second.unmount();

    resetRecoveryForRuntimeChange();
    render(<AelixDefaultsPanel kinds={['tool']} />);
    await screen.findByTestId('aelix-row-read');
    expect(screen.queryByTestId('aelix-recovery-open')).not.toBeInTheDocument();
  });

  it('labels a restore of an inherited project value as an explicit project value', async () => {
    session.skill.review.decidedBy = 'global';
    applyMode = 'applied';
    render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
    fireEvent.click(await waitFor(() => switchOf('review')));
    fireEvent.click(screen.getByTestId('aelix-save'));
    await screen.findByTestId('aelix-save-notice');

    fireEvent.click(screen.getByTestId('aelix-recovery-open'));
    const modal = await screen.findByTestId('aelix-recovery-modal');
    expect(within(modal).getByTestId('aelix-recovery-explicit-review')).toHaveTextContent(
      'settings.aelixNative.recovery.explicitProject'
    );
    fireEvent.click(within(within(modal).getByTestId('aelix-recovery-row-review')).getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('aelix-recovery-restore'));
    await screen.findByText(/settings\.aelixNative\.recovery\.restored/);
    expect(relayWrites()[1].payload).toMatchObject({ scope: 'project', changes: [{ key: 'review', on: true }] });
  });

  it('warns and keeps nothing to restore when the store reports no saved change', async () => {
    helperNoop = true;
    render(<AelixDefaultsPanel kinds={['tool']} />);
    fireEvent.click(await waitFor(() => switchOf('write')));
    fireEvent.click(screen.getByTestId('aelix-save'));

    expect(await screen.findByTestId('aelix-save-notice')).toHaveTextContent('settings.aelixNative.saved.noChange');
    expect(screen.queryByTestId('aelix-recovery-open')).not.toBeInTheDocument();
  });

  it('does not report its own restore as a change made elsewhere', async () => {
    render(<AelixDefaultsPanel kinds={['tool']} />);
    fireEvent.click(await waitFor(() => switchOf('read')));
    fireEvent.click(switchOf('write'));
    fireEvent.click(screen.getByTestId('aelix-save'));
    await screen.findByTestId('aelix-save-notice');

    fireEvent.click(screen.getByTestId('aelix-recovery-open'));
    let modal = await screen.findByTestId('aelix-recovery-modal');
    expect(modal).not.toHaveTextContent('settings.aelixNative.recovery.changedElsewhere');
    fireEvent.click(within(within(modal).getByTestId('aelix-recovery-row-read')).getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('aelix-recovery-restore'));
    await screen.findByText(/settings\.aelixNative\.recovery\.restored/);

    fireEvent.click(screen.getByTestId('aelix-recovery-open'));
    modal = await screen.findByTestId('aelix-recovery-modal');
    expect(within(modal).getByTestId('aelix-recovery-row-write')).toBeInTheDocument();
    expect(modal).not.toHaveTextContent('settings.aelixNative.recovery.changedElsewhere');
  });

  it('says so when re-applying finds every value already matching', async () => {
    render(<AelixDefaultsPanel kinds={['tool']} />);
    fireEvent.click(await waitFor(() => switchOf('read')));
    cliWrite('tool', 'read', false);
    fireEvent.click(screen.getByTestId('aelix-save'));

    fireEvent.click(within(await screen.findByTestId('aelix-retry-conflict')).getByTestId('aelix-reapply'));
    expect(await screen.findByTestId('aelix-nothing-to-apply')).toHaveTextContent(
      'settings.aelixNative.nothingToApply'
    );
    expect(helperWrites()).toHaveLength(1);
  });

  it('keeps a pending re-apply visible across a rediscovered conversation binding', async () => {
    render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
    fireEvent.click(await waitFor(() => switchOf('review')));
    loseNextWrite = true;
    fireEvent.click(screen.getByTestId('aelix-save'));

    // The write's outcome is unknown and the conversation detached, so the list cannot be read yet.
    const failure = await screen.findByTestId('aelix-list-failure');
    expect(screen.getByTestId('aelix-retry-unknown')).toBeInTheDocument();
    fireEvent.click(within(failure).getByText('settings.aelixNative.reload'));

    await screen.findByTestId('aelix-row-review');
    const retry = screen.getByTestId('aelix-retry-unknown');
    expect(within(retry).getByTestId('aelix-reapply')).not.toBeDisabled();
    expect(relayWrites()).toHaveLength(1);
  });

  it('titles the panel by scope, retries a failed discovery and passes an abort signal to the workspace read', async () => {
    let live = false;
    fake.relay.mockImplementation(async (path, body) =>
      live ? relayReply(path, body) : { kind: 'failure', failure: { status: 409, code: 'EXT_NO_LIVE_TASK' } }
    );
    render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);

    expect(screen.getByTestId('aelix-defaults-title')).toHaveTextContent('settings.aelixNative.titleProject');
    expect(screen.getByRole('radiogroup', { name: 'settings.aelixNative.scope.label' })).toBeInTheDocument();
    expect(fake.conversationGet).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-17', signal: expect.any(AbortSignal) })
    );
    const retry = await screen.findByTestId('aelix-project-retry');
    live = true;
    fireEvent.click(retry);
    await screen.findByTestId('aelix-row-review');

    fireEvent.click(screen.getByText('settings.aelixNative.scope.global'));
    expect(screen.getByTestId('aelix-defaults-title')).toHaveTextContent('settings.aelixNative.title');
  });

  it('switches to the new project when the conversation changes', async () => {
    const view = render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
    await screen.findByTestId('aelix-row-review');
    fake.conversationGet.mockResolvedValue({
      id: 'c-18',
      type: 'acp',
      extra: { backend: 'aelix', workspace: '/work/other' },
    });
    const toC17 = () => fake.relay.mock.calls.filter(([path]) => path.includes('/c-17/')).length;
    const before = toC17();

    view.rerender(<AelixDefaultsPanel kinds={['skill']} conversationId='c-18' />);
    expect(await screen.findByText('settings.aelixNative.workspace(/work/other)')).toBeInTheDocument();
    await waitFor(() =>
      expect(fake.relay.mock.calls.some(([path]) => path === '/api/conversations/c-18/acp-extensions')).toBe(true)
    );
    await screen.findByTestId('aelix-row-review');
    // The previous conversation's binding is never used after the switch.
    expect(toC17()).toBe(before);
  });

  it('waits to read global defaults until a deferred panel is on screen', async () => {
    const observers: ((entries: { isIntersecting: boolean }[]) => void)[] = [];
    const original = window.IntersectionObserver;
    window.IntersectionObserver = class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        observers.push(callback);
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;
    try {
      render(<AelixDefaultsPanel kinds={['tool', 'mcp']} deferUntilVisible />);
      await waitFor(() => expect(observers).toHaveLength(1));
      expect(fake.helper.mock.calls.map(([command]) => command.action)).not.toContain('selections/list');

      act(() => observers[0]([{ isIntersecting: true }]));
      await screen.findByTestId('aelix-row-read');
      expect(resourceCommands()).toHaveLength(1);
    } finally {
      window.IntersectionObserver = original;
    }
  });
  it('does not bring back a success notice after switching kind and back', async () => {
    render(<AelixDefaultsPanel kinds={['tool', 'mcp']} />);
    fireEvent.click(await waitFor(() => switchOf('write')));
    fireEvent.click(screen.getByTestId('aelix-save'));
    await screen.findByTestId('aelix-save-notice');

    fireEvent.click(screen.getByText('settings.aelixNative.kind.mcp'));
    await screen.findByTestId('aelix-row-local-docs');
    fireEvent.click(screen.getByText('settings.aelixNative.kind.tool'));
    await screen.findByTestId('aelix-row-read');
    expect(screen.queryByTestId('aelix-save-notice')).not.toBeInTheDocument();
  });

  it("drops the previous user's lists and restore records while the page stays open", async () => {
    render(<AelixDefaultsPanel kinds={['tool']} />);
    fireEvent.click(await waitFor(() => switchOf('read')));
    fireEvent.click(screen.getByTestId('aelix-save'));
    await screen.findByTestId('aelix-save-notice');
    expect(screen.getByTestId('aelix-recovery-open')).toBeInTheDocument();
    const lists = () => fake.helper.mock.calls.filter(([command]) => command.action === 'selections/list').length;
    const before = lists();

    act(() => changeUser());

    await waitFor(() => expect(lists()).toBe(before + 1));
    await screen.findByTestId('aelix-row-read');
    expect(screen.queryByTestId('aelix-recovery-open')).not.toBeInTheDocument();
    expect(screen.queryByTestId('aelix-save-notice')).not.toBeInTheDocument();
  });

  it('keeps an item available when the store reports it was not restored', async () => {
    render(<AelixDefaultsPanel kinds={['tool']} />);
    fireEvent.click(await waitFor(() => switchOf('read')));
    fireEvent.click(screen.getByTestId('aelix-save'));
    await screen.findByTestId('aelix-save-notice');

    helperNoop = true;
    fireEvent.click(screen.getByTestId('aelix-recovery-open'));
    let modal = await screen.findByTestId('aelix-recovery-modal');
    fireEvent.click(within(within(modal).getByTestId('aelix-recovery-row-read')).getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('aelix-recovery-restore'));
    expect(await screen.findByText(/settings\.aelixNative\.saved\.noChange/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('aelix-recovery-open'));
    modal = await screen.findByTestId('aelix-recovery-modal');
    expect(within(modal).getByTestId('aelix-recovery-row-read')).toBeInTheDocument();
  });
  it("never shows the previous user's workspace path after a user change", async () => {
    render(<AelixDefaultsPanel kinds={['skill']} conversationId='c-17' />);
    expect(await screen.findByTestId('aelix-workspace')).toHaveTextContent('/work/demo');

    fake.conversationGet.mockImplementation(() => new Promise(() => {}));
    act(() => changeUser());

    await waitFor(() => expect(fake.conversationGet).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('aelix-workspace')).not.toHaveTextContent('/work/demo');
  });
});
