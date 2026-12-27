import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  accountHome,
  ALIASES,
  guardStudioHome,
  hasDatedLog,
  hostedRunner,
  isStudioHomeChange,
  isWithin,
  linkDestination,
  NAMES,
  STUDIO_PATHS,
} from './studioHome.mjs';

export {
  assertStudioHomeUnchanged,
  guardStudioHome,
  hostedRunner,
  isStudioHomeChange,
  snapshotStudioHome,
  StudioHomeChangedError,
} from './studioHome.mjs';

/** Test-only profile, data and log overrides that a production-defaults audit must not receive. */
const TEST_OVERRIDES = ['AIONUI_E2E_USER_DATA_DIR', 'AIONUI_DATA_DIR', 'AIONUI_LOG_DIR'];
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** Every scratch root starts with this path, so a run-level guard can attribute any of them. */
export function scratchRootPrefix() {
  return path.join(process.platform === 'darwin' ? '/private/tmp' : os.tmpdir(), 'studio-local-');
}

export function makeScratchRoot() {
  return fs.mkdtempSync(scratchRootPrefix());
}

/** For cleanup that tolerates a failed close: ignore that failure, but never a real-home change. */
export function rethrowHomeChange(error) {
  if (isStudioHomeChange(error)) throw error;
}

/** The scratch PYTHONPYCACHEPREFIX of a root, for bundle bytecode checks after a run. */
export function bytecodePrefix(root) {
  return path.join(fs.realpathSync(root), 'pycache');
}

/**
 * Build child state paths under a launcher-owned directory. Paths are relative to that directory.
 * `overrides: false` leaves out the test-only profile, data and log variables.
 */
