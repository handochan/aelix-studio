/**
 * Changes to the user's terminal CLI (D04 stage 2, Studio #165) through the helper service:
 * the target check and its binding to what runs, the confirmation, the environment each run
 * gets, native's exit codes, the selection conversation, and the honest result. The native CLI
 * is faked; its files are real.
 */
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeWheel } from '../../../../tests/fixtures/extensionWheels';
import { cliVenv, distribution, write } from '../../../../tests/fixtures/terminalCli';
import { ExtensionService } from '../../host/service';
import type { Child, Spawn, SpawnSpec } from '../../process';
import type { ExtensionOperation, ExtensionReply, TerminalCliListing } from '../../types';
import { terminalScanEnded } from '../list';

const layoutCalls = vi.hoisted(() => ({ count: 0, failAt: 0 }));
vi.mock('../../store/layout.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/layout.js')>();
  return {
    ...actual,
    locateLayout: async (...args: Parameters<typeof actual.locateLayout>) => {
      layoutCalls.count += 1;
      if (layoutCalls.failAt !== 0 && layoutCalls.count === layoutCalls.failAt) throw new Error('EACCES: layout');
      return actual.locateLayout(...args);
    },
  };
});

type Row = { key: string; label: string; role: string; saved: boolean; inForce: boolean; refusal: string | null };

/** A fake terminal `aelix`: installs and removes distributions in its site, answers control-v1. */
type FakeCli = {
  calls: SpawnSpec[];
  installExit: number;
  rows: Row[];
  /** An error answer to `selections/list`, as an `aelix` before #624 would give. */
  noSelections?: boolean;
  /** Printed by an install, before it ends. */
  output?: string;
  /** What the interpreter says its prefix is (the selected environment by default). */
  prefix?: string;
  /** Run during an install instead of adding the distribution: what the installer does. */
  install?: () => Promise<void>;
  /** The installer never ends until it is stopped. */
  hang?: boolean;
  /** Lines the RPC CLI prints before each answer (an extension's own output). */
  noise?: string[];
  /** After `selections/set`, the CLI exits without answering the list after it. */
  exitAfterSet?: boolean;
  /** `selections/set` is answered but changes nothing. */
  setIgnored?: boolean;
  /** Error text for `selections/list`. */
  listError?: string;
  spawn: Spawn;
};

/** The native CLI's arguments of a run, after the interpreter's (`-I -c <entry> <launcher> <module> <attribute>`). */
const nativeArgs = (spec: SpawnSpec): string[] => spec.args.slice(6);
const isProbe = (spec: SpawnSpec): boolean => spec.args[1] === '-c' && spec.args[2].includes('sysconfig');

