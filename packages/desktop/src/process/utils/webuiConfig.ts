/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { getStudioWebUILocalUrl } from '@aionui/web-host/webui-defaults';
import { WEBUI_DEFAULT_PORT } from '@/common/config/constants';
import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { networkInterfaces } from 'os';
import { getSystemDir, readOfflineMode } from './initStorage';
import { ipcBridge } from '@/common';
import { httpRequest } from '@/common/adapter/httpBridge';
import type { WebUIFailure } from '@/common/adapter/ipcBridge';
import { fetchStudioBackend, OperatorPasswordRequiredError, startWebHost, type WebHostHandle } from '@aionui/web-host';
import { getDataPath } from './utils';

const WEBUI_CONFIG_FILE = 'webui.config.json';
const DESKTOP_WEBUI_ENABLED_KEY = 'webui.desktop.enabled';
const DESKTOP_WEBUI_ALLOW_REMOTE_KEY = 'webui.desktop.allowRemote';
const DESKTOP_WEBUI_PORT_KEY = 'webui.desktop.port';

/** A backend that never answers must not hold up later WebUI starts and stops. */
const BACKEND_TIMEOUT_MS = 60_000;

/**
 * Read WebUI preferences from the backend's /api/settings/client store.
 *
 * Historical note: this used to read from `ProcessConfig` (a local JSON file).
 * The renderer's `configService` was migrated to the backend HTTP store, but
 * this main-process path was not, so `webui.desktop.enabled` that the user
 * toggled via Settings was only ever persisted to SQLite — the next launch's
 * auto-restore always read `undefined` from the local file and did nothing,
 * yet the Settings page still showed the Switch as "on" (reading the SQLite
 * value), so users clicked the saved URL and got ERR_CONNECTION_REFUSED.
 */
async function readWebUIDesktopPreferences(): Promise<{
  enabled: boolean;
  allowRemote: boolean;
  port: number | undefined;
}> {
  const settings = await httpRequest<Record<string, unknown>>('GET', '/api/settings/client', undefined, {
    timeoutMs: BACKEND_TIMEOUT_MS,
  });
  const enabled = settings?.[DESKTOP_WEBUI_ENABLED_KEY] === true;
  const allowRemote = settings?.[DESKTOP_WEBUI_ALLOW_REMOTE_KEY] === true;
  const rawPort = settings?.[DESKTOP_WEBUI_PORT_KEY];
  const port = typeof rawPort === 'number' && rawPort > 0 ? rawPort : undefined;
  return { enabled, allowRemote, port };
}

export type WebUIUserConfig = {
  port?: number | string;
  allowRemote?: boolean;
  // Legacy fields, retired in favor of SQLite users table. Present only when
  // reading an older webui.config.json; stripped on every rewrite.
  passwordHash?: string;
  passwordUpdatedAt?: string;
  adminUsername?: string;
};

export const parsePortValue = (value: unknown): number | null => {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  const portNumber = typeof value === 'number' ? value : parseInt(String(value), 10);
  if (!Number.isFinite(portNumber) || portNumber < 1 || portNumber > 65535) {
    return null;
  }
  return portNumber;
};

export const parseBooleanEnv = (value?: string): boolean | null => {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return null;
};

export const loadUserWebUIConfig = (): { config: WebUIUserConfig; path: string | null; exists: boolean } => {
  try {
    const userDataPath = app.getPath('userData');
    const configPath = path.join(userDataPath, WEBUI_CONFIG_FILE);
    if (!fs.existsSync(configPath)) {
      return { config: {}, path: configPath, exists: false };
    }

    const raw = fs.readFileSync(configPath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return { config: {}, path: configPath, exists: false };
    }
    return { config: parsed as WebUIUserConfig, path: configPath, exists: true };
  } catch {
    return { config: {}, path: null, exists: false };
  }
};

/**
 * Atomic write of webui.config.json into the Electron userData dir.
 * Drops legacy password fields (passwordHash / passwordUpdatedAt); the SQLite
 * users table is now the single source of truth for credentials.
 * Write-to-tmp-then-rename prevents corruption if the process is killed mid-write.
 */
