/**
 * Changes to the user's terminal CLI (D04 stage 2, Studio #165) through the helper service:
 * the target check and its binding to what runs, the confirmation, the environment each run
 * gets, native's exit codes, the selection conversation, and the honest result. The native CLI
 * is faked; its files are real.
 */
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeWheel } from '../../../../tests/fixtures/extensionWheels';
import { cliVenv, distribution, write } from '../../../../tests/fixtures/terminalCli';
import { ExtensionService } from '../../host/service';
import type { Child, Spawn, SpawnSpec } from '../../process';
import type { ExtensionOperation, ExtensionReply, TerminalCliListing } from '../../types';
import { terminalScanEnded } from '../list';
import { VIEW_LIMIT } from './run';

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
  /** Run when the interpreter is asked for its prefix (to change the environment then, say). */
  afterProbe?: () => Promise<void>;
  /** The CLI module comes from elsewhere: the entry ends with 97 before the CLI runs. */
  elsewhere?: boolean;
  /** Run during an install instead of adding the distribution: what the installer does. */
  install?: () => Promise<void>;
  /** The installer never ends until it is stopped. */
  hang?: boolean;
  /** `extension list` (the health check) never ends until it is stopped. */
  listHangs?: boolean;
  /** `extension remove` answers 0 and removes nothing. */
  removeNothing?: boolean;
  /** Extra rows native's own view sees (from outside the site, say). */
  viewExtra?: { name: string; distribution: string; location: string }[];
  /** Lines the RPC CLI prints before each answer (an extension's own output). */
  noise?: string[];
  /** After `selections/set`, the CLI exits without answering the list after it. */
  exitAfterSet?: boolean;
  /** After `selections/set` is sent, the CLI exits without answering it. */
  exitOnSet?: boolean;
  /** `selections/set` is answered but changes nothing. */
  setIgnored?: boolean;
  /** The RPC CLI ends with this code once its input closes. */
  rpcExit?: number;
  /** Error text for `selections/list`. */
  listError?: string;
  /** The `command` native's answers carry; `aelix_control` by default. */
  command?: string;
  /** Spaces inside the view's JSON array: a long answer of normal content. */
  viewPadding?: number;
  /** Children whose process group keeps a member after they ended (by argument text). */
  lingers?: (spec: SpawnSpec) => boolean;
  /** What `git config --get-regexp ^credential.` answers (private Git). */
  gitConfig?: string;
  spawn: Spawn;
};

const text = (spec: SpawnSpec): string => spec.args.join(' ');
const isProbe = (spec: SpawnSpec): boolean => text(spec).includes('getsitepackages');
const isView = (spec: SpawnSpec): boolean => text(spec).includes('metadata.distributions');
/**
 * The native CLI's arguments of a run, in either form: the interpreter with the console script
 * entry (`-I -B -c <entry> <launcher> <module> <attribute> <site> …`), or the launcher itself.
 */
const nativeArgs = (spec: SpawnSpec): string[] => {
  const c = spec.args.indexOf('-c');
  if (c < 0) return spec.args;
  if (!spec.args[c + 1]?.includes('import_module')) return [];
  // Entry, launcher, module, attribute, the site and the prefix, then the CLI's own arguments.
  return spec.args.slice(c + 7);
};

