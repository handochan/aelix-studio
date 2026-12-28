/**
 * Git sources Studio checks out itself for the terminal CLI (Studio #165): a subdirectory, and
 * any repository while private Git is on. The clone, the checks and the copy run the real `git`
 * on local repositories; the bundled runtime (the state lock, the copy), the environment's
 * build and install, and the native CLI are faked. The fake pip keeps an installed
 * distribution of the same version, as the real one does.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createFakeBundle,
  fakeRuntime,
  installWheel,
  scriptedSpawn,
  type FakeRuntimeOptions,
  type ScriptedChild,
} from '../../../../tests/fixtures/extensionRuntime';
import { writeWheel, type WheelSpec } from '../../../../tests/fixtures/extensionWheels';
import { cliVenv, write } from '../../../../tests/fixtures/terminalCli';
import { ExtensionService } from '../../host/service';
import { hashFile } from '../../store/artifacts';
import type { Child, Spawn, SpawnSpec } from '../../process';
import type { ExtensionOperation, ExtensionReply, TerminalCliListing } from '../../types';
import { terminalScanEnded } from '../list';

const run = promisify(execFile);
const OWNER = 'window:1';
const ROOT = 'git+https://git.invalid/owner/demo.git';
/** A helper that does not exist. The empty one first: Apple's Git comes with the login keychain's. */
const HELPER = 'studio-test-helper';
const HELPERS = `[credential]\n\thelper =\n\thelper = ${HELPER}\n`;

