/**
 * Every way the desktop app opens its WebUI: from Settings, again at launch and with `--webui`.
 * The real launcher, listener and IPC contract run here; only Electron and the host are stand-ins.
 */

import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchStudioBackend, startBackend } from '@aionui/web-host';
import { ipcBridge } from '@/common';
import { registerDesktopBackendFetcher } from '@/common/adapter/desktopBackendFetch';
import type { WebUIFailure } from '@/common/adapter/ipcBridge';
import { bridge, type BridgeEventEmitter } from '@/common/platform/bridge';
import { initWebuiBridge } from '@process/bridge/webuiBridge';
import { resetPasswordCLI } from '@process/utils/resetPasswordCLI';
import {
  forgetInitialPassword,
  getDesktopWebUIStatus,
  restoreDesktopWebUIFromPreferences,
  startDesktopWebUI,
  startHeadlessWebUI,
  stopDesktopWebUI,
} from '@process/utils/webuiConfig';
import {
  accepts,
  freePort,
  keepListenersLocal,
  type StudioHost,
  replaceHost,
} from '../../../../packages/web-host/tests/fixtures/studioHost';

const directory = vi.hoisted(() => ({ path: '' }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock('electron', () => ({
  app: { getVersion: () => '0.0.0', isPackaged: false, getAppPath: () => '', getPath: () => directory.path },
}));
vi.mock('@process/utils/initStorage', () => ({
  getSystemDir: () => ({ cacheDir: directory.path, workDir: directory.path, logDir: directory.path }),
  readOfflineMode: () => false,
}));
vi.mock('@process/utils/utils', () => ({ getDataPath: () => directory.path }));

type Status = { running: boolean; allowRemote?: boolean; initialPassword?: string; failure?: WebUIFailure };

describe('Desktop WebUI', () => {
  let host: StudioHost;
  let port: number;
  let announced: Status[];
  let logged: ReturnType<typeof vi.fn>;
  let closeHost: () => Promise<void>;
  let stopListening: () => void;
  const listeners = (): string[] => host.events.filter((event) => event.startsWith('listen '));
  /** When the operator got a password, and when which listener opened. */
  const passwordAndListeners = (): string[] =>
    host.events.filter((event) => event === 'POST /api/webui/reset-password' || event.startsWith('listen '));

  beforeEach(async () => {
    directory.path = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-desktop-webui-'));
    logged = vi.fn();
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation(logged);
    }
    host = replaceHost();
    const backend = await startBackend({
      app: { version: '0.0.0', isPackaged: false, resourcesPath: '', userDataPath: directory.path },
      resolveBackend: () => 'studio-host',
      dataDir: directory.path,
    });
    closeHost = backend.stop;
    vi.stubGlobal('__backendPort', backend.port);
    registerDesktopBackendFetcher(fetchStudioBackend);
    keepListenersLocal(host.events);
    port = await freePort();

    // Deliver IPC in this process: what the main process answers and announces is what Settings sees.
    let emitter: BridgeEventEmitter;
    bridge.adapter({
      emit: (name, data) => void emitter.emit(name, data),
      on: (events) => void (emitter = events),
    });
    initWebuiBridge();
    announced = [];
    stopListening = ipcBridge.webui.statusChanged.on((status) => void announced.push(status));
  });

  afterEach(async () => {
    await stopDesktopWebUI();
    forgetInitialPassword();
    stopListening();
    await closeHost();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await fs.rm(directory.path, { recursive: true, force: true, maxRetries: 5 });
  });

  const savedWithNetworkAccess = (): Record<string, unknown> => ({
    'webui.desktop.enabled': true,
    'webui.desktop.allowRemote': true,
    'webui.desktop.port': port,
  });

  it('gives a new operator a password before it opens, and shows it', async () => {
    const opened = await ipcBridge.webui.start.invoke({ port, allowRemote: true });
    expect(passwordAndListeners()).toEqual(['POST /api/webui/reset-password', 'listen 0.0.0.0', 'listen ::1']);
    expect(opened).toMatchObject({ allowRemote: true, initialPassword: host.password });
    expect(announced).toEqual([expect.objectContaining({ running: true, initialPassword: host.password })]);
  });

  it('gives a new operator a password before it reopens at launch with network access', async () => {
    host.settings = savedWithNetworkAccess();
    await restoreDesktopWebUIFromPreferences();
    expect(passwordAndListeners()).toEqual(['POST /api/webui/reset-password', 'listen 0.0.0.0', 'listen ::1']);
    expect(announced).toEqual([
      expect.objectContaining({ running: true, allowRemote: true, initialPassword: host.password }),
    ]);
  });

  it('keeps the password an operator already has when it reopens at launch', async () => {
    host.password = 'chosen earlier';
    host.settings = savedWithNetworkAccess();
    await restoreDesktopWebUIFromPreferences();
    expect(host.password).toBe('chosen earlier');
    const status = await ipcBridge.webui.getStatus.invoke();
    expect(status).toMatchObject({ running: true, allowRemote: true, adminUsername: 'admin' });
    expect(status.initialPassword).toBeUndefined();
  });

  it('stays closed at launch when the operator cannot get a password, and says why', async () => {
    host.settings = savedWithNetworkAccess();
    host.replies.set('/api/webui/reset-password', { status: 500 });
    await restoreDesktopWebUIFromPreferences();
    expect(listeners()).toEqual([]);
    const closed = { running: false, failure: { reason: 'password', port } };
    expect(announced).toEqual([closed]);
    expect(await ipcBridge.webui.getStatus.invoke()).toMatchObject(closed);
  });

  it('opens at the next launch after one bad host reply kept it closed', async () => {
    host.password = 'chosen earlier';
    host.settings = savedWithNetworkAccess();
    host.replies.set('/api/auth/status', { status: 503 });
    await restoreDesktopWebUIFromPreferences();
    expect(await getDesktopWebUIStatus()).toMatchObject({ running: false, failure: { reason: 'password' } });
    expect(host.settings).toEqual(savedWithNetworkAccess());

    host.replies.clear();
    await restoreDesktopWebUIFromPreferences();
    const status = await getDesktopWebUIStatus();
    expect(status).toMatchObject({ running: true, allowRemote: true });
    expect(status).not.toHaveProperty('failure');
  });

  it('says so at launch when the host does not give the saved settings', async () => {
    host.replies.set('/api/settings/client', { status: 503 });
    await restoreDesktopWebUIFromPreferences();
    expect(await ipcBridge.webui.getStatus.invoke()).toMatchObject({ running: false, failure: { reason: 'other' } });
  });

  it('tells Settings when its port is not available, until it is turned off', async () => {
    const other = net.createServer();
    await new Promise<void>((resolve) => other.listen(port, '127.0.0.1', resolve));
    try {
      expect(await ipcBridge.webui.start.invoke({ port, allowRemote: false })).toBeNull();
      const closed = { running: false, failure: { reason: 'port', port } };
      expect(announced).toEqual([closed]);
      expect(await ipcBridge.webui.getStatus.invoke()).toMatchObject(closed);
      await ipcBridge.webui.stop.invoke();
      expect(announced.at(-1)).toEqual({ running: false });
      expect((await ipcBridge.webui.getStatus.invoke()).failure).toBeUndefined();
    } finally {
      await new Promise((resolve) => other.close(resolve));
    }
  });

  it.each([
    ['/api/settings/client', () => restoreDesktopWebUIFromPreferences()],
    ['/api/auth/status', () => ipcBridge.webui.start.invoke({ port, allowRemote: true })],
  ])('stops waiting for a host that never answers %s', async (route, change) => {
    host.waits.set(route, new Promise(() => {}));
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadlines = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(Math.min(ms, 50)));
    await change();
    expect(deadlines).toHaveBeenCalledExactlyOnceWith(60_000);
    expect(listeners()).toEqual([]);
    expect((await getDesktopWebUIStatus()).failure).toBeDefined();
  });

  it('answers Settings with the state after an announcement, not before it', async () => {
    let name = (): void => {};
    host.waits.set('/api/auth/internal/users/system', new Promise<void>((resolve) => (name = resolve)));
    const asked = ipcBridge.webui.getStatus.invoke();
    await vi.waitFor(() => expect(host.events).toContain('GET /api/auth/internal/users/system'));
    await startDesktopWebUI({ port, allowRemote: true });
    name();
    expect(await asked).toMatchObject({ running: true, allowRemote: true });
  });

  it('ends with the access that was asked for last when it is switched quickly', async () => {
    await Promise.all([
      startDesktopWebUI({ port, allowRemote: true }),
      startDesktopWebUI({ port, allowRemote: false }),
    ]);
    expect(await getDesktopWebUIStatus()).toMatchObject({ running: true, allowRemote: false });
    expect(listeners().slice(-2)).toEqual(['listen 127.0.0.1', 'listen ::1']);
    await stopDesktopWebUI();
    expect(await accepts(port)).toBe(false);
  });

  it('closes without asking the host, and says whether it was open', async () => {
    await startDesktopWebUI({ port, allowRemote: true });
    const asked = host.events.length;
    expect(await ipcBridge.webui.stop.invoke()).toBe(true);
    expect(await accepts(port)).toBe(false);
    expect(host.events.slice(asked)).toEqual([]);
    expect(await ipcBridge.webui.stop.invoke()).toBe(false);
  });

  it('stays closed when it is turned off while it reopens at launch', async () => {
    host.settings = savedWithNetworkAccess();
    const reopening = restoreDesktopWebUIFromPreferences();
    await ipcBridge.webui.stop.invoke();
    await reopening;
    expect(await getDesktopWebUIStatus()).toMatchObject({ running: false });
    expect(await accepts(port)).toBe(false);
    expect(announced.at(-1)).toEqual({ running: false });
  });

  it('reports what is really open while it reopens at launch', async () => {
    host.settings = savedWithNetworkAccess();
    const reopening = restoreDesktopWebUIFromPreferences();
    expect(await ipcBridge.webui.getStatus.invoke()).toMatchObject({ running: true, allowRemote: true });
    await reopening;
  });

  it('closes network access even if it cannot reopen without it', async () => {
    await startDesktopWebUI({ port, allowRemote: true });
    host.replies.set('/api/auth/status', { status: 500 });
    expect(await ipcBridge.webui.start.invoke({ port, allowRemote: false })).toBeNull();
    expect(await accepts(port)).toBe(false);
    expect(announced.at(-1)).toMatchObject({ running: false, failure: { reason: 'password' } });
  });

  it('shows the generated password until the operator replaces it', async () => {
    await startDesktopWebUI({ port, allowRemote: false });
    await startDesktopWebUI({ port, allowRemote: true });
    expect(await ipcBridge.webui.getStatus.invoke()).toMatchObject({ initialPassword: host.password });
    await ipcBridge.webui.passwordChanged.invoke();
    expect((await ipcBridge.webui.getStatus.invoke()).initialPassword).toBeUndefined();
  });

  describe('in the terminal', () => {
    let terminal: string;
    beforeEach(() => {
      terminal = '';
      const write = (chunk: unknown, ...rest: unknown[]): boolean => {
        terminal += String(chunk);
        for (const done of rest) if (typeof done === 'function') done();
        return true;
      };
      vi.spyOn(process.stdout, 'write').mockImplementation(write);
      vi.spyOn(process.stderr, 'write').mockImplementation(write);
    });
    // Console output also goes to the log files, which users share.
    const log = (): string => JSON.stringify(logged.mock.calls);

    it('prints a new operator password for --webui, without logging it', async () => {
      await startHeadlessWebUI({ port, allowRemote: true });
      expect(terminal).toContain(`Generated initial admin password: ${host.password}\n`);
      expect(log()).not.toContain(host.password);
    });

    it('prints nothing for --webui when the operator already has a password', async () => {
      host.password = 'chosen earlier';
      await startHeadlessWebUI({ port, allowRemote: true });
      expect(terminal).toBe('');
    });

    it('prints why --webui did not open', async () => {
      host.replies.set('/api/auth/status', { status: 503 });
      await expect(startHeadlessWebUI({ port, allowRemote: true })).rejects.toThrow();
      expect(terminal).toBe(
        'The WebUI did not open: Aelix Studio could not confirm the operator password. Start it again.\n'
      );

      host.replies.clear();
      host.password = 'chosen earlier';
      terminal = '';
      const other = net.createServer();
      await new Promise<void>((resolve) => other.listen(port, '127.0.0.1', resolve));
      try {
        await expect(startHeadlessWebUI({ port, allowRemote: false })).rejects.toThrow();
      } finally {
        await new Promise((resolve) => other.close(resolve));
      }
      expect(terminal).toContain(`port ${port} is not available`);
    });

    it('prints the password of --resetpass, without logging it', async () => {
      await resetPasswordCLI('admin');
      expect(terminal).toContain(host.password);
      expect(log()).not.toContain(host.password);
    });
  });
});