export const saveUserWebUIConfig = async (config: WebUIUserConfig): Promise<void> => {
  const userDataPath = app.getPath('userData');
  const configPath = path.join(userDataPath, WEBUI_CONFIG_FILE);
  const tmpPath = `${configPath}.tmp`;

  const sanitized: WebUIUserConfig = {};
  if (config.port !== undefined) sanitized.port = config.port;
  if (config.allowRemote !== undefined) sanitized.allowRemote = config.allowRemote;
  if (config.adminUsername !== undefined) sanitized.adminUsername = config.adminUsername;

  await fs.promises.mkdir(userDataPath, { recursive: true });
  const payload = JSON.stringify(sanitized, null, 2) + '\n';
  await fs.promises.writeFile(tmpPath, payload, { encoding: 'utf-8', mode: 0o600 });
  await fs.promises.rename(tmpPath, configPath);
};

export const resolveWebUIPort = (
  config: WebUIUserConfig,
  getSwitchValue: (flag: string) => string | undefined
): number => {
  const cliPort = parsePortValue(getSwitchValue('port') ?? getSwitchValue('webui-port'));
  if (cliPort) return cliPort;

  const envPort = parsePortValue(process.env.AIONUI_PORT ?? process.env.PORT);
  if (envPort) return envPort;

  const configPort = parsePortValue(config.port);
  if (configPort) return configPort;

  return WEBUI_DEFAULT_PORT;
};

export const resolveRemoteAccess = (config: WebUIUserConfig, isRemoteMode: boolean): boolean => {
  const envRemote = parseBooleanEnv(process.env.AIONUI_ALLOW_REMOTE || process.env.AIONUI_REMOTE);
  const hostHint = process.env.AIONUI_HOST?.trim();
  const hostRequestsRemote = hostHint ? ['0.0.0.0', '::', '::0'].includes(hostHint) : false;
  const configRemote = config.allowRemote === true;

  return isRemoteMode || hostRequestsRemote || envRemote === true || configRemote;
};

// ---------------------------------------------------------------------------
// Desktop-managed WebUI lifecycle
// ---------------------------------------------------------------------------

export type DesktopWebUIHandle = {
  port: number;
  allowRemote: boolean;
  localUrl: string;
  networkUrl?: string;
  lanIP?: string;
  initialPassword?: string;
};

let currentHandle: (WebHostHandle & { allowRemote: boolean }) | null = null;
/** The password generated for a new operator. Settings shows it until it is replaced or the app quits. */
let initialPassword: string | undefined;
/** Why the last attempt to open the WebUI failed. Settings shows it until the next attempt or stop. */
let failure: WebUIFailure | undefined;

/**
 * Starts, stops and the restore at launch run one at a time, in the order they were asked for.
 * Overlapping ones could leave a listener open that nothing tracks, or show a state that is not real.
 */
let lastChange: Promise<void> = Promise.resolve();
const settled = (): void => {};
function inOrder<T>(change: () => Promise<T>): Promise<T> {
  const result = lastChange.then(change);
  lastChange = result.then(settled, settled);
  return result;
}

/** The operator replaced the generated password: stop showing it. */
export function forgetInitialPassword(): void {
  initialPassword = undefined;
}

