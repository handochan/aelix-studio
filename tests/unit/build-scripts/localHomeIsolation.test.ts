import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bytecodeFor } from '../../../scripts/local-run/bytecode.mjs';
import { ACCOUNT_BANNER, NOT_INTERACTIVE, runAccountDev } from '../../../scripts/local-run/devAccount.mjs';
import {
  assertElectronIsolation,
  assertSandboxHome,
  guardStudioHome,
  isolatedEnvironment,
  makeScratchRoot,
  standaloneDirectory,
} from '../../../scripts/local-run/isolation.mjs';

const roots: string[] = [];
const scratch = () => {
  const root = fs.realpathSync(makeScratchRoot());
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);

/** A fake account home whose release log tree holds yesterday's pair of dated files. */
function ownerHome() {
  const home = scratch();
  const logs = path.join(home, 'Library', 'Logs', 'Aelix Studio');
  const yesterday = path.join(logs, '2026', '12', '13');
  fs.mkdirSync(yesterday, { recursive: true });
  fs.writeFileSync(path.join(yesterday, '2026-12-13.log'), 'owner session\n');
  fs.writeFileSync(path.join(yesterday, '2026-12-13.aioncore.log'), 'owner host\n');
  return { home, logs, log: path.join(yesterday, '2026-12-13.log') };
}

/** Guard a fake home as a local run between two times; a hosted-runner skip never applies. */
function guard(home: string, start = at(14, 9), end = at(14, 10)) {
  const times = [start, end];
  const log = vi.fn();
  const check = guardStudioHome({ home, env: {}, now: () => times.shift() ?? end, log });
  return { check, log };
}

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