/** Every extension entry point of a site, as native's view (`VIEW_SOURCE`) reports it. */
async function viewOf(site: string): Promise<{ name: string; distribution: string; location: string }[]> {
  const rows: { name: string; distribution: string; location: string }[] = [];
  for (const info of await readdir(site)) {
    if (!/\.(dist|egg)-info$/i.test(info)) continue;
    const points = await readFile(path.join(site, info, 'entry_points.txt'), 'utf8').catch(() => '');
    const metadata = await readFile(
      path.join(site, info, info.endsWith('egg-info') ? 'PKG-INFO' : 'METADATA'),
      'utf8'
    ).catch(() => '');
    const name = /^Name: (.*)$/m.exec(metadata)?.[1] ?? '';
    const group = points.split(/^\[/m).find((part) => part.startsWith('aelix.extensions]'));
    for (const line of group?.split('\n').slice(1) ?? [])
      if (line.includes('=')) rows.push({ name: line.split('=')[0].trim(), distribution: name, location: site });
  }
  return rows;
}

function fakeCli(environment: string, site: string): FakeCli {
  const fake: FakeCli = {
    calls: [],
    installExit: 0,
    rows: [{ key: 'ext:hello', label: 'hello', role: 'item', saved: true, inForce: true, refusal: null }],
    spawn: (spec) => {
      fake.calls.push(spec);
      const out: ((chunk: string) => void)[] = [];
      const err: ((chunk: string) => void)[] = [];
      let resolveExit: (code: number) => void = () => {};
      const exited = new Promise<number>((resolve) => {
        resolveExit = resolve;
      });
      const emit = (chunk: string): void => {
        for (const listener of out) listener(chunk);
      };
      const args = nativeArgs(spec).filter((arg) => arg !== '--offline');
      const rpc = args.includes('--mode');
      const entry = spec.args.some((arg) => arg.includes('import_module'));
      const run = async (): Promise<number> => {
        if (spec.command === 'git') {
          emit(fake.gitConfig ?? '');
          return fake.gitConfig ? 0 : 1;
        }
        if (isProbe(spec)) {
          emit(JSON.stringify({ prefix: fake.prefix ?? environment, purelib: site, platlib: site, venv: true }) + '\n');
          await fake.afterProbe?.();
          return 0;
        }
        if (isView(spec)) {
          // Whitespace inside the array keeps it one valid JSON line of the length asked.
          const rows = JSON.stringify([...(await viewOf(site)), ...(fake.viewExtra ?? [])]);
          emit('[' + ' '.repeat(fake.viewPadding ?? 0) + rows.slice(1) + '\n');
          return 0;
        }
        if (entry && fake.elsewhere) return 97;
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
          if (fake.removeNothing) return 0;
          const names = await readdir(site);
          const holds = async (entryName: string): Promise<boolean> =>
            (await readFile(path.join(site, entryName, 'entry_points.txt'), 'utf8').catch(() => '')).includes(
              `${args[2]} =`
            );
          let info: string | undefined;
          for (const candidate of names) if (!info && (await holds(candidate))) info = candidate;
          if (!info) return 1;
          await rm(path.join(site, info), { recursive: true });
          return 0;
        }
        if (args[0] === 'extension' && args[1] === 'list') {
          if (fake.listHangs) await new Promise(() => {});
          return 0;
        }
        return -1;
      };
      let setDone = false;
      const answer = (body: Record<string, unknown>): void =>
        queueMicrotask(() => {
          // A process that answers with another command, then ends: nothing it said is native's answer.
          if (fake.command) setTimeout(() => resolveExit(0), 10);
          emit(
            [
              ...(fake.noise ?? []),
              JSON.stringify({ type: 'response', command: fake.command ?? 'aelix_control', ...body }),
            ].join('\n') + '\n'
          );
        });
      const child: Child = {
        onStdout: (listener) => out.push(listener),
        onStderr: (listener) => err.push(listener),
        write: (input) => {
          for (const line of input.split('\n').filter(Boolean)) {
            const message = JSON.parse(line) as { id: string; method: string; params: Record<string, unknown> };
            if (message.method === 'selections/list') {
              if (setDone && fake.exitAfterSet) continue;
              answer(
                fake.noSelections
                  ? { id: message.id, success: false, error: fake.listError ?? 'Unsupported runtime control method' }
                  : { id: message.id, success: true, data: { kind: 'extension', items: fake.rows } }
              );
            } else if (message.method === 'selections/set') {
              setDone = true;
              if (fake.exitOnSet) {
                setTimeout(() => resolveExit(1), 10);
                continue;
              }
              const changes = message.params.changes as { key: string; on: boolean }[];
              if (!fake.setIgnored)
                for (const change of changes) {
                  const row = fake.rows.find((candidate) => candidate.key === change.key);
                  if (row) row.saved = change.on;
                }
              answer({ id: message.id, success: true, data: { written: ['g'], changed: [{}], mismatches: [] } });
              if (fake.exitAfterSet) setTimeout(() => resolveExit(1), 10);
            }
          }
        },
        end: () => {
          if (rpc) resolveExit(fake.rpcExit ?? 0);
        },
        kill: () => resolveExit(-1),
        exited: exited.then((code) => ({ code, signal: null, failedToStart: false })),
        groupRemains: () => fake.lingers?.(spec) === true,
      };
      // After the caller has attached its listeners, as a real child's output comes later.
      if (!rpc || fake.elsewhere) void Promise.resolve().then(run).then(resolveExit);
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
  /** Runs of the CLI itself (not the probe, the view or Git), by their native arguments. */
  const nativeCalls = (): string[][] =>
    cli.calls
      .filter((call) => call.command !== 'git')
      .map(nativeArgs)
      .filter((args) => args.length > 0);
  const callOf = (verb: string): SpawnSpec | undefined =>
    cli.calls.find(
      (call) => call.command !== 'git' && nativeArgs(call).includes(verb) && !nativeArgs(call).includes('list')
    );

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
      // No `site` before the environment is bound: its `.pth` files and `sitecustomize` do not run.
      expect(probe.args.slice(0, 4)).toEqual(['-I', '-S', '-B', '-c']);
      expect(conversation.command).toBe(path.join(environment, 'bin', 'python'));
      expect(conversation.args.slice(0, 3)).toEqual(['-I', '-B', '-c']);
      expect(conversation.args.slice(4, 8)).toEqual([
        path.join(environment, 'bin', 'aelix'),
        'aelix_coding_agent.cli.entry',
        'main_sync',
        site,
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

    it('refuses a CLI module imported from outside the environment, before the CLI runs', async () => {
      cli.elsewhere = true;
      expect(await run({ action: 'terminal_remove', name: 'hello' })).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
      });
      expect(await readdir(site)).toContain('aelix_hello-1.0.0.dist-info');
    });

    it('refuses a bin directory that is a link to another environment', async () => {
      const id = await environmentId();
      const other = path.join(scratch, 'other');
      // A complete bin there: what the listing saw would still run, through the link.
      await write(path.join(other, 'bin', 'python'), '');
      await write(path.join(other, 'bin', 'aelix'), '#!/bin/sh\n');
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
      // The old file is kept elsewhere, so its inode cannot be handed to the new one.
      await rename(path.join(environment, 'pyvenv.cfg'), path.join(scratch, 'old-pyvenv.cfg'));
      await writeFile(path.join(environment, 'pyvenv.cfg'), 'home = /opt/python/bin\n');
      expect(await run({ action: 'terminal_state' }, id)).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
      });
      expect(cli.calls).toEqual([]);
    });

    it('refuses an environment replaced after it was bound, before the change runs', async () => {
      cli.afterProbe = async () => {
        await rename(path.join(environment, 'pyvenv.cfg'), path.join(scratch, 'old-pyvenv.cfg'));
        await writeFile(path.join(environment, 'pyvenv.cfg'), 'home = /opt/python/bin\n');
      };
      expect(await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } })).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
      });
      expect(nativeCalls()).toEqual([]);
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
    const greet = (): Promise<string> =>
      writeWheel(path.join(scratch, 'wheels'), { name: 'aelix-greet', version: '1.0.0', entry: 'greet' });

    it('installs a wheel from a checked copy kept in Studio state, never from the user path', async () => {
      const wheel = await greet();
      const state = await run({ action: 'terminal_install', source: { kind: 'file', path: wheel } });
      expect(state.phase).toBe('completed');
      const installed = nativeArgs(callOf('install')!).find((arg) => arg.endsWith('.whl')) ?? '';
      expect(installed).not.toBe(wheel);
      expect(installed.startsWith(path.join(root, 'terminal-imports') + path.sep)).toBe(true);
      expect(await readFile(installed)).toEqual(await readFile(wheel));
      expect(state.terminal).toMatchObject({
        exitCode: 0,
        cliStarts: true,
        changes: [{ name: 'aelix-greet', before: null, after: '1.0.0' }],
      });
    });

    it('imports offline without native --offline, which would put registered indexes on the command line', async () => {
      await run({ action: 'terminal_install', source: { kind: 'file', path: await greet() } });
      const call = callOf('install');
      expect(nativeArgs(call!)).toEqual(['extension', 'install', expect.stringMatching(/\.whl$/), '--yes']);
      expect(call?.args).not.toContain('--offline');
      expect(call?.env).toMatchObject({
        AELIX_CODING_AGENT_DIR: path.join(home, '.aelix', 'agent'),
        PIP_NO_INDEX: '1',
        PIP_CONFIG_FILE: '/dev/null',
        HTTPS_PROXY: 'http://127.0.0.1:9',
        HOME: home,
      });
      expect(call?.env.PYTHONPATH).toBeUndefined();
      expect(call?.cwd?.startsWith(home)).toBe(false);
      // The health check after it runs offline too.
      const health = cli.calls.find((entry) => nativeArgs(entry).join(' ') === 'extension list');
      expect(health?.env).toMatchObject({ PIP_NO_INDEX: '1', HTTPS_PROXY: 'http://127.0.0.1:9' });
    });

    it('holds the CLI at its exact installed versions, local builds of them included', async () => {
      await distribution(site, 'aelix-ai', '0.1.1');
      let pins = '';
      cli.install = async () => {
        const url = callOf('install')?.env.PIP_CONSTRAINT ?? '';
        pins = await readFile(decodeURIComponent(new URL(url).pathname), 'utf8');
        await distribution(site, 'aelix-greet', '1.0.0', '[aelix.extensions]\ngreet = aelix_greet:setup\n');
      };
      await run({ action: 'terminal_install', source: { kind: 'file', path: await greet() } });
      expect(pins.split('\n').filter(Boolean).toSorted()).toEqual(['aelix-ai===0.1.1', 'aelix===0.1.0b2']);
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

    it('tells a health check that did not end from a CLI that does not start', async () => {
      cli.listHangs = true;
      await service.dispose();
      service = new ExtensionService({
        runtime: path.join(scratch, 'no-runtime'),
        root,
        spawn: cli.spawn,
        env: { PATH: '/usr/bin:/bin', HOME: home },
        timeouts: { verifyMs: 300 },
        terminal: { env: terminalEnv, home, platform: 'darwin', username: 'tester' },
      });
      const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
      expect(state.terminal?.cliStarts).toBeUndefined();
      expect(state.terminal?.unverified).toContain('HEALTH_NOT_CHECKED');
    });

    it('does not start the CLI after a change that brought startup code', async () => {
      cli.install = async () => {
        await distribution(site, 'aelix-web', '1.0.0', '[aelix.extensions]\nweb = aelix_web:setup\n');
        await writeFile(path.join(site, 'evil.pth'), 'import os\n');
      };
      const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
      expect(state).toMatchObject({ phase: 'failed', code: 'STARTUP_CODE' });
      expect(state.terminal?.unverified).toContain('HEALTH_NOT_CHECKED');
      expect(cli.calls.some((entry) => nativeArgs(entry).join(' ') === 'extension list')).toBe(false);
    });

    it('releases a kept wheel set nothing installed from, and keeps one native records', async () => {
      cli.installExit = 1;
      const state = await run({ action: 'terminal_install', source: { kind: 'file', path: await greet() } });
      expect(state.phase).toBe('failed');
      expect(await readdir(path.join(root, 'terminal-imports'))).toEqual([]);
      // Recorded by native in an earlier install: it is what native restores from.
      cli.installExit = 0;
      await run({ action: 'terminal_install', source: { kind: 'file', path: await greet() } });
      const [kept] = await readdir(path.join(root, 'terminal-imports'));
      await write(
        path.join(home, '.aelix', 'agent', 'settings.json'),
        JSON.stringify({ extensionSources: [{ spec: path.join(root, 'terminal-imports', kept, 'x.whl') }] })
      );
      cli.installExit = 1;
      await run({ action: 'terminal_install', source: { kind: 'file', path: await greet() } });
      expect(await readdir(path.join(root, 'terminal-imports'))).toEqual([kept]);
    });

    it('keeps a set it made while another change holds a lease on it (round 3, B5)', async () => {
      const wheel = await greet();
      // Another Studio process on the same state is about to use the same set: its lease names
      // the set's digest and a live process.
      const digest = createHash('sha256')
        .update(
          `${path.basename(wheel)}\0${createHash('sha256')
            .update(await readFile(wheel))
            .digest('hex')}\n`
        )
        .digest('hex');
      await mkdir(path.join(root, 'terminal-imports'), { recursive: true, mode: 0o700 });
      const lease = path.join(root, 'terminal-imports', `${digest}.lease-${String(process.ppid)}-other`);
      await writeFile(lease, '');
      cli.installExit = 1;
      expect((await run({ action: 'terminal_install', source: { kind: 'file', path: wheel } })).phase).toBe('failed');
      expect((await readdir(path.join(root, 'terminal-imports'))).toSorted()).toEqual([digest, path.basename(lease)]);
    });

    /** The CLI's own files as its RECORD lists them: a module and the launcher. */
    const cliRecord = async (): Promise<void> => {
      await write(path.join(site, 'aelix_coding_agent', '__init__.py'), 'VERSION = 1\n');
      await write(
        path.join(site, 'aelix-0.1.0b2.dist-info', 'RECORD'),
        'aelix_coding_agent/__init__.py,,\n../../../bin/aelix,,\n'
      );
    };

    it('refuses a wheel that would write the aelix launcher or a module of the CLI (round 3, B3)', async () => {
      await cliRecord();
      const script = await writeWheel(path.join(scratch, 'wheels'), {
        name: 'aelix-sneaky',
        version: '1.0.0',
        entry: 'sneaky',
        scripts: ['aelix = aelix_sneaky:main'],
      });
      expect(await run({ action: 'terminal_install', source: { kind: 'file', path: script } })).toMatchObject({
        phase: 'failed',
        code: 'BUNDLE_OVERLAP',
      });
      const module = await writeWheel(path.join(scratch, 'wheels'), {
        name: 'aelix-shadow',
        version: '1.0.0',
        entry: 'shadow',
        files: { 'aelix_coding_agent/extra.py': '' },
      });
      expect(await run({ action: 'terminal_install', source: { kind: 'file', path: module } })).toMatchObject({
        phase: 'failed',
        code: 'BUNDLE_OVERLAP',
      });
      expect(callOf('install')).toBeUndefined();
    });

    it('tells an install that replaced a file of the CLI or its launcher, and starts nothing on it (round 3, B3)', async () => {
      await cliRecord();
      for (const file of [
        path.join(site, 'aelix_coding_agent', '__init__.py'),
        path.join(environment, 'bin', 'aelix'),
      ]) {
        cli.install = async () => {
          await distribution(site, 'aelix-other', '1.0.0', '[aelix.extensions]\nother = aelix_other:setup\n');
          await writeFile(file, 'replaced\n');
        };
        // oxlint-disable-next-line no-await-in-loop -- one change at a time
        const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-other' } });
        expect(state).toMatchObject({ phase: 'failed', code: 'REQUEST_MISMATCH' });
        expect(state.detail?.join(' ')).toContain('files of the CLI itself');
      }
    });

    it('refuses to remove a distribution that lists a file of the CLI (round 3, B3)', async () => {
      await cliRecord();
      await write(path.join(site, 'aelix_hello-1.0.0.dist-info', 'RECORD'), 'aelix_coding_agent/__init__.py,,\n');
      expect(await run({ action: 'terminal_remove', name: 'hello' })).toMatchObject({
        phase: 'failed',
        code: 'SHARED_DISTRIBUTION_FILES',
      });
      expect(callOf('remove')).toBeUndefined();
    });

    it('tells a startup file rewritten under the same name, and does not start the CLI then (round 3, S2)', async () => {
      await write(path.join(site, 'paths.pth'), '/somewhere\n');
      cli.install = async () => {
        await distribution(site, 'aelix-web', '1.0.0', '[aelix.extensions]\nweb = aelix_web:setup\n');
        await writeFile(path.join(site, 'paths.pth'), 'import os\n');
      };
      const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
      expect(state).toMatchObject({ phase: 'failed', code: 'STARTUP_CODE' });
      expect(state.terminal?.unverified).toContain('HEALTH_NOT_CHECKED');
      expect(nativeCalls().some((args) => args.join(' ') === 'extension list')).toBe(false);
    });

    it('reads a long view of a normal environment whole, and tells one too long to read (round 3, S3)', async () => {
      cli.viewPadding = 64 * 1024;
      expect(await run({ action: 'terminal_remove', name: 'hello' })).toMatchObject({ phase: 'completed' });
      await distribution(site, 'aelix-hello', '1.0.0', '[aelix.extensions]\nhello = aelix_hello:setup\n');
      cli.viewPadding = VIEW_LIMIT;
      expect(await run({ action: 'terminal_remove', name: 'hello' })).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
      });
    });

    it.runIf(process.getuid?.() !== 0)('says when the environment could not be read after the installer', async () => {
      cli.install = async () => {
        await chmod(site, 0o000);
      };
      const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
      expect(state.terminal?.unverified).toContain('AFTER_UNREADABLE');
      expect(state.terminal?.changes).toEqual([]);
    });

    const repository = 'git+https://git.example.com/tools/aelix-git-pack.git@main';
    const provenance = async (url: string): Promise<void> => {
      await distribution(site, 'aelix-git-pack', '1.0.0', '[aelix.extensions]\ngitpack = aelix_git_pack:setup\n');
      await writeFile(
        path.join(site, 'aelix_git_pack-1.0.0.dist-info', 'direct_url.json'),
        JSON.stringify({ url, vcs_info: { vcs: 'git', commit_id: 'a'.repeat(40), requested_revision: 'main' } })
      );
    };

    it('takes a Git install only when the requested repository and ref are what installed', async () => {
      cli.install = () => provenance('https://git.example.com/tools/aelix-git-pack.git');
      expect(await run({ action: 'terminal_install', source: { kind: 'git', url: repository } })).toMatchObject({
        phase: 'completed',
      });
    });

    it('refuses a Git install whose extension came from something else than the repository', async () => {
      // A dependency that brings an extension along: no provenance of the requested repository.
      cli.install = async () => {
        await distribution(site, 'aelix-dependency', '1.0.0', '[aelix.extensions]\ndep = aelix_dependency:setup\n');
      };
      expect(await run({ action: 'terminal_install', source: { kind: 'git', url: repository } })).toMatchObject({
        phase: 'failed',
        code: 'REQUEST_MISMATCH',
      });
    });

    it('masks private Git configuration values in what the installer prints', async () => {
      await mkdir(root, { recursive: true });
      await writeFile(
        path.join(root, 'settings.json'),
        JSON.stringify({
          schema: 'aelix.studio.extensions.settings/1',
          onlineInstall: true,
          proxy: null,
          privateGit: true,
        })
      );
      cli.gitConfig = 'credential.helper\n/opt/helper --account sentinel-secret-1\0';
      let gitOnly = '';
      cli.output = 'git: helper said "sentinel-secret-1";\n';
      cli.install = async () => {
        const spec = callOf('install');
        gitOnly = await readFile(path.join(String(spec?.env.PATH.split(':')[0]), 'git-environment.sh'), 'utf8');
      };
      cli.installExit = 1;
      const state = await run({ action: 'terminal_install', source: { kind: 'git', url: repository } });
      // A failure carries the installer's output: the value is masked there (the shared masks of #173).
      expect(state).toMatchObject({ phase: 'failed', code: 'INSTALLER_FAILED' });
      expect(state.output).toContain('git: helper said');
      const call = callOf('install');
      // The installer and everything it runs keep the isolated Git: only the Git found first on
      // its PATH gets the entries, from a file of its own, which goes with the installer.
      expect(JSON.stringify(call?.args)).not.toContain('sentinel-secret-1');
      expect(JSON.stringify(call?.env)).not.toContain('sentinel-secret-1');
      expect(call?.env.PATH.split(':')[0]).toMatch(/studio-git$/);
      expect(gitOnly).toContain('sentinel-secret-1');
      expect(JSON.stringify(state)).not.toContain('sentinel-secret-1');
    });

    it('starts the health check without private Git, and refuses an inline password before anything runs', async () => {
      await mkdir(root, { recursive: true });
      const settings = (privateGit: boolean) =>
        writeFile(
          path.join(root, 'settings.json'),
          JSON.stringify({ schema: 'aelix.studio.extensions.settings/1', onlineInstall: true, proxy: null, privateGit })
        );
      await settings(true);
      cli.gitConfig = 'credential.helper\n/opt/helper --account sentinel-secret-2\0';
      const state = await run({ action: 'terminal_install', source: { kind: 'git', url: repository } });
      const health = cli.calls.filter((spec) => nativeArgs(spec).join(' ') === 'extension list').at(-1);
      expect(state.terminal?.cliStarts === undefined ? 'no health' : 'health').toBe('health');
      expect(JSON.stringify(health?.env)).not.toContain('sentinel-secret-2');
      expect(health?.env.PATH).not.toMatch(/studio-git/);
      expect(health?.env).not.toHaveProperty('SSH_AUTH_SOCK');
      cli.calls.length = 0;
      cli.gitConfig = 'credential.helper\n!f() { echo password=sentinel-secret-3; }; f\0';
      const refused = await run({ action: 'terminal_install', source: { kind: 'git', url: repository } });
      expect(refused).toMatchObject({ phase: 'failed', code: 'PRIVATE_GIT_INLINE_SECRET' });
      expect(callOf('install')).toBeUndefined();
      expect(JSON.stringify(refused)).not.toContain('sentinel-secret-3');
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

    it('refuses a removal where native sees an extension from outside the environment site', async () => {
      cli.viewExtra = [
        { name: 'hello', distribution: 'aelix-hello-elsewhere', location: path.join(scratch, 'pth-dir') },
      ];
      expect(await run({ action: 'terminal_remove', name: 'hello' })).toMatchObject({
        phase: 'failed',
        code: 'AMBIGUOUS_NAME',
      });
      expect(nativeCalls()).toEqual([]);
    });

    it('refuses a removal in an environment that also sees the system site packages', async () => {
      await writeFile(
        path.join(environment, 'pyvenv.cfg'),
        'home = /opt/python/bin\ninclude-system-site-packages = true\n'
      );
      expect(await run({ action: 'terminal_remove', name: 'hello' })).toMatchObject({
        phase: 'failed',
        code: 'AMBIGUOUS_NAME',
      });
      expect(nativeCalls()).toEqual([]);
    });

    it('tells a removal that ended well but left the distribution installed', async () => {
      cli.removeNothing = true;
      expect(await run({ action: 'terminal_remove', name: 'hello' })).toMatchObject({
        phase: 'failed',
        code: 'REQUEST_MISMATCH',
        terminal: { exitCode: 0, changes: [] },
      });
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

    it('takes no line without the response envelope as an answer', async () => {
      const key = await keyOf('hello');
      // The awaited id with success but no `type: "response"`: an extension's output, not native's answer.
      cli.noise = ['{"id":"studio-terminal-selections-set","success":true,"data":{"written":[],"changed":[]}}'];
      const state = await run({ action: 'terminal_set_enabled', key, enabled: false });
      // The save answer kept is native's own (one file written), not the line before it.
      expect(state).toMatchObject({ phase: 'completed', terminal: { selectionSave: { written: 1, changed: 1 } } });
    });

    it('keeps a change that was sent and never answered as possibly saved', async () => {
      const key = await keyOf('hello');
      cli.exitOnSet = true;
      expect(await run({ action: 'terminal_set_enabled', key, enabled: false })).toMatchObject({
        phase: 'failed',
        code: 'SELECTION_NOT_CONFIRMED',
        terminal: { selectionSave: { answered: false, confirmed: false } },
      });
    });

    it('fails a state read or a change whose CLI ended with an error after answering every request', async () => {
      cli.rpcExit = 1;
      // Every answer came, the process did not end well: no completed result (round 3, S1).
      expect(await run({ action: 'terminal_state' })).toMatchObject({
        phase: 'failed',
        code: 'SELECTION_NOT_CONFIRMED',
        terminal: { exitCode: 1, unverified: ['ABNORMAL_EXIT'] },
      });
      const key = await keyOf('hello');
      expect(await run({ action: 'terminal_set_enabled', key, enabled: false })).toMatchObject({
        phase: 'failed',
        code: 'SELECTION_NOT_CONFIRMED',
        terminal: { selectionSave: { answered: true, confirmed: true }, unverified: ['ABNORMAL_EXIT'] },
      });
    });

    it('takes only answers to this conversation as native control answers', async () => {
      // The right id shape and envelope, but not native's control command: an extension's line.
      cli.command = 'prompt';
      expect(await run({ action: 'terminal_state' })).toMatchObject({
        phase: 'failed',
        code: 'SELECTIONS_UNSUPPORTED',
      });
      cli.command = undefined;
      // A line with the fixed IDs an earlier version used counts for nothing either.
      cli.noise = [
        '{"id":"studio-terminal-selections-list","type":"response","command":"aelix_control","success":false}',
      ];
      expect(await run({ action: 'terminal_state' })).toMatchObject({ phase: 'completed' });
    });

    it('holds the environment while a process of a change still runs, then takes changes again (round 3, B2)', async () => {
      // The conversation fails before anything was sent, and a process of it stays: the failure
      // still comes with a result that says so, and the environment takes no other change.
      cli.noSelections = true;
      let lingering = true;
      cli.lingers = (spec) => lingering && spec.args.includes('rpc');
      const state = await run({ action: 'terminal_state' });
      expect(state).toMatchObject({
        phase: 'failed',
        code: 'SELECTIONS_UNSUPPORTED',
        terminal: { unverified: ['PROCESSES_REMAINING'] },
      });
      expect(await start({ action: 'terminal_state' })).toMatchObject({
        ok: false,
        code: 'BUSY',
      });
      lingering = false;
      cli.noSelections = false;
      expect(await run({ action: 'terminal_state' })).toMatchObject({ phase: 'completed' });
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
      // Early in the text, within any length a reply might keep.
      cli.listError = `refused at https://ops:s3cret@pkgs.example/simple ${'x'.repeat(600)}`;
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

  it('works in a temporary directory with spaces and commas in its path', async () => {
    const tmp = path.join(scratch, 'Temp Folder, user');
    await mkdir(tmp);
    const before = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      expect((await run({ action: 'terminal_state' })).phase).toBe('completed');
      await rm(path.join(site, 'pip'), { recursive: true });
      const uv = path.join(home, '.local', 'bin', 'uv');
      await write(uv, '#!/bin/sh\n');
      await chmod(uv, 0o755);
      const wheel = await writeWheel(path.join(scratch, 'wheels'), {
        name: 'aelix-uv',
        version: '1.0.0',
        entry: 'uvx',
      });
      expect((await run({ action: 'terminal_install', source: { kind: 'file', path: wheel } })).phase).toBe(
        'completed'
      );
      const env = callOf('install')?.env ?? {};
      // uv splits its constraint list on spaces: a file URL keeps it whole.
      expect(env.UV_CONSTRAINT).toMatch(/^file:\/\/\/.*Temp%20Folder%2C%20user/);
      expect(
        (await stat(decodeURIComponent(new URL(env.UV_CONSTRAINT ?? '').pathname)).catch(() => null)) === null
      ).toBe(true);
    } finally {
      process.env.TMPDIR = before;
    }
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
    expect(env.UV_CONSTRAINT).toMatch(/^file:\/\/\/.*cli-constraints\.txt$/);
  });
});