function fakeCli(environment: string, site: string): FakeCli {
  const fake: FakeCli = {
    calls: [],
    installExit: 0,
    rows: [{ key: 'ext:hello', label: 'hello', role: 'item', saved: true, inForce: true, refusal: null }],
    spawn: (spec) => {
      fake.calls.push(spec);
      const out: ((chunk: string) => void)[] = [];
      let resolveExit: (code: number) => void = () => {};
      const exited = new Promise<number>((resolve) => {
        resolveExit = resolve;
      });
      const emit = (text: string): void => {
        for (const listener of out) listener(text);
      };
      const args = nativeArgs(spec).filter((arg) => arg !== '--offline');
      const rpc = args.includes('--mode');
      const run = async (): Promise<number> => {
        if (isProbe(spec)) {
          emit(JSON.stringify({ prefix: fake.prefix ?? environment, purelib: site, platlib: site }) + '\n');
          return 0;
        }
        if (args[0] === 'extension' && args[1] === 'install') {
          if (fake.output) emit(fake.output);
          const target = args[2];
          const name = target.endsWith('.whl') ? path.basename(target).split('-')[0] : target.split(/[=<>~!]/)[0];
          if (fake.install) await fake.install();
          else if (fake.installExit === 0 || fake.installExit === 3)
            await distribution(site, name, '1.0.0', `[aelix.extensions]\n${name} = ${name}:setup\n`);
          if (fake.hang) await new Promise(() => {});
          return fake.installExit;
        }
        if (args[0] === 'extension' && args[1] === 'remove') {
          const names = await readdir(site);
          const holds = async (entry: string): Promise<boolean> =>
            (await readFile(path.join(site, entry, 'entry_points.txt'), 'utf8').catch(() => '')).includes(
              `${args[2]} =`
            );
          let info: string | undefined;
          for (const entry of names) if (!info && (await holds(entry))) info = entry;
          if (!info) return 1;
          await rm(path.join(site, info), { recursive: true });
          return 0;
        }
        if (args[0] === 'extension' && args[1] === 'list') return 0;
        return -1;
      };
      let setDone = false;
      const answer = (body: unknown): void =>
        queueMicrotask(() => emit([...(fake.noise ?? []), JSON.stringify(body)].join('\n') + '\n'));
      const child: Child = {
        onStdout: (listener) => out.push(listener),
        onStderr: () => {},
        write: (text) => {
          for (const line of text.split('\n').filter(Boolean)) {
            const message = JSON.parse(line) as { id: string; method: string; params: Record<string, unknown> };
            if (message.method === 'selections/list') {
              if (setDone && fake.exitAfterSet) continue;
              answer(
                fake.noSelections
                  ? { id: message.id, success: false, error: fake.listError ?? 'Unsupported runtime control method' }
                  : { id: message.id, success: true, data: { kind: 'extension', items: fake.rows } }
              );
            } else if (message.method === 'selections/set') {
              const changes = message.params.changes as { key: string; on: boolean }[];
              if (!fake.setIgnored)
                for (const change of changes) {
                  const row = fake.rows.find((candidate) => candidate.key === change.key);
                  if (row) row.saved = change.on;
                }
              answer({ id: message.id, success: true, data: { written: ['g'], changed: [{}], mismatches: [] } });
              setDone = true;
              if (fake.exitAfterSet) setTimeout(() => resolveExit(1), 10);
            }
          }
        },
        end: () => {
          if (rpc) resolveExit(0);
        },
        kill: () => resolveExit(-1),
        exited: exited.then((code) => ({ code, signal: null, failedToStart: false })),
      };
      // After the caller has attached its listeners, as a real child's output comes later.
      if (!rpc) void Promise.resolve().then(run).then(resolveExit);
      return child;
    },
  };
  return fake;
}

