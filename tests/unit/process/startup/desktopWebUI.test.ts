/**
 * Every way the desktop app opens its WebUI: from Settings, again at launch and with `--webui`.
 * The real launcher, listener and IPC contract run here; only Electron and the host are stand-ins.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchStudioBackend, startBackend } from '@aionui/web-host';
import { ipcBridge } from '@/common';
import { registerDesktopBackendFetcher } from '@/common/adapter/desktopBackendFetch';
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

type Status = { running: boolean; allowRemote?: boolean; initialPassword?: string };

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

  it('stays closed at launch when the operator cannot get a password', async () => {
    host.settings = savedWithNetworkAccess();
    host.replies.set('/api/webui/reset-password', { status: 500 });
    await restoreDesktopWebUIFromPreferences();
    expect(listeners()).toEqual([]);
    expect(host.settings['webui.desktop.enabled']).toBe(false);
  });

  it('tells Settings when it could not open', async () => {
    host.replies.set('/api/webui/reset-password', { status: 500 });
    expect(await ipcBridge.webui.start.invoke({ port, allowRemote: true })).toBeNull();
    expect(listeners()).toEqual([]);
    expect(await ipcBridge.webui.getStatus.invoke()).toMatchObject({ running: false });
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
    expect(announced.at(-1)).toEqual({ running: false });
  });

  it('shows the generated password until the operator replaces it', async () => {
    await startDesktopWebUI({ port, allowRemote: false });
    await startDesktopWebUI({ port, allowRemote: true });
    expect(await ipcBridge.webui.getStatus.invoke()).toMatchObject({ initialPassword: host.password });
    await ipcBridge.webui.passwordChanged.invoke();
    expect((await ipcBridge.webui.getStatus.invoke()).initialPassword).toBeUndefined();
  });

  describe('passwords in the terminal', () => {
    let terminal: string;
    beforeEach(() => {
      terminal = '';
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        terminal += String(chunk);
        return true;
      });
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

    it('prints the password of --resetpass, without logging it', async () => {
      await resetPasswordCLI('admin');
      expect(terminal).toContain(host.password);
      expect(log()).not.toContain(host.password);
    });
  });
});