export function isolatedEnvironment(
  root,
  base = process.env,
  { profile = 'studio', data = 'data', logs = 'logs', overrides = true } = {}
) {
  const scratch = fs.realpathSync(root);
  const realHome = accountHome();
  if (
    !fs.statSync(scratch).isDirectory() ||
    isWithin(scratch, realHome) ||
    (process.platform === 'darwin' && isWithin(realHome, scratch)) ||
    [...STUDIO_PATHS, path.join('Library', 'Application Support')].some((entry) =>
      isWithin(path.join(realHome, entry), scratch)
    )
  ) {
    throw new Error('Studio local run requires a writable scratch root away from the real Studio profile');
  }
  function directory(relative) {
    const candidate = path.resolve(scratch, relative);
    if (candidate === scratch || !isWithin(scratch, candidate)) {
      throw new Error(`Studio local run path escapes scratch: ${relative}`);
    }
    // Check before mkdir, so a symlink or Windows junction cannot redirect creation.
    let current = scratch;
    for (const part of path.relative(scratch, candidate).split(path.sep)) {
      current = path.join(current, part);
      try {
        fs.mkdirSync(current, { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      const info = fs.lstatSync(current);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new Error(`Studio local run path is not a plain directory: ${current}`);
      }
    }
    fs.accessSync(candidate, fs.constants.W_OK);
    return candidate;
  }

  const home = directory('home');
  for (const alias of ALIASES) {
    const link = path.join(home, alias);
    if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && !isWithin(scratch, linkDestination(link))) {
      throw new Error(`Studio scratch alias escapes its profile: ${alias}`);
    }
  }
  for (const name of NAMES) directory(path.join('home', 'Library', 'Logs', name));
  const appData =
    process.platform === 'darwin' ? 'Library/Application Support' : process.platform === 'win32' ? 'appdata' : 'config';
  for (const name of NAMES) {
    for (const child of ['aionui', 'config']) directory(path.join('home', appData, name, child));
  }
  // Windows environment keys are case-insensitive, with spawn picking the first matching key.
  const env = {
    HOME: home,
    USERPROFILE: home,
    CFFIXED_USER_HOME: home,
    APPDATA: directory('home/appdata'),
    LOCALAPPDATA: directory('home/localappdata'),
    XDG_CONFIG_HOME: directory('home/config'),
    XDG_DATA_HOME: directory('home/data'),
    XDG_CACHE_HOME: directory('home/cache'),
    XDG_STATE_HOME: directory('home/state'),
    PYTHONPYCACHEPREFIX: directory('pycache'),
  };
  if (overrides) {
    for (const child of ['aionui', 'config']) directory(path.join(profile, child));
    Object.assign(env, {
      AIONUI_E2E_USER_DATA_DIR: directory(profile),
      AIONUI_DATA_DIR: directory(data),
      AIONUI_LOG_DIR: directory(logs),
    });
  }
  if (process.platform === 'win32') {
    env.HOMEDRIVE = path.parse(home).root.slice(0, -1);
    env.HOMEPATH = home.slice(env.HOMEDRIVE.length);
  }
  const replaced = new Set([...Object.keys(env), ...TEST_OVERRIDES]);
  return {
    ...Object.fromEntries(Object.entries(base).filter(([key]) => !replaced.has(key.toUpperCase()))),
    ...env,
  };
}

/**
 * Electron on Windows takes `home` and `appData` from SHGetFolderPath, which ignores USERPROFILE and
 * APPDATA. Outside disposable GitHub-hosted runners, only an E2E-mode launch is isolated there: Studio
 * then moves its profile, logs and host data to the scratch AIONUI_E2E_USER_DATA_DIR.
 */
export function assertElectronIsolation(env, { platform = process.platform, runner = process.env } = {}) {
  if (platform !== 'win32' || hostedRunner(runner)) return;
  if (env.AIONUI_E2E_TEST === '1' && env.AIONUI_E2E_USER_DATA_DIR) return;
  throw new Error(
    'Windows Electron resolves its profile through SHGetFolderPath, so a scratch USERPROFILE or APPDATA cannot ' +
      "isolate this launch. Use an E2E-mode launch, a GitHub-hosted runner or, for this account's real profile, " +
      '`bun run dev:account`.'
  );
}

/** Refuse a launch unless HOME, USERPROFILE and CFFIXED_USER_HOME name one directory directly in the sandbox. */
export function assertSandboxHome(sandbox, env = process.env) {
  const resolve = (value) => {
    try {
      return value ? fs.realpathSync(value) : '';
    } catch {
      return '';
    }
  };
  const root = resolve(sandbox);
  const homes = ['HOME', 'USERPROFILE', 'CFFIXED_USER_HOME'].map((key) => resolve(env[key]));
  if (!root || !homes[0] || homes.some((home) => home !== homes[0]) || path.dirname(homes[0]) !== root) {
    throw new Error(
      'Studio launch requires HOME, USERPROFILE and CFFIXED_USER_HOME on one directory inside the sandbox'
    );
  }
}

/**
 * Isolate a Playwright Electron child. Its owner must close it even when the
 * test fails. The exit listener also checks children that crash before close().
 * @param {Pick<import('playwright').Electron, 'launch'>} electron
 * @param {Parameters<import('playwright').Electron['launch']>[0]} options
 */
export async function launchIsolatedElectron(electron, options, root = undefined, paths = undefined) {
  // Guard first: a sticky real-home failure must not leave a scratch root behind.
  const check = guardStudioHome();
  const scratch = root ?? makeScratchRoot();
  const cleanup = () => {
    if (!root) fs.rmSync(scratch, { recursive: true, force: true });
  };
  let app;
  try {
    const env = isolatedEnvironment(scratch, options?.env, paths);
    assertElectronIsolation(env);
    app = await electron.launch({ ...options, env });
  } catch (error) {
    try {
      check([scratch]);
    } finally {
      cleanup();
    }
    throw error;
  }
  let guardError;
  const verify = () => {
    try {
      check([scratch]);
    } catch (error) {
      guardError ??= error;
      console.error(error.message);
      process.exitCode = 1;
    }
  };
  app.process().once('exit', verify);
  const close = app.close.bind(app);
  app.close = async () => {
    try {
      await close();
    } finally {
      verify();
      cleanup();
      if (guardError) throw guardError;
    }
  };
  return app;
}

/** Shell-style status for a child that a signal ended: 128 plus the signal number. */
function signalStatus(signal) {
  const number = os.constants.signals[signal];
  return number ? 128 + number : 1;
}

/** Whether a Studio with one of these profiles kept its log in the scratch home of this environment. */
function leftScratchLog(env, profiles) {
  return profiles.some((name) =>
    [path.join(env.HOME, 'Library', 'Logs', name), path.join(env.XDG_CONFIG_HOME, name, 'logs')].some(hasDatedLog)
  );
}

/**
 * Keep the foreground launcher alive through child shutdown and the final guard. Its Studio has no test
 * overrides, so if isolation stopped working, the real log would not name the scratch root. Only the dated
 * log in the scratch home proves isolation. Without one, growth in the real logs of `profiles`, the ones
 * the child may open, fails the run.
 */
export async function runIsolated(command, args, options = {}, { root, paths, profiles = NAMES } = {}) {
  const check = guardStudioHome();
  const scratch = root ?? makeScratchRoot();
  let started;
  try {
    const env = isolatedEnvironment(scratch, options.env, paths);
    assertElectronIsolation(env);
    const detached = process.platform !== 'win32';
    const child = spawn(command, args, { stdio: 'inherit', ...options, detached, env });
    child.once('spawn', () => (started = env));
    const forward = (signal) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (!detached) {
        child.kill(signal);
        return;
      }
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    };
    const handlers = FORWARDED_SIGNALS.map((signal) => [signal, () => forward(signal)]);
    for (const [signal, handler] of handlers) process.on(signal, handler);
    try {
      return await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve(code ?? signalStatus(signal)));
      });
    } finally {
      for (const [signal, handler] of handlers) process.off(signal, handler);
    }
  } finally {
    try {
      check([scratch], started && !leftScratchLog(started, profiles) ? profiles : []);
    } finally {
      if (!root) fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
}

/** macOS and Windows volumes usually ignore case, which also matters for a directory that does not exist yet. */
const foldCase = (value) => (process.platform === 'linux' ? value : value.toLowerCase());

/**
 * Validate an explicit standalone WebUI data or log directory, also one that does not exist yet.
 * Any directory is accepted except the account home, its ancestors and the Studio desktop paths
 * (aliases, profiles and logs), including through a link.
 */
export function standaloneDirectory(value) {
  const requested = path.resolve(value);
  let existing = requested;
  while (!fs.lstatSync(existing, { throwIfNoEntry: false })) existing = path.dirname(existing);
  // Both sides need the native variant: it returns the on-disk case and expands Windows short names.
  const resolved = path.resolve(fs.realpathSync.native(existing), path.relative(existing, requested));
  const realHome = foldCase(fs.realpathSync.native(accountHome()));
  const studio = STUDIO_PATHS.map((entry) => path.join(realHome, foldCase(entry)));
  if (
    [requested, resolved]
      .map(foldCase)
      .some((candidate) => isWithin(candidate, realHome) || studio.some((entry) => isWithin(entry, candidate)))
  ) {
    throw new Error('Studio WebUI data and logs need a directory outside the home root and the Studio desktop paths');
  }
  return resolved;
}

/**
 * The isolated environment of the source WebUI commands. A blank directory counts as not given.
 * @param {{ data?: string, log?: string }} [directories]
 */
export function standaloneEnvironment(directories = {}) {
  const given = (value) => (value?.trim() ? value : undefined);
  const data = given(directories.data);
  const log = given(directories.log);
  const check = guardStudioHome();
  const root = makeScratchRoot();
  try {
    const env = isolatedEnvironment(root);
    if (data !== undefined) env.AIONUI_DATA_DIR = standaloneDirectory(data);
    // An explicit data directory also scopes the default log directory.
    if (log !== undefined) env.AIONUI_LOG_DIR = standaloneDirectory(log);
    else if (data !== undefined) env.AIONUI_LOG_DIR = path.join(env.AIONUI_DATA_DIR, 'logs');
    return {
      env,
      finish: () => {
        try {
          check([root, data, log]);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
