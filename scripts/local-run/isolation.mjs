import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const names = ['Aelix Studio', 'Aelix Studio-Dev', 'Aelix Studio-Dev-2'];
const aliases = ['', '-dev', '-dev-2'].flatMap((suffix) => ['.aelix-studio' + suffix, '.aelix-studio-config' + suffix]);
const logTrees = names.map((name) => path.join('Library', 'Logs', name));

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

function accountHome() {
  // os.homedir() honors HOME/USERPROFILE, including in a nested driver.
  return fs.realpathSync(os.userInfo().homedir);
}

export function makeScratchRoot() {
  return fs.mkdtempSync(path.join(process.platform === 'darwin' ? '/private/tmp' : os.tmpdir(), 'studio-local-'));
}

/** Build child state paths under a launcher-owned directory. Paths are relative to that directory. */
export function isolatedEnvironment(
  root,
  base = process.env,
  { profile = 'studio', data = 'data', logs = 'logs' } = {}
) {
  const scratch = fs.realpathSync(root);
  const realHome = accountHome();
  if (
    !fs.statSync(scratch).isDirectory() ||
    isWithin(scratch, realHome) ||
    (process.platform === 'darwin' && isWithin(realHome, scratch)) ||
    [...aliases, ...logTrees, 'Library/Application Support'].some((entry) =>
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
  for (const alias of aliases) {
    const link = fs.lstatSync(path.join(home, alias), { throwIfNoEntry: false });
    if (link?.isSymbolicLink() && !isWithin(scratch, path.resolve(home, fs.readlinkSync(path.join(home, alias))))) {
      throw new Error(`Studio scratch alias escapes its profile: ${alias}`);
    }
  }
  for (const tree of logTrees) directory(path.join('home', tree));
  const appData =
    process.platform === 'darwin' ? 'Library/Application Support' : process.platform === 'win32' ? 'appdata' : 'config';
  for (const name of names) {
    for (const child of ['aionui', 'config']) directory(path.join('home', appData, name, child));
  }
  for (const child of ['aionui', 'config']) directory(path.join(profile, child));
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
    AIONUI_E2E_USER_DATA_DIR: directory(profile),
    AIONUI_DATA_DIR: directory(data),
    AIONUI_LOG_DIR: directory(logs),
    PYTHONPYCACHEPREFIX: directory('pycache'),
  };
  if (process.platform === 'win32') {
    env.HOMEDRIVE = path.parse(home).root.slice(0, -1);
    env.HOMEPATH = home.slice(env.HOMEDRIVE.length);
  }
  return {
    ...Object.fromEntries(Object.entries(base).filter(([key]) => !(key.toUpperCase() in env))),
    ...env,
  };
}

export function snapshotStudioHome(home = accountHome()) {
  const snapshot = new Map();
  function visit(relative, recurse) {
    const filename = path.join(home, relative);
    const info = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
    if (!info) return;
    const target = info.isSymbolicLink() ? fs.readlinkSync(filename) : '';
    snapshot.set(relative, [info.mode, info.ino, info.size, info.mtimeNs, target].join('|'));
    if (recurse && info.isDirectory()) {
      for (const name of fs.readdirSync(filename).sort()) visit(path.join(relative, name), true);
    }
  }
  for (const alias of aliases) visit(alias, false);
  for (const tree of logTrees) visit(tree, true);
  return snapshot;
}

export function assertStudioHomeUnchanged(before, after) {
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
    (name) => before.get(name) !== after.get(name)
  );
  if (changed.length) {
    throw new Error(
      `Studio local run changed real-home state. Stop launching Studio. Changed paths: ${changed.join(', ')}`
    );
  }
}

let realHomeFailure;

/** Capture before launch and compare after child shutdown, including failure paths. */
export function guardStudioHome({ home, ci = process.env.CI } = {}) {
  if (ci === '1' || ci === 'true') return () => {};
  if (!home && realHomeFailure) throw realHomeFailure;
  const watched = home ?? accountHome();
  const before = snapshotStudioHome(watched);
  return () => {
    try {
      assertStudioHomeUnchanged(before, snapshotStudioHome(watched));
    } catch (error) {
      if (!home) realHomeFailure = error;
      throw error;
    }
  };
}

/**
 * Isolate a Playwright Electron child. Its owner must close it even when the
 * test fails. The exit listener also checks children that crash before close().
 * @param {Pick<import('playwright').Electron, 'launch'>} electron
 * @param {Parameters<import('playwright').Electron['launch']>[0]} options
 */
export async function launchIsolatedElectron(electron, options, root = undefined, paths = undefined) {
  const scratch = root ?? makeScratchRoot();
  const check = guardStudioHome();
  let app;
  try {
    app = await electron.launch({ ...options, env: isolatedEnvironment(scratch, options?.env, paths) });
  } catch (error) {
    try {
      check();
    } finally {
      if (!root) fs.rmSync(scratch, { recursive: true, force: true });
    }
    throw error;
  }
  let guardError;
  const child = app.process();
  const verify = () => {
    try {
      check();
    } catch (error) {
      guardError = error;
      console.error(error.message);
      process.exitCode = 1;
    }
  };
  child.once('exit', verify);
  const close = app.close.bind(app);
  app.close = async () => {
    try {
      await close();
    } finally {
      verify();
      if (!root) fs.rmSync(scratch, { recursive: true, force: true });
      if (guardError) throw guardError;
    }
  };
  return app;
}

/** Keep the foreground launcher alive through child shutdown and the final guard. */
export async function runIsolated(command, args, options = {}, { root, paths } = {}) {
  const scratch = root ?? makeScratchRoot();
  const check = guardStudioHome();
  try {
    const env = isolatedEnvironment(scratch, options.env, paths);
    const detached = process.platform !== 'win32';
    const child = spawn(command, args, { stdio: 'inherit', ...options, detached, env });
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
    const interrupt = () => forward('SIGINT');
    const terminate = () => forward('SIGTERM');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    try {
      return await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)));
      });
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
    }
  } finally {
    try {
      check();
    } finally {
      if (!root) fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
}

/** Validate standalone WebUI storage overrides, including ancestors of paths that do not exist yet. */
export function scratchOverride(value) {
  const tempRoots = [fs.realpathSync(os.tmpdir())];
  if (process.platform === 'darwin') tempRoots.push('/private/tmp');
  const requested = path.resolve(value);
  let existing = requested;
  while (!fs.lstatSync(existing, { throwIfNoEntry: false })) existing = path.dirname(existing);
  const resolved = path.resolve(fs.realpathSync(existing), path.relative(existing, requested));
  const realHome = accountHome();
  if (
    !tempRoots.some((temp) => resolved !== temp && isWithin(temp, resolved)) ||
    isWithin(resolved, realHome) ||
    (process.platform === 'darwin' && isWithin(realHome, resolved))
  ) {
    throw new Error(
      'Studio local WebUI data and logs must be in a private directory under the system temporary directory'
    );
  }
  return resolved;
}

export function standaloneEnvironment({ data, log } = {}) {
  const root = makeScratchRoot();
  const check = guardStudioHome();
  try {
    const env = isolatedEnvironment(root);
    if (data !== undefined) env.AIONUI_DATA_DIR = scratchOverride(data);
    if (log !== undefined) env.AIONUI_LOG_DIR = scratchOverride(log);
    return {
      env,
      finish: () => {
        try {
          check();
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