describe('real-home guard', () => {
  it('fails when an alias is retargeted further down its link chain', () => {
    const { home } = ownerHome();
    fs.symlinkSync(scratch(), path.join(home, 'hop'), 'junction');
    fs.symlinkSync(path.join(home, 'hop'), path.join(home, '.aelix-studio'), 'junction');
    const { check } = guard(home);
    fs.unlinkSync(path.join(home, 'hop'));
    fs.symlinkSync(scratch(), path.join(home, 'hop'), 'junction');
    expect(() => check()).toThrow(/changed real-home state.*\.aelix-studio changed/);
  });

  it('fails when an alias appears during the run', () => {
    const { home } = ownerHome();
    const { check } = guard(home);
    fs.symlinkSync(scratch(), path.join(home, '.aelix-studio-config-dev'), 'junction');
    expect(() => check()).toThrow(/\.aelix-studio-config-dev changed/);
  });

  it("reports growth of the account's own log without failing", () => {
    const { home, log: file } = ownerHome();
    const { check, log } = guard(home);
    fs.appendFileSync(file, 'owner activity\n');
    expect(() => check([scratch()])).not.toThrow();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/2026-12-13\.log gained 15 bytes.*reported, not failed/));
  });

  it("fails when the appended bytes name the run's scratch root", () => {
    const { home, log: file } = ownerHome();
    const root = scratch();
    const { check } = guard(home);
    fs.appendFileSync(file, `[aioncore] starting: host --data-dir ${root}/studio/aionui\n`);
    expect(() => check([root])).toThrow(/2026-12-13\.log contains this run's scratch path/);
  });

  it("accepts the account app's dated files for the day of the run", () => {
    const { home, logs } = ownerHome();
    const { check, log } = guard(home);
    write(path.join(logs, '2026', '12', '14', '2026-12-14.log'), 'owner rollover\n');
    write(path.join(logs, '2026', '12', '14', '2026-12-14.aioncore.old.log'), 'owner host rollover\n');
    expect(() => check([scratch()])).not.toThrow();
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('accepts a rollover after local midnight within the run', () => {
    const { home, logs } = ownerHome();
    const { check } = guard(home, at(14, 23, 58), at(15, 0, 2));
    write(path.join(logs, '2026', '12', '15', '2026-12-15.log'), 'owner after midnight\n');
    expect(() => check([scratch()])).not.toThrow();
  });

  it('fails for a dated file outside the run', () => {
    const { home, logs } = ownerHome();
    const { check } = guard(home, at(14, 9), at(14, 10));
    write(path.join(logs, '2026', '12', '15', '2026-12-15.log'), 'tomorrow\n');
    expect(() => check()).toThrow(/2026\/12\/15 is a new directory/);
  });

  it('fails when the run writes its scratch root into a new dated file', () => {
    const { home, logs } = ownerHome();
    const root = scratch();
    const { check } = guard(home);
    write(path.join(logs, '2026', '12', '14', '2026-12-14.aioncore.log'), `data_dir=${root}/studio\n`);
    expect(() => check([root])).toThrow(/2026-12-14\.aioncore\.log contains this run's scratch path/);
  });

  it('fails for a new entry that is not a dated log', () => {
    const { home, logs } = ownerHome();
    const { check } = guard(home);
    write(path.join(logs, '2026', '12', '13', 'notes.txt'), 'unexpected');
    expect(() => check()).toThrow(/13\/notes\.txt is a new file/);
  });

  it('fails when a log entry is removed', () => {
    const { home, log: file } = ownerHome();
    const { check } = guard(home);
    fs.unlinkSync(file);
    expect(() => check()).toThrow(/2026-12-13\.log was removed/);
  });

  it('fails when a log entry changes type', () => {
    const { home, log: file } = ownerHome();
    const { check } = guard(home);
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    expect(() => check()).toThrow(/2026-12-13\.log changed type/);
  });

  it('fails when a symlink appears in a log tree', () => {
    const { home, logs } = ownerHome();
    const { check } = guard(home);
    fs.symlinkSync(scratch(), path.join(logs, '2026', '12', '13', '2026-12-13.old.log'), 'junction');
    expect(() => check()).toThrow(/2026-12-13\.old\.log is a new symlink/);
  });

  it('searches the whole of a rewritten log for the scratch root', () => {
    const { home, log: file } = ownerHome();
    const root = scratch();
    fs.writeFileSync(file, 'owner session\n'.repeat(20));
    const { check } = guard(home);
    // A shorter file was rotated or truncated, so its old size says nothing about new bytes.
    fs.writeFileSync(file, root);
    expect(() => check([root])).toThrow(/contains this run's scratch path/);
  });

  it('watches the Linux profile root', () => {
    const { home } = ownerHome();
    const { check } = guard(home);
    fs.mkdirSync(path.join(home, '.config', 'Aelix Studio-Dev'), { recursive: true });
    expect(() => check()).toThrow(/\.config\/Aelix Studio-Dev changed/);
  });

  it('skips only disposable GitHub-hosted runners, not a local CI=1', () => {
    const { home } = ownerHome();
    const local = guardStudioHome({ home, env: { CI: '1' } });
    const selfHosted = guardStudioHome({ home, env: { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted' } });
    const hosted = guardStudioHome({ home, env: { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' } });
    fs.symlinkSync(scratch(), path.join(home, '.aelix-studio'), 'junction');
    expect([local, selfHosted, hosted].map((check) => throwsGuard(() => check()))).toEqual([true, true, false]);
  });
});

function throwsGuard(run: () => void) {
  try {
    run();
    return false;
  } catch (error) {
    return /changed real-home state/.test(String(error));
  }
}

describe('isolated environment', () => {
  it('replaces inherited home and profile paths and creates writable scratch paths', () => {
    const root = scratch();
    const env = isolatedEnvironment(root, { home: '/operator', AIONUI_E2E_USER_DATA_DIR: '/operator', DISPLAY: ':5' });
    expect([env.HOME, env.USERPROFILE, env.CFFIXED_USER_HOME]).toEqual(Array(3).fill(path.join(root, 'home')));
    const dirs = [env.AIONUI_E2E_USER_DATA_DIR, env.AIONUI_DATA_DIR, env.AIONUI_LOG_DIR, env.PYTHONPYCACHEPREFIX];
    expect(dirs.every((dir) => dir.startsWith(root + path.sep) && fs.statSync(dir).isDirectory())).toBe(true);
    expect(env).toMatchObject({ DISPLAY: ':5' });
    expect(env).not.toHaveProperty('home');
  });

  it('leaves the test overrides out of a production-defaults environment', () => {
    const env = isolatedEnvironment(
      scratch(),
      { AIONUI_E2E_USER_DATA_DIR: '/operator', AIONUI_DATA_DIR: '/operator', AIONUI_LOG_DIR: '/operator' },
      { overrides: false }
    );
    expect([env.AIONUI_E2E_USER_DATA_DIR, env.AIONUI_DATA_DIR, env.AIONUI_LOG_DIR]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('rejects the real account home and paths outside the scratch root', () => {
    expect(() => isolatedEnvironment(os.userInfo().homedir)).toThrow(/scratch root/);
    expect(() => isolatedEnvironment(scratch(), {}, { profile: '../escape' })).toThrow(/escapes scratch/);
    expect(() => standaloneDirectory(os.userInfo().homedir)).toThrow(/outside the home root/);
  });

  it('refuses to create directories through a redirected scratch home', () => {
    const root = scratch();
    const destination = scratch();
    fs.symlinkSync(destination, path.join(root, 'home'), 'junction');
    expect(() => isolatedEnvironment(root)).toThrow();
    expect(fs.readdirSync(destination)).toEqual([]);
  });

  it('follows the whole link chain of a scratch alias', () => {
    const root = scratch();
    fs.mkdirSync(path.join(root, 'home'));
    fs.symlinkSync(scratch(), path.join(root, 'hop'), 'junction');
    fs.symlinkSync(path.join(root, 'hop'), path.join(root, 'home', '.aelix-studio'), 'junction');
    expect(() => isolatedEnvironment(root)).toThrow(/alias escapes its profile: \.aelix-studio/);
  });
});

describe('launch preconditions', () => {
  const e2e = { AIONUI_E2E_TEST: '1', AIONUI_E2E_USER_DATA_DIR: '/scratch/studio' };

  it('refuses a local Windows launch that Electron would resolve to the real profile', () => {
    expect(() => assertElectronIsolation({}, { platform: 'win32', runner: {} })).toThrow(/SHGetFolderPath/);
  });

  it('allows Windows E2E-mode launches, hosted Windows runners and other platforms', () => {
    const hosted = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' };
    expect(() => assertElectronIsolation(e2e, { platform: 'win32', runner: {} })).not.toThrow();
    expect(() => assertElectronIsolation({}, { platform: 'win32', runner: hosted })).not.toThrow();
    expect(() => assertElectronIsolation({}, { platform: 'darwin', runner: {} })).not.toThrow();
  });

  it('accepts a sandbox whose three home variables name its own home directory', () => {
    const sandbox = scratch();
    const home = path.join(sandbox, 'home');
    fs.mkdirSync(home);
    expect(() => assertSandboxHome(sandbox, { HOME: home, USERPROFILE: home, CFFIXED_USER_HOME: home })).not.toThrow();
  });

  it('refuses a sandbox launch with a home elsewhere or a missing home variable', () => {
    const sandbox = scratch();
    const home = path.join(sandbox, 'home');
    fs.mkdirSync(home);
    const nested = path.join(home, 'nested');
    fs.mkdirSync(nested);
    expect(() => assertSandboxHome(sandbox, { HOME: home, USERPROFILE: home })).toThrow(/inside the sandbox/);
    expect(() => assertSandboxHome(sandbox, { HOME: nested, USERPROFILE: nested, CFFIXED_USER_HOME: nested })).toThrow(
      /inside the sandbox/
    );
    expect(() =>
      assertSandboxHome(sandbox, { HOME: os.userInfo().homedir, USERPROFILE: home, CFFIXED_USER_HOME: home })
    ).toThrow(/inside the sandbox/);
  });
});

describe('bundle bytecode check', () => {
  it('finds a cache file whose source resolves into the bundle through a link, and only that one', () => {
    const root = scratch();
    const bundle = path.join(root, 'payload');
    fs.mkdirSync(path.join(bundle, 'native-site'), { recursive: true });
    fs.writeFileSync(path.join(bundle, 'native-site', 'probe.py'), 'value = 1\n');
    const alias = path.join(root, 'bundled');
    fs.symlinkSync(bundle, alias, 'junction');
    const prefix = path.join(root, 'pycache');
    // CPython mirrors the importing directory without its root or drive.
    const mirror = (directory: string) => path.join(prefix, path.relative(path.parse(directory).root, directory));
    for (const [directory, name] of [
      [path.join(alias, 'native-site'), 'probe.cpython-312.pyc'],
      [path.join(root, 'driver'), 'driver.cpython-312.pyc'],
    ]) {
      fs.mkdirSync(mirror(directory), { recursive: true });
      fs.writeFileSync(path.join(mirror(directory), name), '');
    }
    expect(bytecodeFor(prefix, [bundle]).map((file) => path.basename(file))).toEqual(['probe.cpython-312.pyc']);
  });

  it('finds nothing when no descendant wrote a prefix', () => {
    expect(bytecodeFor(path.join(scratch(), 'absent'), [scratch()])).toEqual([]);
  });
});

type Isolation = typeof import('../../../scripts/local-run/isolation.mjs');

describe('isolated launchers', () => {
  const e2e = { AIONUI_E2E_TEST: '1' };
  let account: string;
  let isolation: Isolation;
  let exitCode: typeof process.exitCode;

  beforeEach(async () => {
    account = scratch();
    const user = os.userInfo();
    vi.spyOn(os, 'userInfo').mockReturnValue({ ...user, homedir: account });
    // These tests own the account home, so the guard stays live on GitHub-hosted runners too.
    vi.stubEnv('GITHUB_ACTIONS', '');
    vi.stubEnv('RUNNER_ENVIRONMENT', '');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    exitCode = process.exitCode;
    // Each test starts without a sticky real-home failure.
    vi.resetModules();
    isolation = await import('../../../scripts/local-run/isolation.mjs');
  });

  afterEach(() => {
    process.exitCode = exitCode;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const retarget = () => fs.symlinkSync(scratch(), path.join(account, '.aelix-studio'), 'junction');

  function fakeElectron(onLaunch: () => void = () => {}) {
    const child = new EventEmitter();
    const close = vi.fn(async () => {
      child.emit('exit', 0, null);
    });
    const launch = vi.fn(async (_options: { env: NodeJS.ProcessEnv }) => {
      onLaunch();
      return { process: () => child, close };
    });
    return { electron: { launch }, child, close, launch };
  }
  const launchedRoot = (launch: ReturnType<typeof fakeElectron>['launch']) =>
    path.dirname(String(launch.mock.calls[0]?.[0].env.HOME));

  describe('launchIsolatedElectron', () => {
    it("reruns the guard at close and rethrows a home change after Playwright's close", async () => {
      const { electron, close, launch } = fakeElectron();
      const app = await isolation.launchIsolatedElectron(electron, { env: e2e });
      retarget();
      await expect(app.close()).rejects.toThrow(/changed real-home state/);
      expect(close).toHaveBeenCalledOnce();
      expect(fs.existsSync(launchedRoot(launch))).toBe(false);
    });

    it('keeps a scratch root that its caller owns', async () => {
      const root = scratch();
      const app = await isolation.launchIsolatedElectron(fakeElectron().electron, { env: e2e }, root);
      await app.close();
      expect(fs.existsSync(path.join(root, 'home'))).toBe(true);
    });

    it('records a home change in the exit code when the app exits before close', async () => {
      const { electron, child } = fakeElectron();
      const app = await isolation.launchIsolatedElectron(electron, { env: e2e });
      retarget();
      child.emit('exit', 1, null);
      expect(process.exitCode).toBe(1);
      // Only close removes the launcher's scratch root, and it still reports the change.
      await expect(app.close()).rejects.toThrow(/changed real-home state/);
    });

    it('rejects with the launch error and removes the scratch root', async () => {
      const failure = new Error('launch failed');
      const { electron, launch } = fakeElectron(() => {
        throw failure;
      });
      await expect(isolation.launchIsolatedElectron(electron, { env: e2e })).rejects.toBe(failure);
      expect(fs.existsSync(launchedRoot(launch))).toBe(false);
    });

    it('reports a home change made by a launch that then failed', async () => {
      const { electron } = fakeElectron(() => {
        retarget();
        throw new Error('launch failed');
      });
      await expect(isolation.launchIsolatedElectron(electron, { env: e2e })).rejects.toThrow(/changed real-home state/);
    });

    it('refuses the next launch after a home change without creating a scratch root', async () => {
      const app = await isolation.launchIsolatedElectron(fakeElectron().electron, { env: e2e });
      retarget();
      await app.close().catch(() => {});
      const mkdtemp = vi.spyOn(fs, 'mkdtempSync');
      const next = fakeElectron();
      await expect(isolation.launchIsolatedElectron(next.electron, { env: e2e })).rejects.toThrow(
        /changed real-home state/
      );
      expect([mkdtemp.mock.calls.length, next.launch.mock.calls.length]).toEqual([0, 0]);
    });
  });

  describe('runIsolated', () => {
    const node = (code: string, env: Record<string, string> = {}) =>
      isolation.runIsolated(process.execPath, ['-e', code], {
        stdio: 'ignore',
        env: { ...process.env, ...e2e, ...env },
      });

    it('returns the child exit code and removes its scratch root', async () => {
      const mkdtemp = vi.spyOn(fs, 'mkdtempSync');
      await expect(node('process.exit(3)')).resolves.toBe(3);
      expect(fs.existsSync(String(mkdtemp.mock.results[0]?.value))).toBe(false);
    });

    it.skipIf(process.platform === 'win32')('maps a signal to the shell status', async () => {
      await expect(node("process.kill(process.pid, 'SIGTERM')")).resolves.toBe(143);
    });

    it.skipIf(process.platform === 'win32')('forwards SIGHUP to the child process group', async () => {
      const ready = path.join(scratch(), 'ready');
      const result = node(
        "process.on('SIGHUP', () => process.exit(42)); require('fs').writeFileSync(process.env.READY, ''); setInterval(() => {}, 1000);",
        { READY: ready }
      );
      await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true), { timeout: 10_000 });
      process.emit('SIGHUP');
      await expect(result).resolves.toBe(42);
    });

    it('checks the home and removes its scratch root when the child cannot start', async () => {
      const mkdtemp = vi.spyOn(fs, 'mkdtempSync');
      const missing = isolation.runIsolated(path.join(account, 'missing'), [], { stdio: 'ignore', env: e2e });
      await expect(missing).rejects.toMatchObject({ code: 'ENOENT' });
      expect(fs.existsSync(String(mkdtemp.mock.results[0]?.value))).toBe(false);
    });

    it('fails after a child that changed the real home exits', async () => {
      const code =
        "require('fs').symlinkSync(process.env.TARGET, require('path').join(process.env.ACCOUNT, '.aelix-studio'), 'junction')";
      await expect(node(code, { ACCOUNT: account, TARGET: scratch() })).rejects.toThrow(/changed real-home state/);
    });
  });
});

describe('owner workflow', () => {
  let account: string;

  beforeEach(() => {
    account = scratch();
    const user = os.userInfo();
    vi.spyOn(os, 'userInfo').mockReturnValue({ ...user, homedir: account });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts a persistent WebUI directory that is not a Studio desktop path', () => {
    const profile = path.join(account, 'webui-profile', 'data');
    expect(standaloneDirectory(profile)).toBe(profile);
  });

  it('refuses the home root, its ancestors and the Studio desktop paths', () => {
    const refused = [
      account,
      path.dirname(account),
      path.join(account, '.aelix-studio-dev'),
      path.join(account, 'Library', 'Application Support', 'Aelix Studio', 'aionui'),
      path.join(account, 'Library', 'Logs', 'Aelix Studio-Dev'),
      path.join(account, '.config', 'Aelix Studio', 'aionui'),
    ].filter((directory) => {
      try {
        standaloneDirectory(directory);
        return false;
      } catch {
        return true;
      }
    });
    expect(refused).toHaveLength(6);
  });

  it('refuses a directory that reaches a Studio profile through a link', () => {
    const real = path.join(account, 'Library', 'Application Support', 'Aelix Studio-Dev');
    fs.mkdirSync(real, { recursive: true });
    fs.symlinkSync(real, path.join(account, 'shortcut'), 'junction');
    expect(() => standaloneDirectory(path.join(account, 'shortcut', 'aionui'))).toThrow(/Studio desktop paths/);
  });

  it('refuses the account-profile launcher without an interactive terminal', () => {
    const spawnProcess = vi.fn();
    const log = { error: vi.fn(), warn: vi.fn() };
    expect(runAccountDev({ stdin: { isTTY: false }, spawnProcess, log })).toBeNull();
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(NOT_INTERACTIVE);
  });

  it('starts the unisolated development app with a banner at an interactive terminal', () => {
    const child = new EventEmitter();
    const spawnProcess = vi.fn(() => child);
    const log = { error: vi.fn(), warn: vi.fn() };
    expect(runAccountDev({ stdin: { isTTY: true }, spawnProcess, log, args: ['--inspect'] })).toBe(child);
    expect(log.warn).toHaveBeenCalledWith(ACCOUNT_BANNER);
    // The inherited environment is the account's own: no scratch home is substituted.
    expect(spawnProcess).toHaveBeenCalledWith(
      process.execPath,
      [
        expect.stringMatching(/electron-vite\.js$/),
        'dev',
        '--config',
        'packages/desktop/electron.vite.config.ts',
        '--inspect',
      ],
      { stdio: 'inherit' }
    );
  });
});