describe('terminal CLI changes: requests', () => {
  it('runs nothing without the confirmation, or for an id that is not one, on every platform', async () => {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'studio-terminal-request-'));
    const spawn = vi.fn();
    const service = new ExtensionService({
      runtime: path.join(scratch, 'no-runtime'),
      root: path.join(scratch, 'state'),
      spawn: spawn as unknown as Spawn,
      terminal: { env: {}, home: scratch },
    });
    try {
      for (const action of ['terminal_state', 'terminal_remove', 'terminal_install', 'terminal_set_enabled'])
        expect(
          await service.request('window:1', {
            action,
            environmentId: 'a'.repeat(32),
            name: 'hello',
            key: 'k',
            enabled: false,
            source: { kind: 'index', name: 'aelix-hello' },
          })
        ).toEqual({ ok: false, code: 'CONFIRMATION_REQUIRED' });
      expect(
        await service.request('window:1', { action: 'terminal_state', environmentId: '../x', confirmed: true })
      ).toEqual({ ok: false, code: 'INVALID_INPUT' });
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      await service.dispose();
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('refuses Windows changes without the bundled launcher, whose job ends what a change started', async () => {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'studio-terminal-windows-'));
    const service = new ExtensionService({
      runtime: path.join(scratch, 'no-runtime'),
      root: path.join(scratch, 'state'),
      platform: 'win32',
      terminal: { env: {}, home: scratch, platform: 'win32' },
    });
    try {
      expect(
        await service.request('window:1', { action: 'terminal_state', environmentId: 'a'.repeat(32), confirmed: true })
      ).toMatchObject({ ok: false, code: 'RUNTIME_UNAVAILABLE' });
    } finally {
      await service.dispose();
      await rm(scratch, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === 'win32')('terminal CLI changes', () => {
  let scratch = '';
  let home = '';
  let environment = '';
  let site = '';
  let root = '';
  let cli: FakeCli;
  let service: ExtensionService;
  let policyOnline = true;
  let terminalEnv: NodeJS.ProcessEnv = {};

  const make = (extra: { runtime?: string; root?: string } = {}): ExtensionService =>
    new ExtensionService({
      runtime: extra.runtime ?? path.join(scratch, 'no-runtime'),
      root: extra.root ?? root,
      spawn: cli.spawn,
      env: { PATH: '/usr/bin:/bin', HOME: home },
      onlineInstallEnabled: () => policyOnline,
      terminal: { env: terminalEnv, home, platform: 'darwin', username: 'tester' },
    });

  beforeEach(async () => {
    scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-terminal-')));
    home = path.join(scratch, 'home');
    root = path.join(scratch, 'user data', 'aelix-runtime');
    environment = path.join(home, 'tools', 'aelix');
    site = path.join(environment, 'lib', 'python3.12', 'site-packages');
    await cliVenv(environment, scratch, { 'aelix-hello': 'hello' });
    await write(path.join(environment, 'bin', 'python'), '');
    await mkdir(path.join(site, 'pip'));
    policyOnline = true;
    layoutCalls.count = 0;
    layoutCalls.failAt = 0;
    terminalEnv = { UV_TOOL_DIR: path.join(home, 'tools'), PATH: '/usr/bin:/bin' };
    cli = fakeCli(environment, site);
    service = make();
  });
  afterEach(async () => {
    await service.dispose();
    await terminalScanEnded();
    await chmod(site, 0o755).catch(() => {});
    await rm(scratch, { recursive: true, force: true });
  });

  const ok = (reply: ExtensionReply): ExtensionOperation => {
    if (reply.ok === false) throw new Error(`request failed: ${reply.code}`);
    return reply.data as ExtensionOperation;
  };
  const settle = async (reply: ExtensionReply): Promise<ExtensionOperation> => {
    let state = ok(reply);
    for (let round = 0; round < 1000 && !['completed', 'failed', 'cancelled'].includes(state.phase); round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      state = ok(await service.request('window:1', { action: 'poll', operationId: state.operationId }));
    }
    return state;
  };
  const environmentId = async (): Promise<string> => {
    await terminalScanEnded();
    const reply = await service.request('window:1', { action: 'list_terminal' });
    if (reply.ok === false) throw new Error(reply.code);
    const listed = (reply.data as TerminalCliListing).environments.find((entry) => entry.status === 'listed');
    if (!listed?.id) throw new Error('no listed environment');
    return listed.id;
  };
  const start = async (command: Record<string, unknown>, id?: string): Promise<ExtensionReply> =>
    service.request('window:1', { confirmed: true, environmentId: id ?? (await environmentId()), ...command });
  const run = async (command: Record<string, unknown>, id?: string): Promise<ExtensionOperation> =>
    settle(await start(command, id));
  const nativeCalls = (): string[][] => cli.calls.filter((call) => !isProbe(call)).map(nativeArgs);
  const callOf = (verb: string): SpawnSpec | undefined =>
    cli.calls.find((call) => nativeArgs(call).includes(verb) && !nativeArgs(call).includes('list'));

  it('gives listed environments an id that tells nothing of their path, and none to others', async () => {
    const id = await environmentId();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(await environmentId()).toBe(id);
  });

  describe('what runs is the selected environment', () => {
    it('runs its own interpreter with the CLI entry, after asking it for its prefix and site', async () => {
      await run({ action: 'terminal_state' });
      const [probe, conversation] = cli.calls;
      expect(isProbe(probe)).toBe(true);
      expect(probe.command).toBe(path.join(environment, 'bin', 'python'));
      expect(conversation.command).toBe(path.join(environment, 'bin', 'python'));
      expect(conversation.args.slice(3, 6)).toEqual([
        path.join(environment, 'bin', 'aelix'),
        'aelix_coding_agent.cli.entry',
        'main_sync',
      ]);
      // The launcher is never run: its first line may name another environment.
      expect(cli.calls.some((call) => call.command.endsWith('/aelix'))).toBe(false);
    });

    it('refuses an interpreter that runs another environment, before anything changes', async () => {
      cli.prefix = path.join(scratch, 'other-venv');
      expect(await run({ action: 'terminal_remove', name: 'hello' })).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
      });
      expect(nativeCalls()).toEqual([]);
    });

    it('refuses a bin directory that is a link to another environment', async () => {
      const id = await environmentId();
      const other = path.join(scratch, 'other');
      await write(path.join(other, 'bin', 'python'), '');
      await rm(path.join(environment, 'bin'), { recursive: true });
      await symlink(path.join(other, 'bin'), path.join(environment, 'bin'));
      expect(await run({ action: 'terminal_state' }, id)).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
      });
      expect(cli.calls).toEqual([]);
    });

    it('refuses an environment replaced at the same path since it was listed', async () => {
      const id = await environmentId();
      // A new venv writes a new pyvenv.cfg (another inode); the old ID no longer stands for it.
      await rm(path.join(environment, 'pyvenv.cfg'));
      await writeFile(path.join(environment, 'pyvenv.cfg'), 'home = /opt/python/bin\n');
      expect(await run({ action: 'terminal_state' }, id)).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
      });
      expect(cli.calls).toEqual([]);
    });

    it('refuses an agent directory that leads into Studio extension state', async () => {
      const generation = path.join(root, 'generations', 'g00000001-abcd', 'agent');
      await mkdir(generation, { recursive: true });
      await symlink(generation, path.join(scratch, 'agent-link'));
      terminalEnv = { ...terminalEnv, AELIX_CODING_AGENT_DIR: path.join(scratch, 'agent-link') };
      await service.dispose();
      service = make();
      expect(await run({ action: 'terminal_state' })).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
      });
      expect(cli.calls).toEqual([]);
    });

    it('never changes an environment inside Studio runtime or extension state', async () => {
      await service.dispose();
      service = make({ root: path.join(home, 'tools') });
      expect(await run({ action: 'terminal_state' })).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
      });
      expect(cli.calls).toEqual([]);
    });
  });

  describe('installs', () => {
    it('imports a checked copy of the wheel set kept in Studio state, without native --offline or an index', async () => {
      const wheel = await writeWheel(path.join(scratch, 'wheels'), {
        name: 'aelix-greet',
        version: '1.0.0',
        entry: 'greet',
      });
      const state = await run({ action: 'terminal_install', source: { kind: 'file', path: wheel } });
      expect(state.phase).toBe('completed');
      expect(state.terminal).toMatchObject({
        exitCode: 0,
        cliStarts: true,
        changes: [{ name: 'aelix-greet', before: null, after: '1.0.0' }],
      });
      const call = callOf('install');
      const args = nativeArgs(call!);
      // Native's own --offline would hand the installer this CLI's registered indexes on its command line.
      expect(args).toEqual(['extension', 'install', expect.any(String), '--yes']);
      const installed = args[2];
      expect(installed.startsWith(path.join(root, 'terminal-imports') + path.sep)).toBe(true);
      expect(await readFile(installed)).toEqual(await readFile(wheel));
      expect(call?.env).toMatchObject({
        AELIX_CODING_AGENT_DIR: path.join(home, '.aelix', 'agent'),
        PIP_NO_INDEX: '1',
        PIP_CONFIG_FILE: '/dev/null',
        HTTPS_PROXY: 'http://127.0.0.1:9',
        HOME: home,
      });
      expect(decodeURIComponent(new URL(call?.env.PIP_FIND_LINKS ?? 'file:///none').pathname)).toBe(
        path.dirname(installed)
      );
      expect(call?.env.PYTHONPATH).toBeUndefined();
      // The CLI's own distributions are held where they are.
      const constraints = decodeURIComponent(new URL(call?.env.PIP_CONSTRAINT ?? 'file:///none').pathname);
      expect(constraints).toMatch(/cli-constraints\.txt$/);
      expect(call?.cwd?.startsWith(home)).toBe(false);
    });

    it('refuses an import that is not a wheel, brings a direct reference, or is the CLI itself', async () => {
      const directory = path.join(scratch, 'wheels');
      const direct = await writeWheel(directory, {
        name: 'aelix-direct',
        version: '1.0.0',
        entry: 'direct',
        requires: ['dep @ https://example.invalid/dep.whl'],
      });
      expect(await run({ action: 'terminal_install', source: { kind: 'file', path: direct } })).toMatchObject({
        phase: 'failed',
        code: 'DIRECT_REFERENCE',
      });
      await write(path.join(directory, 'thing-1.0.tar.gz'), 'x');
      expect(
        await run({
          action: 'terminal_install',
          source: { kind: 'file', path: path.join(directory, 'thing-1.0.tar.gz') },
        })
      ).toMatchObject({ phase: 'failed', code: 'NOT_A_WHEEL' });
      const own = await writeWheel(path.join(scratch, 'own'), { name: 'aelix-ai', version: '9.0.0', entry: 'x' });
      expect(await run({ action: 'terminal_install', source: { kind: 'file', path: own } })).toMatchObject({
        phase: 'failed',
        code: 'INVALID_INPUT',
      });
      expect(nativeCalls()).toEqual([]);
    });

    it('installs a name from Studio index with a private home, and honours the online switches', async () => {
      const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
      expect(state.phase).toBe('completed');
      const call = callOf('install');
      expect(nativeArgs(call!)).toEqual([
        'extension',
        'install',
        'aelix-web',
        '--index-url',
        'https://pypi.org/simple/',
        '--yes',
      ]);
      expect(call?.env.HOME).not.toBe(home);
      expect(call?.env).toMatchObject({ PIP_INDEX_URL: 'https://pypi.org/simple/', no_proxy: '*' });
      policyOnline = false;
      expect(await start({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } })).toEqual({
        ok: false,
        code: 'ONLINE_INSTALL_DISABLED',
      });
    });

    it('refuses index and repository addresses with credentials, which would reach command lines and records', async () => {
      for (const source of [
        { kind: 'index', name: 'aelix-private', indexUrl: 'https://ops:s3cret@pkgs.corp.example/simple/' },
        { kind: 'git', url: 'https://token@git.corp.example/x.git' },
      ])
        expect(await start({ action: 'terminal_install', source })).toEqual({ ok: false, code: 'INVALID_INPUT' });
      expect(cli.calls).toEqual([]);
    });

    it('refuses to install or change the CLI itself by name', async () => {
      for (const name of ['aelix', 'aelix_ai', 'Aelix-Coding-Agent'])
        expect(await run({ action: 'terminal_install', source: { kind: 'index', name } })).toMatchObject({
          phase: 'failed',
          code: 'INVALID_INPUT',
        });
      expect(nativeCalls()).toEqual([]);
    });

    it('tells an installer that ended well but left no extension of what was asked', async () => {
      cli.install = async () => {
        await distribution(site, 'plain-lib', '2.0.0');
      };
      const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
      expect(state).toMatchObject({
        phase: 'failed',
        code: 'REQUEST_MISMATCH',
        terminal: { exitCode: 0, changes: [{ name: 'plain-lib', before: null, after: '2.0.0' }] },
      });
    });

    it('reports a failed installer with what it changed before failing, and the home masked before the tail', async () => {
      cli.installExit = 1;
      cli.install = async () => {
        await distribution(site, 'half-done', '0.1.0');
      };
      // The tail keeps the last 4,096 characters: they start inside the home path.
      cli.output = `${home}/${'b'.repeat(4091)}\n`;
      const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-broken' } });
      expect(state).toMatchObject({
        phase: 'failed',
        code: 'INSTALLER_FAILED',
        terminal: { exitCode: 1, changes: [{ name: 'half-done', before: null, after: '0.1.0' }], cliStarts: true },
      });
      expect(state.output?.startsWith('~/b')).toBe(true);
    });

    it('keeps an install whose manifest does not bind (exit 3) as done', async () => {
      cli.installExit = 3;
      const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-loose' } });
      expect(state).toMatchObject({ phase: 'completed', terminal: { exitCode: 3 } });
    });

    it('stops a cancelled install, tells what it already changed, and does not check the CLI then', async () => {
      cli.hang = true;
      cli.install = async () => {
        await distribution(site, 'partial', '1.0.0');
      };
      const started = ok(await start({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-slow' } }));
      for (let round = 0; round < 400 && !callOf('install'); round += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
      await new Promise((resolve) => setTimeout(resolve, 50));
      await service.request('window:1', { action: 'cancel', operationId: started.operationId });
      const state = await settle({ ok: true, data: started });
      expect(state).toMatchObject({
        phase: 'cancelled',
        terminal: { changes: [{ name: 'partial', before: null, after: '1.0.0' }], unverified: ['HEALTH_NOT_CHECKED'] },
      });
      expect(state.terminal?.cliStarts).toBeUndefined();
    });

    it.runIf(process.getuid?.() !== 0)('says when the environment could not be read after the installer', async () => {
      cli.install = async () => {
        await chmod(site, 0o000);
      };
      const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
      expect(state.terminal?.unverified).toContain('AFTER_UNREADABLE');
      expect(state.terminal?.changes).toEqual([]);
    });

    it('answers a Git subdirectory clearly as not offered yet', async () => {
      expect(
        await run({
          action: 'terminal_install',
          source: { kind: 'git', url: 'https://example.invalid/repo.git', subdirectory: 'pack' },
        })
      ).toMatchObject({ phase: 'failed', code: 'UNSUPPORTED' });
      expect(nativeCalls()).toEqual([]);
    });
  });

  describe('removals', () => {
    it('removes an extension by a name native resolves to it alone, and never the CLI itself', async () => {
      const state = await run({ action: 'terminal_remove', name: 'hello' });
      expect(state.phase).toBe('completed');
      expect(nativeArgs(callOf('remove')!)).toEqual(['extension', 'remove', 'hello', '--yes']);
      expect(state.terminal?.changes).toEqual([{ name: 'aelix-hello', before: '1.0.0', after: null }]);
      for (const name of ['nothing', 'aelix'])
        expect(await run({ action: 'terminal_remove', name })).toMatchObject({
          phase: 'failed',
          code: 'NOT_INSTALLED',
        });
      expect(cli.calls.filter((call) => nativeArgs(call).includes('remove'))).toHaveLength(1);
    });

    it('refuses a name two distributions provide, which native could take either of', async () => {
      await distribution(site, 'aelix-hello-fork', '2.0.0', '[aelix.extensions]\nhello = aelix_hello_fork:setup\n');
      expect(await run({ action: 'terminal_remove', name: 'hello' })).toMatchObject({
        phase: 'failed',
        code: 'AMBIGUOUS_NAME',
      });
      expect(nativeCalls()).toEqual([]);
    });

    it('refuses when an .egg-info copy the change read misses could be what native takes', async () => {
      const info = path.join(site, 'aelix_hello_egg-1.0.0.egg-info');
      await write(path.join(info, 'PKG-INFO'), 'Metadata-Version: 2.1\nName: aelix-hello-egg\nVersion: 1.0.0\n');
      await write(path.join(info, 'entry_points.txt'), '[aelix.extensions]\nhello = aelix_hello_egg:setup\n');
      expect(await run({ action: 'terminal_remove', name: 'hello' })).toMatchObject({
        phase: 'failed',
        code: 'AMBIGUOUS_NAME',
      });
      expect(nativeCalls()).toEqual([]);
    });
  });

  describe('turning off and on', () => {
    /** The key a reply gives a native row, read through the state. */
    const keyOf = async (label: string): Promise<string> => {
      const state = await run({ action: 'terminal_state' });
      const key = state.terminal?.selections?.find((row) => row.label === label)?.key;
      if (!key) throw new Error(`no row ${label}`);
      return key;
    };

    it('turns an extension off in the global scope and confirms it in the list after', async () => {
      cli.rows[0].key = `installed:${site}/hello`;
      const key = await keyOf('hello');
      // Native keys can hold paths: replies carry a keyed hash instead.
      expect(key).toMatch(/^[0-9a-f]{32}$/);
      const state = await run({ action: 'terminal_set_enabled', key, enabled: false });
      expect(state.phase).toBe('completed');
      expect(state.terminal?.selections).toEqual([
        { key, label: 'hello', identities: [], on: false, inForce: true, refusal: null, problem: null },
      ]);
      expect(state.terminal?.selectionSave).toEqual({
        answered: true,
        written: 1,
        changed: 1,
        mismatches: [],
        confirmed: true,
      });
      expect(JSON.stringify(state)).not.toContain(site);
      const call = cli.calls.findLast((entry) => nativeArgs(entry).includes('--mode'));
      expect(nativeArgs(call!)).toEqual(['--offline', '--mode', 'rpc', '--no-session']);
      expect(call?.env.AELIX_CODING_AGENT_DIR).toBe(path.join(home, '.aelix', 'agent'));
      expect(cli.rows[0].saved).toBe(false);
    });

    it('passes over output that is not the answer awaited, any JSON value included', async () => {
      cli.noise = ['null', '[]', '"text"', '42', '{"id":"studio-terminal-selections-set","success":true}', 'plain'];
      const key = await keyOf('hello');
      const state = await run({ action: 'terminal_set_enabled', key, enabled: false });
      expect(state).toMatchObject({ phase: 'completed', terminal: { selectionSave: { confirmed: true } } });
    });

    it('says when a change was answered but not seen in the list after it, or the list never came', async () => {
      const key = await keyOf('hello');
      cli.setIgnored = true;
      expect(await run({ action: 'terminal_set_enabled', key, enabled: false })).toMatchObject({
        phase: 'failed',
        code: 'SELECTION_NOT_CONFIRMED',
        terminal: { selectionSave: { answered: true, confirmed: false } },
      });
      cli.setIgnored = false;
      cli.exitAfterSet = true;
      expect(await run({ action: 'terminal_set_enabled', key, enabled: false })).toMatchObject({
        phase: 'failed',
        code: 'SELECTION_NOT_CONFIRMED',
        terminal: { selectionSave: { answered: true, confirmed: false } },
      });
    });

    it('says why native refuses a row, a row that is gone, and a CLI without selections', async () => {
      const key = await keyOf('hello');
      cli.rows[0].refusal = 'built-in: stays on';
      expect(await run({ action: 'terminal_set_enabled', key, enabled: false })).toMatchObject({
        phase: 'failed',
        code: 'SELECTION_REFUSED',
        detail: ['built-in: stays on'],
      });
      expect(await run({ action: 'terminal_set_enabled', key: 'ext:hello', enabled: false })).toMatchObject({
        phase: 'failed',
        code: 'NOT_FOUND',
      });
      cli.noSelections = true;
      expect(await run({ action: 'terminal_state' })).toMatchObject({
        phase: 'failed',
        code: 'SELECTIONS_UNSUPPORTED',
      });
    });

    it('masks credentials and the home in native rows and errors, before any cut', async () => {
      cli.rows[0].label = 'hello https://ops:s3cret@pkgs.example/x';
      cli.rows[0].refusal = `see ${home}/notes`;
      const state = await run({ action: 'terminal_state' });
      const row = state.terminal?.selections?.[0];
      expect(row?.label).not.toContain('s3cret');
      expect(row?.refusal).toBe('see ~/notes');
      cli.noSelections = true;
      cli.listError = `${'x'.repeat(490)} https://ops:s3cret@pkgs.example/simple and more`;
      const failed = await run({ action: 'terminal_state' });
      expect(JSON.stringify(failed)).not.toContain('s3cret');
    });
  });

  it('frees the change slot when the start fails after the settings were read', async () => {
    const id = await environmentId();
    layoutCalls.count = 0;
    layoutCalls.failAt = 2;
    expect(await start({ action: 'terminal_state' }, id)).toMatchObject({ ok: false, code: 'INTERNAL' });
    layoutCalls.failAt = 0;
    expect((await run({ action: 'terminal_state' }, id)).phase).toBe('completed');
  });

  it('puts an absolute uv first on PATH, with uv kept from its configuration, where there is no pip', async () => {
    await rm(path.join(site, 'pip'), { recursive: true });
    const uv = path.join(home, '.local', 'bin', 'uv');
    await write(uv, '#!/bin/sh\n');
    await chmod(uv, 0o755);
    const wheel = await writeWheel(path.join(scratch, 'wheels'), { name: 'aelix-uv', version: '1.0.0', entry: 'uvx' });
    await run({ action: 'terminal_install', source: { kind: 'file', path: wheel } });
    const env = callOf('install')?.env ?? {};
    expect(env.PATH?.split(':')[0]).toBe(path.dirname(uv));
    expect(env).toMatchObject({ UV_NO_CONFIG: '1', UV_OFFLINE: '1', UV_NO_INDEX: '1', UV_PYTHON_DOWNLOADS: 'never' });
    // A file URL with commas escaped: uv splits the list on commas, and the path has a space.
    expect(env.UV_FIND_LINKS?.startsWith('file:///')).toBe(true);
    expect(env.UV_FIND_LINKS).not.toMatch(/[ ,]/);
    expect(env.UV_CONSTRAINT).toMatch(/cli-constraints\.txt$/);
  });
});