describe.skipIf(process.platform === 'win32')('Git sources Studio checks out for the terminal CLI', () => {
  let scratch = '';
  let home = '';
  let root = '';
  let repository = '';
  let environment = '';
  let site = '';
  let commit = '';
  let service: ExtensionService;
  let runtime: FakeRuntimeOptions;
  let calls: SpawnSpec[] = [];
  /** What the build makes of the checked copy, and what it prints and ends with. */
  let built: WheelSpec = { name: 'demo-sub' };
  let build: { exit: number; output: string; hangs?: boolean } = { exit: 0, output: '' };
  /** Called with what the build was given, while it is there. */
  let onBuild: (directory: string) => Promise<void> = () => Promise.resolve();
  let installOutput = { exit: 0, output: '' };
  /** An environment whose pip ignores the request to replace what is installed. */
  let stubborn = false;
  /** Whether the user was told of private Git: as the settings are, unless a test says otherwise. */
  let told = false;
  /** Whether any run got the user's SSH agent or credential helper. */
  let gitAccess = false;
  /** What becomes of a child of the change as it starts (what it leaves running, say). */
  let onChild: (spec: SpawnSpec, child: Child) => Child = (_spec, child) => child;

  const git = async (cwd: string, ...args: string[]): Promise<string> =>
    (
      await run('git', ['-c', 'user.name=Studio Test', '-c', 'user.email=studio@test.invalid', ...args], {
        cwd,
        env: { PATH: '/usr/bin:/bin', HOME: scratch, GIT_CONFIG_NOSYSTEM: '1' },
      })
    ).stdout.trim();
  const commitAll = async (message: string): Promise<string> => {
    await git(repository, 'add', '-A');
    await git(repository, 'commit', '--quiet', '-m', message);
    return git(repository, 'rev-parse', 'HEAD');
  };

  const settingsFile = (): string => path.join(home, '.aelix', 'agent', 'settings.json');
  const isBuild = (spec: SpawnSpec): boolean => spec.args.includes('wheel') || spec.args[0] === 'build';
  const nativeOf = (spec: SpawnSpec): string[] => {
    const at = spec.args.indexOf('-c');
    return at >= 0 && spec.args[at + 1]?.includes('import_module') ? spec.args.slice(at + 7) : [];
  };
  const builds = (): SpawnSpec[] => calls.filter(isBuild);
  const installs = (): SpawnSpec[] => calls.filter((call) => nativeOf(call)[1] === 'install');

  /** pip, or uv, of the environment: installs a wheel in its site as they do. */
  const installed = async (spec: SpawnSpec, wheel: string): Promise<void> => {
    const [name, version] = path.basename(wheel).split('-');
    const info = path.join(site, `${name}-${version}.dist-info`);
    const there = await stat(info).then(
      () => true,
      () => false
    );
    const pip = !spec.env.UV_NO_CONFIG;
    if (there && pip && (stubborn || spec.env.PIP_FORCE_REINSTALL !== '1')) return;
    await rm(info, { recursive: true, force: true });
    await installWheel({ site } as Parameters<typeof installWheel>[0], wheel);
    const archive = pip ? { hash: `sha256=${await hashFile(wheel)}`, hashes: { sha256: await hashFile(wheel) } } : {};
    const record = JSON.stringify({ url: 'file:///tmp/aelix-verify-x/copy.whl', archive_info: archive });
    await writeFile(path.join(info, 'direct_url.json'), record);
    // The installers list that file with its hash, so RECORD tells two installs of one version apart.
    const line = `${name}-${version}.dist-info/direct_url.json,sha256=${await hashFile(wheel)},${record.length}\n`;
    await writeFile(path.join(info, 'RECORD'), (await readFile(path.join(info, 'RECORD'), 'utf8')) + line);
  };

  const cli = scriptedSpawn((spec, child) => {
    const finish = (work: () => Promise<number>): void => {
      void work().then(
        (code) => child.exit(code),
        (error: unknown) => {
          child.complain(String(error));
          child.exit(70);
        }
      );
    };
    if (spec.args.join(' ').includes('getsitepackages'))
      return finish(async () => {
        child.print(JSON.stringify({ prefix: environment, purelib: site, platlib: site, venv: true }) + '\n');
        return 0;
      });
    if (isBuild(spec)) {
      if (build.hangs) return; // Until it is stopped.
      return finish(async () => {
        // Asked for its pip, an interpreter without one says so and builds nothing.
        const uv = spec.args[0] === 'build';
        if (!uv && !(await readdir(site)).includes('pip')) return 95;
        await onBuild(spec.args.at(-1) ?? '');
        child.print(build.output);
        if (build.exit !== 0) return build.exit;
        const out = spec.args[spec.args.findIndex((arg) => arg === '--wheel-dir' || arg === '--out-dir') + 1];
        await writeWheel(out, built);
        await writeFile(path.join(out, '.gitignore'), '*'); // As uv leaves one there.
        return 0;
      });
    }
    const native = nativeOf(spec);
    finish(async () => {
      if (native[1] !== 'install') return 0;
      child.print(installOutput.output);
      if (installOutput.exit === 0) {
        await installed(spec, native[2]);
        // Native records what it installed from, in place of its earlier record of that name.
        await write(settingsFile(), JSON.stringify({ extensionSources: [{ kind: 'path', spec: native[2] }] }));
      }
      return installOutput.exit;
    });
  });

  const start = (options: { bundle?: string; privateGit?: boolean } = {}): ExtensionService => {
    const bundled = fakeRuntime(runtime);
    const spawn: Spawn = (spec) => onChild(spec, begun(spec));
    const begun: Spawn = (spec) => {
      calls.push(spec);
      gitAccess ||= 'SSH_AUTH_SOCK' in spec.env || Object.values(spec.env).join('\n').includes(HELPER);
      if (spec.command === 'git') {
        // The address the user gives is served from the local repository.
        const rewrite = `url.${pathToFileURL(repository).href}.insteadOf=https://git.invalid/owner/demo.git`;
        return bundled({ ...spec, args: ['-c', rewrite, '-c', 'protocol.file.allow=always', ...spec.args] });
      }
      const own = spec.command.startsWith(environment) || path.basename(spec.command) === 'uv';
      return own ? cli(spec) : bundled(spec);
    };
    return new ExtensionService({
      runtime: options.bundle ?? runtime.bundle,
      root,
      spawn,
      env: { PATH: '/usr/bin:/bin', HOME: home, SSH_AUTH_SOCK: '/private/tmp/agent.sock' },
      terminal: {
        env: { UV_TOOL_DIR: path.join(home, 'tools'), PATH: '/usr/bin:/bin' },
        home,
        platform: 'darwin',
        username: 'tester',
      },
    });
  };
  const save = async (settings: Record<string, unknown>): Promise<void> => {
    told = settings.privateGit === true;
    await mkdir(root, { recursive: true });
    await writeFile(
      path.join(root, 'settings.json'),
      JSON.stringify({
        schema: 'aelix.studio.extensions.settings/1',
        onlineInstall: true,
        proxy: null,
        privateGit: false,
        ...settings,
      })
    );
  };

  beforeEach(async () => {
    scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-terminal-git-')));
    home = path.join(scratch, 'home');
    root = path.join(scratch, 'user data', 'aelix-runtime');
    environment = path.join(home, 'tools', 'aelix');
    site = path.join(environment, 'lib', 'python3.12', 'site-packages');
    await cliVenv(environment, scratch);
    await write(path.join(environment, 'bin', 'python'), '');
    await mkdir(path.join(site, 'pip'));
    repository = path.join(scratch, 'repo');
    await write(
      path.join(repository, 'packages', 'demo', 'pyproject.toml'),
      '[project]\nname = "demo-sub"\nversion = "0.1.0"\n'
    );
    await write(path.join(repository, 'pyproject.toml'), '[project]\nname = "demo-sub"\nversion = "0.1.0"\n');
    await write(path.join(repository, 'README.md'), 'the root\n');
    await git(scratch, 'init', '--quiet', '--initial-branch=main', repository);
    commit = await commitAll('first');
    await write(path.join(home, '.gitconfig'), HELPERS);
    runtime = { bundle: await createFakeBundle(path.join(scratch, 'bundle')) };
    calls = [];
    built = { name: 'demo-sub' };
    build = { exit: 0, output: '' };
    onBuild = () => Promise.resolve();
    installOutput = { exit: 0, output: '' };
    stubborn = false;
    told = false;
    gitAccess = false;
    onChild = (_spec, child) => child;
    service = start();
  });
  afterEach(async () => {
    await service.dispose();
    await terminalScanEnded();
    await rm(scratch, { recursive: true, force: true });
  });

  const data = (reply: ExtensionReply): ExtensionOperation => {
    if (reply.ok === false) throw new Error(`request failed: ${reply.code}`);
    return reply.data as ExtensionOperation;
  };
  const begin = async (source: Record<string, unknown>): Promise<ExtensionReply> => {
    const listing = await service.request(OWNER, { action: 'list_terminal' });
    if (listing.ok === false) throw new Error(listing.code);
    const listed = (listing.data as TerminalCliListing).environments.find((entry) => entry.status === 'listed');
    return service.request(OWNER, {
      action: 'terminal_install',
      environmentId: listed?.id,
      source: { kind: 'git', url: `${ROOT}@main`, ...source },
      ...(told ? { privateGit: true } : {}),
      confirmed: true,
    });
  };
  const settle = async (reply: ExtensionReply): Promise<ExtensionOperation> => {
    let state = data(reply);
    for (let round = 0; round < 2000 && !['completed', 'failed', 'cancelled'].includes(state.phase); round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      state = data(await service.request(OWNER, { action: 'poll', operationId: state.operationId }));
    }
    return state;
  };
  const install = async (source: Record<string, unknown> = {}): Promise<ExtensionOperation> =>
    settle(await begin(source));
  const kept = async (): Promise<string[]> => readdir(path.join(root, 'terminal-imports')).catch((): string[] => []);
  const staged = async (): Promise<string[]> => readdir(path.join(root, 'artifacts')).catch((): string[] => []);

  it('builds a checked subdirectory with the environment’s pip and has native install the kept wheel', async () => {
    let given: string[] = [];
    let atBuild: string[] = [];
    onBuild = async (directory) => {
      given = [path.relative(await realpath(path.join(root, 'artifacts')), directory), ...(await readdir(directory))];
      atBuild = await staged();
    };
    const state = await install({ subdirectory: 'packages/demo' });
    expect(state).toMatchObject({
      phase: 'completed',
      terminal: { exitCode: 0, commit, cliStarts: true, changes: [{ name: 'demo-sub', before: null, after: '0.1.0' }] },
    });
    expect(state.terminal?.unverified).toBeUndefined();
    // The build got the subdirectory of Studio's copy; the clone was gone by then, the copy is now.
    expect(given).toEqual([expect.stringMatching(/^\.staging-source-[0-9a-f]{12}\/packages\/demo$/), 'pyproject.toml']);
    expect(atBuild).toHaveLength(1);
    expect(await staged()).toEqual([]);
    const [made] = builds();
    expect(made.command).toBe(path.join(environment, 'bin', 'python'));
    expect(made.args.slice(0, 6)).toEqual(['-I', '-B', '-c', expect.any(String), 'wheel', '--no-deps']);
    // Native is given the wheel Studio keeps for it, alone in its set, and may go online for the rest.
    const [set] = await kept();
    expect(await readdir(path.join(root, 'terminal-imports', set))).toEqual(['demo_sub-0.1.0-py3-none-any.whl']);
    expect(nativeOf(installs()[0])).toEqual([
      'extension',
      'install',
      path.join(root, 'terminal-imports', set, 'demo_sub-0.1.0-py3-none-any.whl'),
      '--yes',
    ]);
    expect(installs()).toHaveLength(1);
    for (const spec of [made, installs()[0]]) {
      expect(spec.env.PIP_INDEX_URL).toBe('https://pypi.org/simple/');
      expect(spec.env.PIP_NO_INDEX).toBeUndefined();
    }
    // The pins of the CLI's own packages hold for the install.
    expect(installs()[0].env.PIP_CONSTRAINT).toMatch(/^file:/);
  });

  it('takes the root with private Git on, whose credentials reach Studio’s own Git and nothing else', async () => {
    await save({ privateGit: true });
    expect(await install()).toMatchObject({ phase: 'completed', terminal: { commit } });
    const clone = calls.find((call) => call.command === 'git' && call.args[0] === 'clone');
    expect(clone?.env.SSH_AUTH_SOCK).toBe('/private/tmp/agent.sock');
    expect(Object.values(clone?.env ?? {}).join('\n')).toContain(HELPER);
    // The build, the install, the health check, the CLI's own runs: none of them has any of it.
    const others = calls.filter((call) => call.command.startsWith(environment));
    expect(others.length).toBeGreaterThan(3);
    for (const { env } of others) {
      expect(env).not.toHaveProperty('SSH_AUTH_SOCK');
      expect(Object.values(env).join('\n')).not.toContain(HELPER);
    }
    // Nor do the two that run code of the repository see the user's home, where Git finds more, or
    // the private one of that Git: it is gone by then, with all a credential helper left there.
    for (const { env } of [builds()[0], installs()[0]]) expect([home, clone?.env.HOME]).not.toContain(env.HOME);
    expect(builds()[0].env.GIT_SSH_COMMAND).toContain('IdentityAgent=none');
  });

  it.each([
    { what: 'on', now: true, asked: false },
    { what: 'off', now: false, asked: true },
  ])('uses nothing of the user’s where private Git was turned $what after the question', async ({ now, asked }) => {
    await save({ privateGit: now });
    told = asked;
    expect(await install({ subdirectory: 'packages/demo' })).toMatchObject({
      phase: 'completed',
      terminal: { commit },
    });
    expect(calls.filter((call) => call.command === 'git' && call.args[0] === 'clone')).toHaveLength(1);
    // A root goes to native, as with private Git off.
    calls = [];
    await install();
    expect(nativeOf(installs()[0])[2]).toBe(`${ROOT}@main`);
    expect(calls.some((call) => call.command === 'git')).toBe(false);
    expect(gitAccess).toBe(false);
  });

  it('has removed all that private Git had for itself before it builds', async () => {
    await save({ privateGit: true });
    let left: boolean | undefined;
    onBuild = async () => {
      const { HOME, TMPDIR } = calls.find((call) => call.command === 'git' && call.args[0] === 'clone')!.env;
      left = await Promise.any([HOME, TMPDIR].map((place) => stat(place))).then(
        () => true,
        () => false
      );
    };
    expect(await install()).toMatchObject({ phase: 'completed' });
    expect(left).toBe(false);
  });

  it('leaves out a setting of another host that holds a password, and refuses one of this host', async () => {
    await save({ privateGit: true });
    const setting = (host: string): string =>
      `${HELPERS}[credential "https://${host}"]\n\thelper = "!echo password=hunter2"\n`;
    await write(path.join(home, '.gitconfig'), setting('other.invalid'));
    expect(await install()).toMatchObject({ phase: 'completed' });
    expect(calls.some((call) => JSON.stringify(call).includes('hunter2'))).toBe(false);
    calls = [];
    await write(path.join(home, '.gitconfig'), setting('git.invalid'));
    const state = await install();
    expect(state).toMatchObject({ phase: 'failed', code: 'PRIVATE_GIT_INLINE_SECRET' });
    expect(JSON.stringify(state)).not.toContain('hunter2');
    expect(calls.some((call) => call.args[0] === 'clone')).toBe(false);
  });

  it('says which step of private Git failed, and nothing that Git or a helper printed', async () => {
    await save({ privateGit: true });
    const state = await install({ url: 'git+https://git.invalid/owner/demo.git@no-such-branch' });
    expect(state).toMatchObject({ phase: 'failed', code: 'GIT_FETCH_FAILED', gitDiagnostic: 'revision' });
    expect(state.output).toBeUndefined();
    expect(builds()).toEqual([]);
    expect(await staged()).toEqual([]);
  });

  it('tells nothing of what a credential helper keeps running, which is the user’s own', async () => {
    await save({ privateGit: true });
    // Git's own `cache` starts a daemon like that for the user.
    const daemon = { processes: [{ pid: 4242, name: 'git-credential-cache--daemon' }] };
    onChild = (spec, child) =>
      spec.command === 'git' ? Object.assign(child, { leftovers: async () => daemon }) : child;
    const state = await install();
    expect(state).toMatchObject({ phase: 'completed', terminal: { cliStarts: true } });
    expect(state.terminal?.unverified).toBeUndefined();
  });

  it('holds the environment while something the build started still runs', async () => {
    const left = { processes: [{ pid: 4242, name: 'python3.12' }] };
    let runs = true;
    onChild = (spec, child) =>
      isBuild(spec) ? Object.assign(child, { leftovers: async () => (runs ? left : undefined) }) : child;
    const state = await install({ subdirectory: 'packages/demo' });
    expect(state).toMatchObject({
      phase: 'completed',
      terminal: { held: true, processes: left.processes, unverified: expect.arrayContaining(['PROCESSES_REMAINING']) },
    });
    // The CLI is not started then, and the environment takes no other change.
    expect(state.terminal).not.toHaveProperty('cliStarts');
    expect(await install({ subdirectory: 'packages/demo' })).toMatchObject({ code: 'TERMINAL_STILL_RUNNING' });
    runs = false;
    onChild = (_spec, child) => child;
    expect(await install({ subdirectory: 'packages/demo' })).toMatchObject({ phase: 'completed' });
  });

  it('hands a public root to native as before, without the bundled runtime', async () => {
    await service.dispose();
    service = start({ bundle: path.join(scratch, 'no-runtime') });
    await install();
    expect(nativeOf(installs()[0])).toEqual(['extension', 'install', `${ROOT}@main`, '--yes']);
    expect(builds()).toEqual([]);
    expect(calls.some((call) => call.command === 'git')).toBe(false);
  });

  it('starts nothing without the bundled runtime where Studio has to check the repository out', async () => {
    await service.dispose();
    service = start({ bundle: path.join(scratch, 'no-runtime') });
    expect(await begin({ subdirectory: 'packages/demo' })).toMatchObject({ ok: false, code: 'RUNTIME_UNAVAILABLE' });
    await save({ privateGit: true });
    expect(await begin({})).toMatchObject({ ok: false, code: 'RUNTIME_UNAVAILABLE' });
    expect(calls).toEqual([]);
  });

  it.each([
    ['is not there', 'packages/none'],
    ['leads out of the repository through a link', 'packages/escape'],
  ])('builds nothing from a subdirectory that %s', async (_what, subdirectory) => {
    await mkdir(path.join(scratch, 'outside'));
    await symlink(path.join(scratch, 'outside'), path.join(repository, 'packages', 'escape'));
    await commitAll('a link');
    const state = await install({ subdirectory });
    expect(state).toMatchObject({ phase: 'failed', code: 'SUBDIRECTORY_INVALID' });
    expect(state.terminal).toBeUndefined();
    expect(builds()).toEqual([]);
    expect(installs()).toEqual([]);
    expect(await staged()).toEqual([]);
  });

  it('refuses, before it builds, a Git dependency only the user’s Git access could read', async () => {
    await write(
      path.join(repository, 'pyproject.toml'),
      '[project]\nname = "demo-sub"\nversion = "0.1.0"\n' +
        'dependencies = ["helper-lib @ git+ssh://git@git.example.invalid/org/helper-lib.git"]\n'
    );
    await commitAll('a private dependency');
    await save({ privateGit: true });
    const state = await install();
    expect(state).toMatchObject({ phase: 'failed', code: 'PRIVATE_GIT_DEPENDENCY' });
    expect(JSON.stringify(state)).not.toContain('git.example.invalid');
    expect(builds()).toEqual([]);
    expect(await staged()).toEqual([]);
  });

  it.each([
    ['the build', () => (build = { exit: 1, output: FETCH_ERROR })],
    ['the install', () => (installOutput = { exit: 1, output: FETCH_ERROR })],
  ])('says so when only %s finds such a dependency', async (_what, fail) => {
    fail();
    const state = await install({ subdirectory: 'packages/demo' });
    expect(state).toMatchObject({
      phase: 'failed',
      code: 'PRIVATE_GIT_DEPENDENCY',
      detail: [expect.stringMatching(/^helper-lib/)],
    });
    expect(state.output).toContain('Permission denied');
  });

  it('tells what a failed build printed, masked, and leaves nothing behind', async () => {
    build = { exit: 1, output: `error: no backend in ${home}/x\n` };
    const state = await install({ subdirectory: 'packages/demo' });
    expect(state).toMatchObject({ phase: 'failed', code: 'INSTALLER_FAILED' });
    expect(state.output).toContain('no backend in ~/x');
    // It ran code of the repository there: Studio looked, and nothing had changed.
    expect(state.terminal).toMatchObject({ changes: [], cliStarts: true });
    expect(state.terminal?.unverified).toBeUndefined();
    expect(installs()).toEqual([]);
    expect(await staged()).toEqual([]);
    expect(await kept()).toEqual([]);
  });

  it('checks the built wheel like an import: what would replace the CLI is not installed', async () => {
    built = { name: 'demo-sub', scripts: ['aelix = demo_sub:main'] };
    expect(await install({ subdirectory: 'packages/demo' })).toMatchObject({ phase: 'failed', code: 'BUNDLE_OVERLAP' });
    expect(installs()).toEqual([]);
    expect(await kept()).toEqual([]);
  });

  it.each([
    ['the launcher of the CLI', 'REQUEST_MISMATCH', 'bin/aelix'],
    ['a file of the CLI', 'REQUEST_MISMATCH', 'lib/python3.12/site-packages/aelix_coding_agent/entry.py'],
    ['a startup file that was there', 'STARTUP_CODE', 'lib/python3.12/site-packages/there.pth'],
    ['a startup file of its own', 'STARTUP_CODE', 'lib/python3.12/site-packages/brought.pth'],
  ])('ends before the install, with the CLI not started, when the build changed %s', async (_what, code, file) => {
    await write(path.join(site, 'aelix_coding_agent', 'entry.py'), 'def main_sync(): ...\n');
    await writeFile(path.join(site, 'aelix-0.1.0b2.dist-info', 'RECORD'), 'aelix_coding_agent/entry.py,,\n');
    await write(path.join(site, 'there.pth'), '# harmless\n');
    onBuild = () => writeFile(path.join(environment, file), 'changed\n');
    const state = await install({ subdirectory: 'packages/demo' });
    const startup = code === 'STARTUP_CODE' ? [path.basename(file)] : undefined;
    expect(state).toMatchObject({
      phase: 'failed',
      code,
      detail: [expect.stringContaining(startup?.[0] ?? file)],
      terminal: { commit, changes: [], unverified: ['HEALTH_NOT_CHECKED'] },
    });
    expect(state.terminal?.startup).toEqual(startup);
    expect(state.terminal).not.toHaveProperty('cliStarts');
    const since = calls.slice(calls.findIndex(isBuild) + 1);
    expect(since.filter((spec) => nativeOf(spec).length > 0)).toEqual([]);
    expect([...(await kept()), ...(await staged())]).toEqual([]);
  });

  it.each<{ end: string; code: string; how?: () => void; stop?: boolean; terminal: Record<string, unknown> }>([
    {
      end: 'fails',
      code: 'INSTALLER_FAILED',
      how: () => (build = { exit: 1, output: '' }),
      terminal: { cliStarts: true },
    },
    {
      end: 'makes a wheel Studio refuses',
      code: 'STARTUP_CODE',
      how: () => (built = { name: 'demo-sub', files: { 'demo.pth': 'import os\n' } }),
      terminal: { cliStarts: true },
    },
    { end: 'is stopped', code: 'CANCELLED', stop: true, terminal: { unverified: ['HEALTH_NOT_CHECKED'] } },
    {
      end: 'fails and leaves something running',
      code: 'INSTALLER_FAILED',
      how: () => {
        build = { exit: 1, output: '' };
        onChild = (spec, child) =>
          isBuild(spec)
            ? Object.assign(child, { leftovers: async () => ({ processes: [{ pid: 4242, name: 'python' }] }) })
            : child;
      },
      terminal: { held: true, unverified: ['PROCESSES_REMAINING', 'HEALTH_NOT_CHECKED'] },
    },
  ])('tells what the build brought there when it $end', async ({ code, how, stop, terminal }) => {
    how?.();
    let reached = false;
    onBuild = async () => {
      const info = path.join(site, 'brought-1.0.dist-info');
      await write(path.join(info, 'METADATA'), 'Metadata-Version: 2.1\nName: brought\nVersion: 1.0\n');
      await write(path.join(info, 'RECORD'), 'brought-1.0.dist-info/METADATA,,\n');
      reached = true;
      if (stop) await new Promise(() => {}); // Until it is stopped.
    };
    const reply = await begin({ subdirectory: 'packages/demo' });
    while (stop && !reached) await new Promise((resolve) => setTimeout(resolve, 5));
    if (stop) await service.request(OWNER, { action: 'cancel', operationId: data(reply).operationId });
    const state = await settle(reply);
    expect(state).toMatchObject({
      phase: stop ? 'cancelled' : 'failed',
      code,
      terminal: { changes: [{ name: 'brought', before: null, after: '1.0' }], ...terminal },
    });
    // The refused wheel's own startup code never got there.
    expect(state.terminal).not.toHaveProperty('startup');
    expect(installs()).toEqual([]);
  });

  it('leaves a dependency by direct address to the installer, which may go online here', async () => {
    built = { name: 'demo-sub', requires: ['lib @ https://files.invalid/lib-1.0-py3-none-any.whl'] };
    expect(await install({ subdirectory: 'packages/demo' })).toMatchObject({ phase: 'completed' });
  });

  it('is stopped during the build and removes the copy', async () => {
    build = { exit: 0, output: '', hangs: true };
    const reply = await begin({ subdirectory: 'packages/demo' });
    for (let round = 0; round < 1000 && builds().length === 0; round += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    const { operationId } = data(reply);
    await service.request(OWNER, { action: 'cancel', operationId });
    expect(await settle(reply)).toMatchObject({ phase: 'cancelled', code: 'CANCELLED', terminal: { changes: [] } });
    expect(installs()).toEqual([]);
    expect(await staged()).toEqual([]);
  });

  it('waits for no other Studio process that changes extensions: that is busy', async () => {
    runtime.lock = (child: ScriptedChild) => {
      child.print('busy\n');
      child.exit(1);
    };
    expect(await install({ subdirectory: 'packages/demo' })).toMatchObject({ phase: 'failed', code: 'BUSY' });
    expect(builds()).toEqual([]);
  });

  it('builds with uv where the environment has no pip, as native installs there', async () => {
    await rm(path.join(site, 'pip'), { recursive: true });
    const uv = path.join(home, 'bin', 'uv');
    await write(uv, '#!/bin/sh\n');
    await run('/bin/chmod', ['755', uv]);
    await service.dispose();
    const plain = start();
    // The user's own PATH, where the listing finds uv.
    (plain as unknown as { options: { terminal: { env: NodeJS.ProcessEnv } } }).options.terminal.env.PATH =
      `${path.dirname(uv)}:/usr/bin:/bin`;
    service = plain;
    expect(await install({ subdirectory: 'packages/demo' })).toMatchObject({ phase: 'completed' });
    // The environment itself is asked whether it has a pip, as native asks: pipx keeps it elsewhere.
    const [asked, made] = builds();
    expect(asked.command).toBe(path.join(environment, 'bin', 'python'));
    expect(made.command).toBe(uv);
    expect(made.args.slice(0, 4)).toEqual(['build', '--wheel', '--python', path.join(environment, 'bin', 'python')]);
    // Studio's Git is the system's, whatever lies next to uv.
    const clone = calls.find((call) => call.command === 'git');
    expect(clone?.env.PATH?.split(':')[0]).toBe('/usr/bin');
    expect(installs()).toHaveLength(1);
  });

  describe('a new commit with the version that is installed', () => {
    const again = async (): Promise<string> => {
      expect(await install({ subdirectory: 'packages/demo' })).toMatchObject({ phase: 'completed' });
      await write(path.join(repository, 'packages', 'demo', 'more.txt'), 'more\n');
      built = { name: 'demo-sub', prelude: 'NEW = True' };
      calls = [];
      return commitAll('second');
    };
    const code = (): Promise<string> => readFile(path.join(site, 'demo_sub', '__init__.py'), 'utf8');

    it('replaces it, although pip keeps an installed version it is given again', async () => {
      const second = await again();
      expect(await code()).not.toContain('NEW');
      const state = await install({ subdirectory: 'packages/demo' });
      expect(state).toMatchObject({
        phase: 'completed',
        terminal: { commit: second, changes: [{ name: 'demo-sub', before: '0.1.0', after: '0.1.0' }] },
      });
      expect(await code()).toContain('NEW');
      // First as always, with its dependencies; then only this one, replaced.
      expect(installs().map(({ env }) => [env.PIP_FORCE_REINSTALL, env.PIP_NO_DEPS])).toEqual([
        [undefined, undefined],
        ['1', '1'],
      ]);
      // Native restores from the new wheel now: the one kept for the first install is gone.
      const [set, ...others] = await kept();
      expect(others).toEqual([]);
      expect(await readFile(settingsFile(), 'utf8')).toContain(set);
    });

    it('fails when the installer kept the old one all the same', async () => {
      await again();
      stubborn = true;
      const state = await install({ subdirectory: 'packages/demo' });
      expect(state).toMatchObject({ phase: 'failed', code: 'REQUEST_MISMATCH', terminal: { changes: [] } });
      expect(await code()).not.toContain('NEW');
    });

    it('asks once when the very same wheel is installed already', async () => {
      expect(await install({ subdirectory: 'packages/demo' })).toMatchObject({ phase: 'completed' });
      calls = [];
      expect(await install({ subdirectory: 'packages/demo' })).toMatchObject({ phase: 'completed' });
      expect(installs()).toHaveLength(1);
    });
  });
});

/** What pip prints when it cannot read a Git dependency for want of a sign-in. */
const FETCH_ERROR =
  'Collecting helper-lib @ git+ssh://git@git.example.invalid/org/helper-lib.git (from middle)\n' +
  '  git@git.example.invalid: Permission denied (publickey).\n' +
  "ERROR: Failed to build 'helper-lib' when git clone --quiet 'ssh://git@git.example.invalid/r' /d\n";