async function askBackend<T>(backendPort: number, route: string, options?: RequestInit): Promise<T> {
  const response = await fetchStudioBackend(`http://127.0.0.1:${backendPort}${route}`, {
    ...options,
    signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`[WebUI] ${route} returned ${response.status}`);
  return (await response.json()) as T;
}

/**
 * Give the operator account a password if it has none: on a fresh install the backend's users table
 * holds the seeded `system_default_user` row with an empty password_hash. An account that already
 * has one (an earlier start, or the upgrade path in ensureAdminUser) is left alone.
 */
async function ensureOperatorPassword(backendPort: number): Promise<void> {
  try {
    const status = await askBackend<{ needs_setup?: boolean }>(backendPort, '/api/auth/status');
    if (status.needs_setup === false) return;
    if (status.needs_setup !== true) throw new Error('[WebUI] /api/auth/status did not report the operator account');
    const reset = await askBackend<{ data?: { new_password?: string } }>(backendPort, '/api/webui/reset-password', {
      method: 'POST',
    });
    if (!reset.data?.new_password) throw new Error('[WebUI] /api/webui/reset-password returned no new_password');
    initialPassword = reset.data.new_password;
  } catch (error) {
    throw new OperatorPasswordRequiredError('the host could not confirm one', { cause: error });
  }
}

const getLanIP = (): string | null => {
  const nets = networkInterfaces();
  for (const name of Object.keys(nets)) {
    const netInfo = nets[name];
    if (!netInfo) continue;
    for (const net of netInfo) {
      const isIPv4 = net.family === 'IPv4' || (net.family as unknown) === 4;
      if (isIPv4 && !net.internal) return net.address;
    }
  }
  return null;
};

const toDesktopHandle = (handle: WebHostHandle, allowRemote: boolean): DesktopWebUIHandle => ({
  port: handle.port,
  allowRemote,
  localUrl: handle.localUrl,
  networkUrl: handle.networkUrl,
  lanIP: handle.lanIP,
  initialPassword,
});

function failureReason(error: unknown): WebUIFailure['reason'] {
  if (error instanceof OperatorPasswordRequiredError) return 'password';
  return (error as NodeJS.ErrnoException | undefined)?.syscall === 'listen' ? 'port' : 'other';
}

/** Remember and announce why the WebUI did not open. */
function reportFailure(error: unknown, port: number): void {
  failure = { reason: failureReason(error), port };
  ipcBridge.webui.statusChanged.emit({ running: false, failure });
}

/**
 * Open the WebUI and remember the handle so it can later be stopped or queried. Every desktop path
 * comes through here (Settings, the restore at launch and `--webui`), so the operator account always
 * has a password before anything can connect.
 */
async function openDesktopWebUI(opts: { port?: number; allowRemote?: boolean }): Promise<DesktopWebUIHandle> {
  const allowRemote = opts.allowRemote === true;
  const port = parsePortValue(opts.port) ?? WEBUI_DEFAULT_PORT;
  // Close a running instance first: whatever fails below, its old port and network access are gone.
  await closeDesktopWebUI();
  let handle: WebHostHandle;
  try {
    handle = await startListener(port, allowRemote);
  } catch (error) {
    reportFailure(error, port);
    throw error;
  }
  currentHandle = Object.assign(handle, { allowRemote });
  const opened = toDesktopHandle(handle, allowRemote);
  ipcBridge.webui.statusChanged.emit({ running: true, ...opened });
  return opened;
}

async function startListener(port: number, allowRemote: boolean): Promise<WebHostHandle> {
  const sysDir = getSystemDir();

  // Reuse the backend already spawned by backendManager.start() in src/index.ts.
  // Spawning a second backend here would race the first on the same SQLite file.
  const backendPort = (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort;
  if (!backendPort) {
    throw new Error('[WebUI] Cannot start: aioncore is not running (globalThis.__backendPort unset)');
  }
  await ensureOperatorPassword(backendPort);

  return startWebHost({
    app: {
      version: app.getVersion(),
      isPackaged: app.isPackaged,
      resourcesPath: app.getAppPath(),
      userDataPath: app.getPath('userData'),
    },
    // After bundling, this file is out/main/index.js — renderer assets live at ../renderer.
    staticDir: path.join(__dirname, '../renderer'),
    port,
    allowRemote,
    readOfflineMode,
    // Must align with the desktop IPC path's backend dataDir (src/index.ts), otherwise
    // users see divergent SQLite state between desktop app and bundled WebUI.
    dataDir: getDataPath(),
    logDir: sysDir.logDir,
    dirs: {
      cacheDir: sysDir.cacheDir,
      workDir: sysDir.workDir,
      logDir: sysDir.logDir,
    },
    backend: {
      kind: 'useExistingBackend',
      port: backendPort,
    },
  });
}

async function closeDesktopWebUI(): Promise<boolean> {
  const handle = currentHandle;
  if (!handle && !failure) return false;
  currentHandle = null;
  failure = undefined;
  try {
    await handle?.stop();
  } catch (err) {
    console.error('[WebUI] stop error:', err);
  }
  ipcBridge.webui.statusChanged.emit({ running: false });
  return handle !== null;
}

/** Open the WebUI, or reopen it with another port or network access. */
export function startDesktopWebUI(opts: { port?: number; allowRemote?: boolean }): Promise<DesktopWebUIHandle> {
  return inOrder(() => openDesktopWebUI(opts));
}

/** Stop the currently running WebUI instance, if any, without asking the host. Returns whether one was running. */
export function stopDesktopWebUI(): Promise<boolean> {
  return inOrder(closeDesktopWebUI);
}

const HEADLESS_FAILURE: Record<WebUIFailure['reason'], (error: unknown, port: number) => string> = {
  password: () => 'Aelix Studio could not confirm the operator password. Start it again.',
  port: (_error, port) =>
    `port ${port} is not available. Stop the program that uses it, or choose another port with --port=<number>.`,
  other: (error) => (error instanceof Error ? error.message : String(error)),
};

/**
 * Open the WebUI for `--webui`, without a window. This writes to the terminal itself, as the console
 * output of an installed app goes to its log files only. Users share those, so a generated password must
 * not be in them.
 */
export async function startHeadlessWebUI(opts: { port: number; allowRemote: boolean }): Promise<DesktopWebUIHandle> {
  const handle = await startDesktopWebUI(opts).catch(async (error: unknown) => {
    const reason = HEADLESS_FAILURE[failureReason(error)](error, opts.port);
    // The app exits next: wait until the terminal has the line.
    await new Promise<void>((resolve) => process.stderr.write(`The WebUI did not open: ${reason}\n`, () => resolve()));
    throw error;
  });
  if (handle.initialPassword) {
    const username = await fetchAdminUsername();
    process.stdout.write(`Generated initial admin password: ${handle.initialPassword}\n`);
    process.stdout.write(`Log in with username "${username}". To replace it, stop the WebUI and run --resetpass.\n`);
  }
  return handle;
}

export async function fetchAdminUsername(): Promise<string> {
  const port = (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort;
  if (!port) return 'admin';
  try {
    const user = await askBackend<{ data?: { username?: string } | null }>(port, '/api/auth/internal/users/system');
    return user.data?.username ?? 'admin';
  } catch {
    return 'admin';
  }
}

/**
 * Snapshot of the WebUI once pending starts, stops and the restore at launch are done. Returns a
 * stopped-state descriptor when nothing is running, so callers don't need to branch on null.
 */
export async function getDesktopWebUIStatus(): Promise<{
  running: boolean;
  failure?: WebUIFailure;
  port: number;
  allowRemote: boolean;
  localUrl: string;
  networkUrl?: string;
  lanIP?: string;
  initialPassword?: string;
}> {
  await lastChange;
  if (!currentHandle) {
    const lanIP = getLanIP();
    return {
      running: false,
      failure,
      port: WEBUI_DEFAULT_PORT,
      allowRemote: false,
      localUrl: getStudioWebUILocalUrl(WEBUI_DEFAULT_PORT),
      lanIP: lanIP ?? undefined,
      initialPassword,
    };
  }
  return { running: true, ...toDesktopHandle(currentHandle, currentHandle.allowRemote) };
}

async function restoreDesktopWebUI(): Promise<void> {
  let saved: Awaited<ReturnType<typeof readWebUIDesktopPreferences>>;
  try {
    saved = await readWebUIDesktopPreferences();
  } catch (error) {
    console.error('[WebUI] Failed to read preferences from backend:', error);
    reportFailure(error, WEBUI_DEFAULT_PORT);
    return;
  }
  if (!saved.enabled) return;
  try {
    const handle = await openDesktopWebUI(saved);
    console.log(
      `[WebUI] Auto-restored from desktop preferences (port=${handle.port}, allowRemote=${handle.allowRemote})`
    );
  } catch (error) {
    console.error('[WebUI] Failed to auto-restore from desktop preferences:', error);
  }
}

/**
 * Reopen the WebUI at launch as Settings last left it. If that fails, it stays closed for this launch and
 * Settings says why. The saved choice belongs to the operator: only Settings changes it.
 */
export const restoreDesktopWebUIFromPreferences = (): Promise<void> => inOrder(restoreDesktopWebUI);
