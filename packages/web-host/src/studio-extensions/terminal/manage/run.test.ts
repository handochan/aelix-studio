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
import { spawnChild, type Child, type ChildExit, type Spawn, type SpawnSpec } from '../../process';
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

/** `rm` of a path that holds this text fails (a staging copy that cannot be removed, say). */
const failing = vi.hoisted(() => ({ rm: undefined as string | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (failing.rm && String(args[0]).includes(failing.rm)) throw new Error('EPERM: rm');
      return actual.rm(...args);
    },
  };
});

type Row = { key: string; label: string; role: string; saved: boolean; inForce: boolean; refusal: string | null };

/** A fake terminal `aelix`: installs and removes distributions in its site, answers control-v1. */
type FakeCli = {
  calls: SpawnSpec[];
  /** The IDs of the control requests it was sent. */
  asked: string[];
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
  /** Run once `extension remove` removed the distribution (what native does to its records). */
  removed?: () => Promise<void>;
  /** The distributions the installer says it would write, besides the wheel it is given. */
  names: string[];
  /** pip keeps an installed distribution of the same version even when told to replace it. */
  pipKeeps?: boolean;
  /** Native's settings file, to record an install in as native does. */
  records?: string;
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
  /** The RPC CLI ends with this code (null: a signal) once its input closes. */
  rpcExit?: number | null;
  /** Writing the list request after `selections/set` fails, as to a pipe that broke. */
  writeFailsAfterSet?: boolean;
  /** What a run that is stopped ends with (-1 by default). */
  stopExit?: number;
  /** Starting this run fails with an error that is no failure of the change (by its spec). */
  spawnFails?: (spec: SpawnSpec) => boolean;
  /** Error text for `selections/list`. */
  listError?: string;
  /** The `command` native's answers carry; `aelix_control` by default. */
  command?: string;
  /** Spaces inside the view's JSON array: a long answer of normal content. */
  viewPadding?: number;
  /** Children of which something still runs after they ended, by their spec. */
  lingers?: (spec: SpawnSpec) => boolean;
  /** Children that end while something else keeps their output open, by their spec. */
  outputHeld?: (spec: SpawnSpec) => boolean;
  /** Run when native's view is asked for (between the binding and the change). */
  afterView?: () => Promise<void>;
  /** What the health check throws, as an error nobody expects. */
  healthFails?: boolean;
  spawn: Spawn;
};

const text = (spec: SpawnSpec): string => spec.args.join(' ');
const isProbe = (spec: SpawnSpec): boolean => text(spec).includes('getsitepackages');
const isView = (spec: SpawnSpec): boolean => text(spec).includes('metadata.distributions');
/** The question what an install would write, asked of the installer itself. */
const isPlan = (spec: SpawnSpec): boolean => spec.args.includes('--dry-run');
/**
 * The native CLI's arguments of a run, in either form: the interpreter with the console script
 * entry (`-I -B -c <entry> <launcher> <module> <attribute> <site> …`), or the launcher itself.
 */
const nativeArgs = (spec: SpawnSpec): string[] => {
  if (isPlan(spec)) return [];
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

/** Where a variable that holds a `file://` address points. */
const placeIn = (value: string | undefined): string => decodeURIComponent(new URL(value ?? '').pathname);

const sha256 = async (file: string): Promise<string> =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex');

/**
 * The answer to a dry run, as pip reports it and as uv prints it: the wheel given, which pip
 * leaves out when that version is installed, and what is in `names`.
 */
async function plan(spec: SpawnSpec, names: string[], site: string, emit: (chunk: string) => void): Promise<number> {
  const pip = spec.args.includes('--report');
  // pip looks for itself first: exit code 95 says that there is none.
  if (pip && !(await readdir(site)).includes('pip')) return 95;
  const wheel = placeIn(spec.args.at(-1));
  const folder = placeIn(pip ? spec.env.PIP_FIND_LINKS : spec.env.UV_FIND_LINKS);
  const parts = (file: string): string[] => path.basename(file).split('-');
  const others = (await readdir(folder)).filter((file) => names.includes(parts(file)[0].replaceAll('_', '-')));
  if (!pip) {
    emit(` + ${parts(wheel)[0]} @ ${String(spec.args.at(-1))}\n`);
    for (const file of others) emit(` + ${parts(file)[0]}==${parts(file)[1]}\n`);
    return 0;
  }
  const there = (await readdir(site)).includes(`${parts(wheel)[0]}-${parts(wheel)[1]}.dist-info`);
  const install = [...(there ? [] : [wheel]), ...others.map((file) => path.join(folder, file))].map(async (file) => ({
    metadata: { name: parts(file)[0], version: parts(file)[1] },
    download_info: { url: `file://${file}`, archive_info: { hashes: { sha256: await sha256(file) } } },
  }));
  await writeFile(
    spec.args[spec.args.indexOf('--report') + 1],
    JSON.stringify({ install: await Promise.all(install) })
  );
  return 0;
}

/**
 * What pip leaves of a wheel: its hash is recorded, in RECORD too. An installed distribution of
 * the same version is kept, whatever the wheel holds, unless pip is told to replace it.
 */
async function installedWheel(site: string, name: string, wheel: string, replace: boolean): Promise<void> {
  const info = path.join(site, `${name}-1.0.0.dist-info`);
  if (!replace && (await readdir(site)).includes(path.basename(info))) return;
  await distribution(site, name, '1.0.0', `[aelix.extensions]\n${name} = ${name}:setup\n`);
  const hash = `sha256=${await sha256(wheel)}`;
  const record = { url: 'file:///tmp/aelix-verify-x/copy.whl', archive_info: { hash } };
  await writeFile(path.join(info, 'direct_url.json'), JSON.stringify(record));
  await writeFile(path.join(info, 'RECORD'), `${path.basename(info)}/direct_url.json,${hash},99\n`);
}

function fakeCli(environment: string, site: string): FakeCli {
  const fake: FakeCli = {
    calls: [],
    asked: [],
    names: [],
    installExit: 0,
    rows: [{ key: 'ext:hello', label: 'hello', role: 'item', saved: true, inForce: true, refusal: null }],
    spawn: (spec) => {
      if (fake.spawnFails?.(spec)) throw new Error(`EAGAIN at ${environment}`);
      if (fake.healthFails && nativeArgs(spec).join(' ') === 'extension list') throw new Error('nobody expects this');
      fake.calls.push(spec);
      const out: ((chunk: string) => void)[] = [];
      const err: ((chunk: string) => void)[] = [];
      let resolveExit: (code: number | null) => void = () => {};
      const exited = new Promise<number | null>((resolve) => {
        resolveExit = resolve;
      });
      const emit = (chunk: string): void => {
        for (const listener of out) listener(chunk);
      };
      const args = nativeArgs(spec).filter((arg) => arg !== '--offline');
      const rpc = args.includes('--mode');
      const entry = spec.args.some((arg) => arg.includes('import_module'));
      const run = async (): Promise<number> => {
        if (isProbe(spec)) {
          emit(JSON.stringify({ prefix: fake.prefix ?? environment, purelib: site, platlib: site, venv: true }) + '\n');
          await fake.afterProbe?.();
          return 0;
        }
        if (isView(spec)) {
          // Whitespace inside the array keeps it one valid JSON line of the length asked.
          const rows = JSON.stringify([...(await viewOf(site)), ...(fake.viewExtra ?? [])]);
          emit('[' + ' '.repeat(fake.viewPadding ?? 0) + rows.slice(1) + '\n');
          await fake.afterView?.();
          return 0;
        }
        if (isPlan(spec)) return plan(spec, fake.names, site, emit);
        if (entry && fake.elsewhere) return 97;
        if (args[0] === 'extension' && args[1] === 'install') {
          if (fake.output) emit(fake.output);
          const target = args[2];
          const name = target.endsWith('.whl') ? path.basename(target).split('-')[0] : target.split(/[=<>~!]/)[0];
          if (fake.install) await fake.install();
          else if (fake.installExit === 0 || fake.installExit === 3) {
            const forced = spec.env.PIP_FORCE_REINSTALL === '1' && !fake.pipKeeps;
            if (target.endsWith('.whl'))
              await installedWheel(site, name, target, forced || spec.env.UV_NO_CONFIG === '1');
            else await distribution(site, name, '1.0.0', `[aelix.extensions]\n${name} = ${name}:setup\n`);
            // Native records what it installed from, in place of its earlier record of that name.
            if (fake.records)
              await write(fake.records, JSON.stringify({ extensionSources: [{ kind: 'path', spec: target }] }));
          }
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
          await fake.removed?.();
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
            fake.asked.push(message.id);
            if (message.method === 'selections/list') {
              if (setDone && fake.writeFailsAfterSet) throw new Error('EPIPE');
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
          if (rpc) resolveExit(fake.rpcExit === undefined ? 0 : fake.rpcExit);
        },
        kill: () => resolveExit(fake.stopExit ?? -1),
        exited: fake.outputHeld?.(spec)
          ? new Promise(() => {})
          : exited.then((code) => ({ code, signal: code === null ? 'SIGSEGV' : null, failedToStart: false })),
        ownExit: exited.then((code): ChildExit => ({ code, signal: null, failedToStart: false })),
        leftovers: async () => {
          if (fake.outputHeld?.(spec)) return { processes: [] };
          return fake.lingers?.(spec) ? { processes: [{ pid: 4242, name: 'helper-of-tester' }] } : undefined;
        },
      };
      // After the caller has attached its listeners, as a real child's output comes later.
      if (!rpc || fake.elsewhere) void Promise.resolve().then(run).then(resolveExit);
      return child;
    },
  };
  return fake;
}

/** What the list shows of the extension that is there from the start. */
const HELLO = { distribution: 'aelix-hello', extensions: ['hello'] };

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
            ...HELLO,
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
    failing.rm = undefined;
    terminalEnv = { UV_TOOL_DIR: path.join(home, 'tools'), PATH: '/usr/bin:/bin' };
    cli = fakeCli(environment, site);
    service = make();
  });
  afterEach(async () => {
    failing.rm = undefined;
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
  /** Runs of the CLI itself (not the probe or the view), by their native arguments. */
  const nativeCalls = (): string[][] => cli.calls.map(nativeArgs).filter((args) => args.length > 0);
  const callOf = (verb: string): SpawnSpec | undefined =>
    cli.calls.find((call) => nativeArgs(call).includes(verb) && !nativeArgs(call).includes('list'));
  /** What the listing says holds the environment, if anything. */
  const heldBy = async () => {
    const reply = await service.request('window:1', { action: 'list_terminal' });
    if (reply.ok === false) throw new Error(reply.code);
    return (reply.data as TerminalCliListing).environments.find((entry) => entry.status === 'listed')?.heldBy;
  };
  /** The refusal of a change in an environment something an installer left still runs in. */
  const REFUSED = { phase: 'failed', code: 'TERMINAL_STILL_RUNNING' };
  const release = (command: Record<string, unknown>) =>
    service.request('window:1', { action: 'terminal_release', ...command });
  const healthChecks = (): number => nativeCalls().filter((args) => args.join(' ') === 'extension list').length;
  /** What Studio keeps of terminal imports now: wheel sets, and the leases on them. */
  const imports = async (): Promise<string[]> =>
    (await readdir(path.join(root, 'terminal-imports')).catch(() => [] as string[])).toSorted();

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
      expect(await run({ action: 'terminal_remove', ...HELLO })).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
      });
      expect(nativeCalls()).toEqual([]);
    });

    it('refuses a CLI module imported from outside the environment, before the CLI runs', async () => {
      cli.elsewhere = true;
      expect(await run({ action: 'terminal_remove', ...HELLO })).toMatchObject({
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

    /** Make `at` a link to `to`, moving away what was there. */
    const repoint = async (at: string, to: string): Promise<void> => {
      await rename(at, path.join(scratch, `was-${path.basename(at)}`));
      await symlink(to, at);
    };
    const replacements: Record<string, () => Promise<void>> = {
      'pyvenv.cfg edited in place': () => writeFile(path.join(environment, 'pyvenv.cfg'), 'home = /elsewhere/bin\n'),
      'an interpreter that now leads elsewhere': async () => {
        await write(path.join(scratch, 'other-python'), 'other');
        await repoint(path.join(environment, 'bin', 'python'), path.join(scratch, 'other-python'));
      },
      'a site directory that now leads elsewhere': async () => {
        const other = path.join(environment, 'lib', 'python3.12', 'other-site');
        await mkdir(other);
        await repoint(site, other);
      },
      'an agent directory that now leads into Studio state': async () => {
        const generation = path.join(root, 'generations', 'g00000001-abcd', 'agent');
        await mkdir(generation, { recursive: true });
        await rm(path.join(scratch, 'agent-link'));
        await symlink(generation, path.join(scratch, 'agent-link'));
      },
    };
    for (const [what, replace] of Object.entries(replacements))
      it(`runs nothing more after ${what} since the environment was bound (round 3, B1)`, async () => {
        await mkdir(path.join(scratch, 'agent'));
        await symlink(path.join(scratch, 'agent'), path.join(scratch, 'agent-link'));
        terminalEnv = { ...terminalEnv, AELIX_CODING_AGENT_DIR: path.join(scratch, 'agent-link') };
        await service.dispose();
        service = make();
        // pyvenv.cfg itself stays the same file: its device and inode tell nothing here.
        const cfg = await stat(path.join(environment, 'pyvenv.cfg'));
        cli.afterProbe = replace;
        const id = await environmentId();
        // The removal first asks the interpreter for native's own view: that does not run either.
        expect(await run({ action: 'terminal_remove', ...HELLO }, id)).toMatchObject({
          phase: 'failed',
          code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
        });
        expect(cli.calls.map(isProbe)).toEqual([true]);
        expect((await stat(path.join(environment, 'pyvenv.cfg'))).ino).toBe(cfg.ino);
      });

    it('runs no removal in a site directory that changed after native was asked what it sees there', async () => {
      cli.afterView = async () => {
        const other = path.join(environment, 'lib', 'python3.12', 'other-site');
        await mkdir(other);
        await repoint(site, other);
      };
      expect(await run({ action: 'terminal_remove', ...HELLO })).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
      });
      expect(nativeCalls()).toEqual([]);
    });

    it('starts no conversation in an environment that changed after it was bound', async () => {
      cli.afterProbe = () => writeFile(path.join(environment, 'pyvenv.cfg'), 'home = /elsewhere/bin\n');
      expect(await run({ action: 'terminal_state' })).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
      });
      expect(nativeCalls()).toEqual([]);
    });

    it('says that the environment cannot be used when its interpreter is no program any more', async () => {
      // As Node throws for such a file, instead of reporting it on the child.
      cli.spawn = ((spawn) => (spec: SpawnSpec) => {
        if (isProbe(spec)) throw Object.assign(new Error('spawn ENOEXEC'), { code: 'ENOEXEC', syscall: 'spawn' });
        return spawn(spec);
      })(cli.spawn);
      await service.dispose();
      service = make();
      expect(await run({ action: 'terminal_state' })).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
      });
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
      // Those the environment does not have are kept out: nothing is older than `0.dev0`.
      expect(pins.split('\n').filter(Boolean).toSorted()).toEqual([
        'aelix-agent-core<0.dev0',
        'aelix-ai===0.1.1',
        'aelix-coding-agent<0.dev0',
        'aelix===0.1.0b2',
      ]);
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
      // Judged by the aelix there, and told so: Studio's own version has nothing to do with it.
      const newer = await writeWheel(directory, { name: 'aelix-newer', version: '1.0.0', requires: ['aelix>=9'] });
      expect(await run({ action: 'terminal_install', source: { kind: 'file', path: newer } })).toMatchObject({
        phase: 'failed',
        code: 'BUNDLE_VERSION_CONFLICT',
        detail: ['aelix_newer-1.0.0-py3-none-any.whl: requires aelix>=9; that aelix ships aelix 0.1.0b2'],
      });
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

    it('gives the proxy to the installer alone, not to the check after it', async () => {
      await mkdir(root, { recursive: true });
      await writeFile(
        path.join(root, 'settings.json'),
        JSON.stringify({
          schema: 'aelix.studio.extensions.settings/1',
          onlineInstall: true,
          proxy: 'http://proxy.corp.example:3128',
          privateGit: false,
        })
      );
      expect((await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } })).phase).toBe(
        'completed'
      );
      const health = cli.calls.find((spec) => nativeArgs(spec).join(' ') === 'extension list');
      expect(JSON.stringify(callOf('install')?.env)).toContain('proxy.corp.example');
      expect(JSON.stringify(health?.env)).not.toContain('proxy.corp.example');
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

    it.each([
      ['names it', () => 'json' as const],
      ['cannot be read', () => 'directory' as const],
    ])('keeps a set this change made when native’s record %s, though the install failed', async (_what, how) => {
      const settings = path.join(home, '.aelix', 'agent', 'settings.json');
      cli.installExit = 1;
      // Native records the source before the installer fails it (or while something else breaks).
      cli.install = async () => {
        const spec = nativeArgs(callOf('install')!)[2];
        if (how() === 'json') await write(settings, JSON.stringify({ extensionSources: [{ kind: 'path', spec }] }));
        else await mkdir(settings, { recursive: true });
      };
      const state = await run({ action: 'terminal_install', source: { kind: 'file', path: await greet() } });
      expect(state).toMatchObject({ phase: 'failed', code: 'INSTALLER_FAILED' });
      expect(await imports()).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
    });

    it('releases the set of a removed extension once native’s records name it no more', async () => {
      const settings = path.join(home, '.aelix', 'agent', 'settings.json');
      await run({ action: 'terminal_install', source: { kind: 'file', path: await greet() } });
      const [kept] = await imports();
      const record = (specs: string[]) =>
        write(settings, JSON.stringify({ extensionSources: specs.map((spec) => ({ kind: 'path', spec })) }));
      await record([path.join(root, 'terminal-imports', kept, 'aelix_greet-1.0.0-py3-none-any.whl')]);
      // Another extension goes: the record stays, and so does the set.
      expect((await run({ action: 'terminal_remove', ...HELLO })).phase).toBe('completed');
      expect(await imports()).toEqual([kept]);
      cli.removed = () => record([]);
      const greeting = { distribution: 'aelix_greet', extensions: ['aelix_greet'] };
      expect((await run({ action: 'terminal_remove', ...greeting })).phase).toBe('completed');
      expect(await imports()).toEqual([]);
    });

    it('removes what changes that ended abnormally left there, and nothing a living one uses', async () => {
      const directory = path.join(root, 'terminal-imports');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const digest = 'a'.repeat(64);
      const dead = '999999999';
      const living = String(process.ppid);
      const mine = String(process.pid);
      const names = (pid: string) => [`.staging-${pid}-0a`, `.releasing-${pid}-0b`, `${digest}.lease-${pid}-0c`];
      // One of this process's own ID that it never made is a former process's (PID 1 of a container).
      for (const name of [...names(dead), ...names(living), ...names(mine)])
        // oxlint-disable-next-line no-await-in-loop -- a handful of files
        await write(path.join(directory, name));
      await run({ action: 'terminal_install', source: { kind: 'file', path: await greet() } });
      const left = await imports();
      expect(left.filter((name) => !/^[0-9a-f]{64}$/.test(name))).toEqual(names(living).toSorted());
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

    it('says when a staging copy of a wheel set stays behind (round 3, B5)', async () => {
      const wheel = await greet();
      await run({ action: 'terminal_install', source: { kind: 'file', path: wheel } });
      // The same set again: it is kept already, so the staging copy has to be removed, and cannot be.
      failing.rm = '.staging-';
      const state = await run({ action: 'terminal_install', source: { kind: 'file', path: wheel } });
      expect(state).toMatchObject({ phase: 'completed', terminal: { unverified: ['CLEANUP_FAILED'] } });
      expect((await imports()).filter((name) => name.startsWith('.staging-'))).toHaveLength(1);
    });

    it('releases a set of a change that ended before its installer ran', async () => {
      cli.afterProbe = async () => {
        await writeFile(path.join(environment, 'pyvenv.cfg'), 'home = /elsewhere/bin\n');
      };
      expect(await run({ action: 'terminal_install', source: { kind: 'file', path: await greet() } })).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
      });
      expect(await imports()).toEqual([]);
    });

    it('keeps all an installer still uses until nothing of it runs, then releases it (round 3, B2 and B5)', async () => {
      const wheel = await greet();
      cli.installExit = 1;
      let lingering = true;
      cli.lingers = (spec) => lingering && nativeArgs(spec).includes('install');
      const state = await run({ action: 'terminal_install', source: { kind: 'file', path: wheel } });
      expect(state).toMatchObject({ phase: 'failed', code: 'INSTALLER_FAILED', terminal: { held: true } });
      expect(state.terminal?.unverified).toEqual(expect.arrayContaining(['PROCESSES_REMAINING', 'HEALTH_NOT_CHECKED']));
      // By its ID and name, which can hold the user name.
      expect(state.terminal?.processes).toEqual([{ pid: 4242, name: 'helper-of-<user>' }]);
      expect(healthChecks()).toBe(0);
      const work = callOf('install')?.cwd ?? '';
      expect((await stat(work)).isDirectory()).toBe(true);
      const [set, lease] = await imports();
      expect(lease).toMatch(new RegExp(`^${set}\\.lease-`));
      const before = cli.calls.length;
      expect(await run({ action: 'terminal_state' })).toMatchObject(REFUSED);
      expect(cli.calls).toHaveLength(before);
      expect((await heldBy())?.processes).toEqual([{ pid: 4242, name: 'helper-of-<user>' }]);
      lingering = false;
      expect(await heldBy()).toBeUndefined();
      expect((await run({ action: 'terminal_state' })).phase).toBe('completed');
      await expect(stat(work)).rejects.toThrow();
      expect(await imports()).toEqual([]);
    });

    it('lets a held environment go when the user confirms it, and cleans up only once nothing runs', async () => {
      let lingering = true;
      cli.lingers = (spec) => lingering && nativeArgs(spec).includes('install');
      await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
      const work = callOf('install')?.cwd ?? '';
      const lock = (await heldBy())?.lock;
      expect(await release({ lock })).toEqual({ ok: false, code: 'CONFIRMATION_REQUIRED' });
      expect(await release({ confirmed: true })).toEqual({ ok: false, code: 'INVALID_INPUT' });
      expect(await run({ action: 'terminal_state' })).toMatchObject(REFUSED);
      const released = await release({ lock, confirmed: true });
      // Answered with the listing as it is now: nothing holds the environment.
      expect(released).toMatchObject({ ok: true, data: { environments: [{ id: await environmentId() }] } });
      expect(JSON.stringify(released)).not.toContain('heldBy');
      expect((await run({ action: 'terminal_state' })).phase).toBe('completed');
      // What the process may still use is there until it ended.
      expect((await stat(work)).isDirectory()).toBe(true);
      lingering = false;
      await service.dispose();
      await expect(stat(work)).rejects.toThrow();
    });

    it('releases only the lock the user was shown, not one that took its place', async () => {
      // Each install leaves something of its own running.
      const living = new Set<SpawnSpec>();
      cli.lingers = (spec) => living.has(spec);
      const installs = async (): Promise<void> => {
        cli.calls = [];
        cli.install = async () => {
          living.add(callOf('install')!);
          await distribution(site, 'aelix-web', '1.0.0', '[aelix.extensions]\nweb = aelix_web:setup\n');
        };
        await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
      };
      await installs();
      // What window A shows and asks about; that process ends, and an install of window B leaves another.
      const shown = (await heldBy())?.lock;
      living.clear();
      expect(await heldBy()).toBeUndefined();
      await installs();
      const now = (await heldBy())?.lock;
      expect(now).not.toBe(shown);
      expect(await release({ lock: shown, confirmed: true })).toMatchObject({
        ok: true,
        data: { environments: [{ heldBy: { lock: now } }] },
      });
      expect(await run({ action: 'terminal_state' })).toMatchObject(REFUSED);
      await release({ lock: now, confirmed: true });
      expect((await run({ action: 'terminal_state' })).phase).toBe('completed');
    });

    it('holds the environment also when what the installer made of pyvenv.cfg gives it another ID', async () => {
      const id = await environmentId();
      cli.install = async () => {
        await distribution(site, 'aelix-web', '1.0.0', '[aelix.extensions]\nweb = aelix_web:setup\n');
        await rename(path.join(environment, 'pyvenv.cfg'), path.join(environment, 'old.cfg'));
        await writeFile(path.join(environment, 'pyvenv.cfg'), 'home = /opt/python/bin\n');
      };
      cli.lingers = (spec) => nativeArgs(spec).includes('install');
      await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
      expect(await environmentId()).not.toBe(id);
      expect((await heldBy())?.processes).toHaveLength(1);
      expect(await run({ action: 'terminal_remove', ...HELLO })).toMatchObject(REFUSED);
    });

    it('is not held by what the CLI’s own other runs leave in an install, which is told', async () => {
      // A startup file the user has there starts something with every Python: the check after the install, say.
      cli.lingers = (spec) => nativeArgs(spec).join(' ') === 'extension list';
      const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
      expect(state).toMatchObject({
        phase: 'completed',
        terminal: { cliStarts: true, unverified: ['PROCESSES_REMAINING'], processes: [{ pid: 4242 }] },
      });
      expect(state.terminal).not.toHaveProperty('held');
      expect(await heldBy()).toBeUndefined();
      expect((await run({ action: 'terminal_state' })).phase).toBe('completed');
    });

    it('takes back what a held change kept when Studio closes and nothing of it runs any more', async () => {
      let lingering = true;
      cli.lingers = (spec) => lingering && nativeArgs(spec).includes('install');
      await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
      const work = callOf('install')?.cwd ?? '';
      lingering = false;
      await service.dispose();
      await expect(stat(work)).rejects.toThrow();
    });

    it('holds the environment when an install with something still running fails unexpectedly (round 3, B2)', async () => {
      const wheel = await greet();
      await run({ action: 'terminal_install', source: { kind: 'file', path: wheel } });
      // Nothing changes, and the wheel given is gone when it is compared with what is installed.
      cli.install = async () => {
        const [set] = (await imports()).filter((name) => /^[0-9a-f]{64}$/.test(name));
        await rm(path.join(root, 'terminal-imports', set, path.basename(wheel)));
        await writeFile(path.join(site, 'aelix_greet-1.0.0.dist-info', 'direct_url.json'), '{}');
      };
      cli.lingers = (spec) => nativeArgs(spec).includes('install');
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await run({ action: 'terminal_install', source: { kind: 'file', path: wheel } })).toMatchObject({
        phase: 'failed',
        code: 'INTERNAL',
        terminal: { held: true, processes: [{ pid: 4242 }] },
      });
      expect(String(logged.mock.calls[0]?.[1])).toContain('ENOENT');
      logged.mockRestore();
      expect(await run({ action: 'terminal_state' })).toMatchObject(REFUSED);
    });

    it.skipIf(process.platform === 'win32')(
      'ends everything an installer started when it is cancelled, also what ignores SIGTERM',
      async () => {
        const started = path.join(scratch, 'started');
        const stays = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
        const child = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(
          `${stays} require('fs').writeFileSync(${JSON.stringify(`${started}.part`)}, String(process.pid)); require('fs').renameSync(${JSON.stringify(`${started}.part`)}, ${JSON.stringify(started)});`
        )}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`;
        const fake = cli.spawn;
        cli.spawn = (spec) =>
          nativeArgs(spec)[1] === 'install'
            ? spawnChild({ ...spec, command: process.execPath, args: ['-e', child] })
            : fake(spec);
        await service.dispose();
        service = make();
        const reply = await start({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
        const pid = await vi.waitFor(async () => Number(await readFile(started, 'utf8')), 20_000);
        await service.request('window:1', { action: 'cancel', operationId: ok(reply).operationId });
        const state = await vi.waitFor(async () => {
          const now = await settle(reply);
          expect(now.phase).toBe('cancelled');
          return now;
        }, 20_000);
        try {
          expect(state.terminal?.unverified ?? []).not.toContain('PROCESSES_REMAINING');
          expect(await heldBy()).toBeUndefined();
          await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'), 5000);
        } finally {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Ended, as it should.
          }
        }
      },
      60_000
    );

    it('tells what an installer changed when the check after it fails unexpectedly', async () => {
      cli.healthFails = true;
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
      expect(state).toMatchObject({
        phase: 'failed',
        code: 'INTERNAL',
        terminal: {
          exitCode: 0,
          changes: [{ name: 'aelix-web', before: null, after: '1.0.0' }],
          unverified: ['HEALTH_NOT_CHECKED'],
        },
      });
      expect(String(logged.mock.calls[0]?.[1])).toContain('nobody expects this');
      logged.mockRestore();
    });

    it('fails a change that replaced what runs the CLI, and does not start it then', async () => {
      const replacing: [string, () => Promise<void>][] = [
        ['the interpreter', () => writeFile(path.join(environment, 'bin', 'python'), 'another program\n')],
        ['pyvenv.cfg', () => writeFile(path.join(environment, 'pyvenv.cfg'), 'home = /elsewhere\n')],
        [
          'the pyvenv.cfg `site` reads first',
          () => writeFile(path.join(environment, 'bin', 'pyvenv.cfg'), 'home = /x\n'),
        ],
        [
          'the import path Python takes from a file next to its interpreter',
          () => writeFile(path.join(environment, 'bin', 'python._pth'), '/x\n'),
        ],
      ];
      for (const [what, replace] of replacing) {
        cli.install = async () => {
          await distribution(site, 'aelix-web', '1.0.0', '[aelix.extensions]\nweb = aelix_web:setup\n');
          await replace();
        };
        // oxlint-disable-next-line no-await-in-loop -- one change at a time
        const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
        expect({ what, state }).toMatchObject({ state: { phase: 'failed', code: 'REQUEST_MISMATCH' } });
        expect(state.detail?.join(' ')).toContain('interpreter');
        expect(state.terminal?.unverified).toContain('HEALTH_NOT_CHECKED');
      }
      expect(healthChecks()).toBe(0);
    });

    describe('what the wheels of a set may bring', () => {
      const directory = (): string => path.join(scratch, 'set');
      /** An import of an extension with `dependency` in its folder, which the installer says it would write. */
      const withDependency = async (dependency: Parameters<typeof writeWheel>[1]) => {
        const wheel = await writeWheel(directory(), { name: 'aelix-top', version: '1.0.0', entry: 'top' });
        await writeWheel(directory(), { version: '1.0.0', extension: false, ...dependency });
        cli.names = [dependency.name];
        return run({ action: 'terminal_install', source: { kind: 'file', path: wheel, folder: directory() } });
      };
      afterEach(() => rm(directory(), { recursive: true, force: true }));

      it.each<[string, Parameters<typeof writeWheel>[1], string]>([
        [
          'replaces a module of the CLI',
          { name: 'low', files: { 'aelix_coding_agent/extra.py': '' } },
          'BUNDLE_OVERLAP',
        ],
        ['replaces its launcher', { name: 'low', scripts: ['aelix = low:main'] }, 'BUNDLE_OVERLAP'],
        [
          'replaces its interpreter',
          { name: 'low', files: { 'low-1.0.0.data/scripts/python': '#!/bin/sh\n' } },
          'BUNDLE_OVERLAP',
        ],
        [
          'replaces pyvenv.cfg',
          { name: 'low', files: { 'low-1.0.0.data/data/pyvenv.cfg': 'home = /x\n' } },
          'BUNDLE_OVERLAP',
        ],
        [
          'puts a pyvenv.cfg next to the interpreter, which is read first',
          { name: 'low', files: { 'low-1.0.0.data/scripts/pyvenv.cfg': 'home = /x\n' } },
          'BUNDLE_OVERLAP',
        ],
        [
          'puts a python._pth next to the interpreter, which replaces its import path',
          { name: 'low', files: { 'low-1.0.0.data/scripts/python._pth': '/x\n' } },
          'BUNDLE_OVERLAP',
        ],
        [
          'puts one there for another name of the interpreter',
          { name: 'low', files: { 'low-1.0.0.data/data/bin/python3.12._PTH': '/x\n' } },
          'BUNDLE_OVERLAP',
        ],
        ['is a package of the CLI the environment does not have', { name: 'aelix-coding-agent' }, 'BUNDLE_OVERLAP'],
        ['brings startup code', { name: 'low', files: { 'low.pth': 'import os\n' } }, 'STARTUP_CODE'],
      ])('refuses, before it installs anything, a dependency that %s', async (_what, dependency, code) => {
        await cliRecord();
        const state = await withDependency(dependency);
        expect(state).toMatchObject({ phase: 'failed', code });
        expect(state.detail?.join(' ')).toContain(`${dependency.name.replaceAll('-', '_')}-1.0.0`);
        expect(state).not.toHaveProperty('terminal');
        expect(callOf('install')).toBeUndefined();
        expect(await imports()).toEqual([]);
      });

      it('asks with what the install gets, and gives the install only what was named and checked', async () => {
        await cliRecord();
        await writeWheel(directory(), {
          name: 'bystander',
          version: '1.0.0',
          extension: false,
          files: { 'bystander.pth': 'import os\n', 'aelix_coding_agent/extra.py': '' },
        });
        expect(await withDependency({ name: 'low' })).toMatchObject({ phase: 'completed' });
        const [set] = await imports();
        expect(await readdir(path.join(root, 'terminal-imports', set))).toEqual([
          'aelix_top-1.0.0-py3-none-any.whl',
          'low-1.0.0-py3-none-any.whl',
        ]);
        const [question, install] = [cli.calls.find(isPlan), callOf('install')];
        expect(placeIn(install?.env.PIP_FIND_LINKS)).toBe(path.join(root, 'terminal-imports', set));
        const { PIP_FIND_LINKS: _links, PIP_CONSTRAINT: _constraint, ...rest } = install?.env ?? {};
        expect(question).toMatchObject({ command: install?.command, cwd: install?.cwd, env: rest });
      });

      it('installs nothing in an environment that changed before the installer was asked', async () => {
        cli.afterProbe = () => writeFile(path.join(environment, 'pyvenv.cfg'), 'home = /elsewhere/bin\n');
        expect(await withDependency({ name: 'low' })).toMatchObject({ code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE' });
        expect(cli.calls.some(isPlan)).toBe(false);
      });

      it('fails an install after which something changed that the installer had not named', async () => {
        cli.install = async () => {
          await distribution(site, 'aelix-top', '1.0.0', '[aelix.extensions]\ntop = aelix_top:setup\n');
          await distribution(site, 'low', '1.0.0');
          await distribution(site, 'stranger', '1.0.0');
        };
        expect(await withDependency({ name: 'low' })).toMatchObject({
          phase: 'failed',
          code: 'REQUEST_MISMATCH',
          detail: ['the installer had not named what changed: stranger'],
          terminal: { changes: [{ name: 'aelix-top' }, { name: 'low' }, { name: 'stranger' }] },
        });
      });
    });

    describe('a wheel of the version that is installed already', () => {
      const settings = (): string => path.join(home, '.aelix', 'agent', 'settings.json');
      const source = (wheel: string) => ({ action: 'terminal_install', source: { kind: 'file', path: wheel } });
      const installs = (): SpawnSpec[] => cli.calls.filter((spec) => nativeArgs(spec)[1] === 'install');
      const hashOf = async (wheel: string): Promise<string> =>
        createHash('sha256')
          .update(await readFile(wheel))
          .digest('hex');
      const recorded = (): Promise<string> =>
        readFile(path.join(site, 'aelix_greet-1.0.0.dist-info', 'direct_url.json'), 'utf8');
      /** The first wheel installed, and another of the same version with other content. */
      const rebuilt = async (): Promise<string> => {
        cli.records = settings();
        expect((await run(source(await greet()))).phase).toBe('completed');
        cli.calls = [];
        return writeWheel(path.join(scratch, 'rebuilt'), {
          name: 'aelix-greet',
          version: '1.0.0',
          entry: 'greet',
          prelude: 'NEW = True',
        });
      };

      it('takes its place, although pip keeps what has that version, and touches nothing else', async () => {
        const wheel = await rebuilt();
        const [first] = await imports();
        const state = await run(source(wheel));
        expect(state).toMatchObject({
          phase: 'completed',
          terminal: { cliStarts: true, changes: [{ name: 'aelix-greet', before: '1.0.0', after: '1.0.0' }] },
        });
        expect(state.terminal?.unverified).toBeUndefined();
        expect(await recorded()).toContain(await hashOf(wheel));
        const [usual, replacing, ...more] = installs();
        expect(more).toEqual([]);
        expect(usual.env).not.toHaveProperty('PIP_FORCE_REINSTALL');
        expect(replacing.args).toEqual(usual.args);
        // Only that one: nothing it needs is looked at again, and nothing is fetched.
        expect(replacing.env).toMatchObject({ PIP_FORCE_REINSTALL: '1', PIP_NO_DEPS: '1', PIP_NO_INDEX: '1' });
        expect(replacing.env.PIP_CONSTRAINT).toBe(usual.env.PIP_CONSTRAINT);
        // Native restores from the new one: the copy kept of the first is gone.
        const kept = await imports();
        expect(kept).toHaveLength(1);
        expect(kept).not.toContain(first);
      });

      it('is a failure when the old one is still there after that, not a success', async () => {
        const wheel = await rebuilt();
        cli.pipKeeps = true;
        const state = await run(source(wheel));
        expect(state).toMatchObject({ phase: 'failed', code: 'REQUEST_MISMATCH', terminal: { changes: [] } });
        expect(state.detail?.join(' ')).toContain('aelix-greet');
        expect(await recorded()).not.toContain(await hashOf(wheel));
        expect(installs()).toHaveLength(2);
      });

      it.each([
        [
          'brought startup code',
          'STARTUP_CODE',
          () => {
            cli.install = () => write(path.join(site, 'dependency.pth'), 'import os\n');
          },
        ],
        [
          'left something running',
          'REQUEST_MISMATCH',
          () => {
            cli.lingers = (spec) => nativeArgs(spec)[1] === 'install';
          },
        ],
      ])('does not start the CLI a second time after a run that %s', async (_what, code, prepare) => {
        const wheel = await rebuilt();
        prepare();
        const state = await run(source(wheel));
        expect(state).toMatchObject({ phase: 'failed', code });
        expect(state.terminal?.unverified).toContain('HEALTH_NOT_CHECKED');
        expect(installs()).toHaveLength(1);
        expect(healthChecks()).toBe(0);
      });

      it('is asked for once when it is that very wheel', async () => {
        await rebuilt();
        expect((await run(source(await greet()))).phase).toBe('completed');
        expect(installs()).toHaveLength(1);
      });

      it('needs one run with uv, which replaces it by itself', async () => {
        await rm(path.join(site, 'pip'), { recursive: true });
        const uv = path.join(home, 'bin', 'uv');
        await write(uv, '#!/bin/sh\n');
        await chmod(uv, 0o755);
        terminalEnv.PATH = `${path.dirname(uv)}:/usr/bin:/bin`;
        const wheel = await rebuilt();
        expect(await run(source(wheel))).toMatchObject({
          phase: 'completed',
          terminal: { changes: [{ name: 'aelix-greet', before: '1.0.0', after: '1.0.0' }] },
        });
        expect(installs()).toHaveLength(1);
        expect(installs()[0].env.UV_NO_CONFIG).toBe('1');
      });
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
        expect(state.terminal?.unverified).toContain('HEALTH_NOT_CHECKED');
      }
      expect(healthChecks()).toBe(0);
    });

    it('keeps what a failed installer said when it also replaced files of the CLI (round 3, B3)', async () => {
      await cliRecord();
      cli.installExit = 1;
      cli.output = 'ERROR: the installer said why\n';
      cli.install = () => writeFile(path.join(environment, 'bin', 'aelix'), 'replaced\n');
      const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-other' } });
      expect(state).toMatchObject({ phase: 'failed', code: 'REQUEST_MISMATCH', terminal: { exitCode: 1 } });
      expect(state.output).toContain('the installer said why');
    });

    it('refuses to remove a distribution that lists a file of the CLI (round 3, B3)', async () => {
      await cliRecord();
      await write(path.join(site, 'aelix_hello-1.0.0.dist-info', 'RECORD'), 'aelix_coding_agent/__init__.py,,\n');
      expect(await run({ action: 'terminal_remove', ...HELLO })).toMatchObject({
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
      expect(await run({ action: 'terminal_remove', ...HELLO })).toMatchObject({ phase: 'completed' });
      await distribution(site, 'aelix-hello', '1.0.0', '[aelix.extensions]\nhello = aelix_hello:setup\n');
      cli.viewPadding = VIEW_LIMIT;
      expect(await run({ action: 'terminal_remove', ...HELLO })).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE',
      });
    });

    it.runIf(process.getuid?.() !== 0)('says when the environment could not be read after the installer', async () => {
      cli.install = async () => {
        await chmod(site, 0o000);
      };
      const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
      expect(state.terminal?.unverified).toEqual(expect.arrayContaining(['AFTER_UNREADABLE', 'HEALTH_NOT_CHECKED']));
      expect(state.terminal?.changes).toEqual([]);
      // What came with the change is unknown: the CLI is not started on it (round 3, S2).
      expect(healthChecks()).toBe(0);
    });

    it.runIf(process.getuid?.() !== 0)(
      'does not start the CLI when a startup file cannot be compared (round 3, S2)',
      async () => {
        await write(path.join(site, 'paths.pth'), '/somewhere\n');
        cli.install = async () => {
          await distribution(site, 'aelix-web', '1.0.0', '[aelix.extensions]\nweb = aelix_web:setup\n');
          await chmod(path.join(site, 'paths.pth'), 0o000);
        };
        const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
        expect(state.terminal?.unverified).toContain('HEALTH_NOT_CHECKED');
        expect(healthChecks()).toBe(0);
      }
    );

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

    it('runs nothing for a Git install while private Git is on: no installer gets that access (round 3, B4)', async () => {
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
      const state = await run({ action: 'terminal_install', source: { kind: 'git', url: repository } });
      expect(state).toMatchObject({ phase: 'failed', code: 'TERMINAL_PRIVATE_GIT' });
      // Not even Git is asked for the user's credential configuration, nor the interpreter for its prefix.
      expect(cli.calls).toEqual([]);
      // A name install does not use Git: private Git changes nothing for it.
      expect(await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } })).toMatchObject({
        phase: 'completed',
      });
    });

    it('gives the installer and the health check no Git helper, key, agent or prompt of the user (round 3, B4)', async () => {
      await service.dispose();
      service = new ExtensionService({
        runtime: path.join(scratch, 'no-runtime'),
        root,
        spawn: cli.spawn,
        env: { PATH: '/usr/bin:/bin', HOME: home, SSH_AUTH_SOCK: '/agent.sock', GIT_ASKPASS: '/opt/askpass' },
        terminal: { env: terminalEnv, home, platform: 'darwin', username: 'tester' },
      });
      cli.install = () => provenance('https://git.example.com/tools/aelix-git-pack.git');
      await run({ action: 'terminal_install', source: { kind: 'git', url: repository } });
      const health = cli.calls.find((spec) => nativeArgs(spec).join(' ') === 'extension list');
      for (const spec of [callOf('install'), health]) {
        expect(spec?.env).toMatchObject({ GIT_ASKPASS: '/usr/bin/false', GIT_TERMINAL_PROMPT: '0' });
        expect(spec?.env).not.toHaveProperty('SSH_AUTH_SOCK');
        const entries = Object.entries(spec?.env ?? {});
        const helper = entries.find(([, value]) => value === 'credential.helper')?.[0] ?? '';
        expect(spec?.env[helper.replace('KEY', 'VALUE')]).toBe('');
        expect(entries.filter(([, value]) => value.startsWith('credential.'))).toHaveLength(1);
      }
    });

    it('answers a Git subdirectory clearly as not offered yet', async () => {
      expect(
        await run({
          action: 'terminal_install',
          source: { kind: 'git', url: 'https://example.invalid/repo.git', subdirectory: 'pack' },
        })
      ).toMatchObject({ phase: 'failed', code: 'TERMINAL_GIT_SUBDIRECTORY' });
      expect(cli.calls).toEqual([]);
    });
  });

  describe('removals', () => {
    it('removes an extension by a name native resolves to it alone, and never the CLI itself', async () => {
      const state = await run({ action: 'terminal_remove', ...HELLO });
      expect(state.phase).toBe('completed');
      expect(nativeArgs(callOf('remove')!)).toEqual(['extension', 'remove', 'hello', '--yes']);
      expect(state.terminal?.changes).toEqual([{ name: 'aelix-hello', before: '1.0.0', after: null }]);
      for (const distribution of ['nothing', 'aelix'])
        expect(await run({ action: 'terminal_remove', distribution, extensions: ['hello'] })).toMatchObject({
          phase: 'failed',
          code: 'NOT_INSTALLED',
        });
      expect(cli.calls.filter((call) => nativeArgs(call).includes('remove'))).toHaveLength(1);
    });

    it('removes an extension by the name the list shows, where that hides the user name', async () => {
      await distribution(site, 'aelix-notes', '1.0.0', '[aelix.extensions]\nnotes-tester = aelix_notes:setup\n');
      const reply = await service.request('window:1', { action: 'list_terminal' });
      expect(JSON.stringify(reply)).toContain('notes-<user>');
      const notes = { distribution: 'aelix-notes', extensions: ['notes-<user>'] };
      expect(await run({ action: 'terminal_remove', ...notes })).toMatchObject({ phase: 'completed' });
      expect(nativeArgs(callOf('remove')!)).toContain('notes-tester');
    });

    it('removes nothing when the package has other extensions than the user was shown', async () => {
      // Updated in the terminal since the list was read: `notes` would go with it, unasked.
      const info = path.join(site, 'aelix_hello-1.0.0.dist-info');
      const points = '[aelix.extensions]\nhello = aelix_hello:setup\nnotes = aelix_hello:setup\n';
      await writeFile(path.join(info, 'entry_points.txt'), points);
      const state = await run({ action: 'terminal_remove', ...HELLO });
      expect(state).toMatchObject({
        phase: 'failed',
        code: 'TERMINAL_PACKAGE_CHANGED',
        detail: ['aelix-hello was shown with the extensions hello; it provides hello, notes now'],
      });
      // One less than shown is another package too, and nothing at all is no removal.
      for (const extensions of [['hello', 'notes', 'tasks'], ['hello, notes']])
        // oxlint-disable-next-line no-await-in-loop -- one request at a time
        expect(await run({ action: 'terminal_remove', distribution: 'aelix-hello', extensions })).toMatchObject({
          code: 'TERMINAL_PACKAGE_CHANGED',
        });
      expect(await start({ action: 'terminal_remove', distribution: 'aelix-hello', extensions: [] })).toMatchObject({
        code: 'INVALID_INPUT',
      });
      // Not even the interpreter there was started.
      expect(cli.calls).toEqual([]);
      const all = { distribution: 'aelix-hello', extensions: ['notes', 'hello'] };
      expect(await run({ action: 'terminal_remove', ...all })).toMatchObject({ phase: 'completed' });
    });

    it('removes no other package that provides an extension of that name by now', async () => {
      await rm(path.join(site, 'aelix_hello-1.0.0.dist-info'), { recursive: true });
      await distribution(site, 'acme-suite', '1.0.0', '[aelix.extensions]\nhello = acme_suite:setup\n');
      expect(await run({ action: 'terminal_remove', ...HELLO })).toMatchObject({
        phase: 'failed',
        code: 'NOT_INSTALLED',
        detail: ['aelix-hello provides no extension there now'],
      });
      expect(cli.calls).toEqual([]);
      expect(await readdir(site)).toContain('acme_suite-1.0.0.dist-info');
    });

    it('refuses a name two distributions provide, which native could take either of', async () => {
      await distribution(site, 'aelix-hello-fork', '2.0.0', '[aelix.extensions]\nhello = aelix_hello_fork:setup\n');
      expect(await run({ action: 'terminal_remove', ...HELLO })).toMatchObject({
        phase: 'failed',
        code: 'AMBIGUOUS_NAME',
      });
      expect(nativeCalls()).toEqual([]);
    });

    it('refuses a removal where native sees an extension from outside the environment site', async () => {
      cli.viewExtra = [
        { name: 'hello', distribution: 'aelix-hello-elsewhere', location: path.join(scratch, 'pth-dir') },
      ];
      expect(await run({ action: 'terminal_remove', ...HELLO })).toMatchObject({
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
      expect(await run({ action: 'terminal_remove', ...HELLO })).toMatchObject({
        phase: 'failed',
        code: 'AMBIGUOUS_NAME',
      });
      expect(nativeCalls()).toEqual([]);
    });

    it('tells a removal that ended well but left the distribution installed', async () => {
      cli.removeNothing = true;
      expect(await run({ action: 'terminal_remove', ...HELLO })).toMatchObject({
        phase: 'failed',
        code: 'REQUEST_MISMATCH',
        terminal: { exitCode: 0, changes: [] },
      });
    });

    it('refuses when an .egg-info copy the change read misses could be what native takes', async () => {
      const info = path.join(site, 'aelix_hello_egg-1.0.0.egg-info');
      await write(path.join(info, 'PKG-INFO'), 'Metadata-Version: 2.1\nName: aelix-hello-egg\nVersion: 1.0.0\n');
      await write(path.join(info, 'entry_points.txt'), '[aelix.extensions]\nhello = aelix_hello_egg:setup\n');
      expect(await run({ action: 'terminal_remove', ...HELLO })).toMatchObject({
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

    it('fails a conversation whose CLI a signal ended after answering (round 3, S1)', async () => {
      cli.rpcExit = null;
      const state = await run({ action: 'terminal_state' });
      expect(state).toMatchObject({
        phase: 'failed',
        code: 'SELECTION_NOT_CONFIRMED',
        terminal: { unverified: ['ABNORMAL_EXIT'] },
      });
      expect(state.terminal).not.toHaveProperty('exitCode');
    });

    it('says when reading the answers broke, even if the CLI then ended well (round 3, S1)', async () => {
      const key = await keyOf('hello');
      cli.writeFailsAfterSet = true;
      cli.stopExit = 0;
      expect(await run({ action: 'terminal_set_enabled', key, enabled: false })).toMatchObject({
        phase: 'failed',
        code: 'SELECTION_NOT_CONFIRMED',
        terminal: { exitCode: 0, selectionSave: { answered: true, confirmed: false }, unverified: ['ABNORMAL_EXIT'] },
      });
    });

    it('takes only answers to this conversation as native control answers', async () => {
      // The right id shape and envelope, but not native's control command: an extension's line.
      cli.command = 'prompt';
      expect(await run({ action: 'terminal_state' })).toMatchObject({
        phase: 'failed',
        code: 'SELECTIONS_NOT_ANSWERED',
      });
      cli.command = undefined;
      // A line with the fixed IDs an earlier version used counts for nothing either.
      cli.noise = [
        '{"id":"studio-terminal-selections-list","type":"response","command":"aelix_control","success":false}',
      ];
      expect(await run({ action: 'terminal_state' })).toMatchObject({ phase: 'completed' });
    });

    it('reports what an extension left running when the CLI was only asked something, and holds nothing for it', async () => {
      cli.lingers = (spec) => spec.args.includes('rpc');
      const read = await run({ action: 'terminal_state' });
      expect(read).toMatchObject({
        phase: 'completed',
        terminal: { unverified: ['PROCESSES_REMAINING'], processes: [{ pid: 4242, name: 'helper-of-<user>' }] },
      });
      const key = read.terminal?.selections?.[0].key ?? '';
      // Such an extension can still be turned off, and taken away.
      expect(await run({ action: 'terminal_set_enabled', key, enabled: false })).toMatchObject({ phase: 'completed' });
      expect(await run({ action: 'terminal_remove', ...HELLO })).toMatchObject({ phase: 'completed' });
      // A read that failed reports it as well.
      cli.noSelections = true;
      expect(await run({ action: 'terminal_state' })).toMatchObject({
        phase: 'failed',
        code: 'SELECTIONS_UNSUPPORTED',
        terminal: { processes: [{ pid: 4242 }] },
      });
      expect(read.terminal).not.toHaveProperty('held');
      expect(await heldBy()).toBeUndefined();
    });

    it('takes a full answer from a CLI whose output an extension’s process still holds, without waiting for it', async () => {
      cli.outputHeld = (spec) => spec.args.includes('rpc');
      const started = Date.now();
      expect(await run({ action: 'terminal_state' })).toMatchObject({
        phase: 'completed',
        terminal: { selections: [{ label: 'hello' }], unverified: ['PROCESSES_REMAINING'], processes: [] },
      });
      expect(Date.now() - started).toBeLessThan(15_000);
    }, 30_000);

    it('asks with IDs of its own in every conversation, so a late answer to an earlier one counts for nothing', async () => {
      await run({ action: 'terminal_state' });
      await run({ action: 'terminal_state' });
      expect(new Set(cli.asked).size).toBe(2);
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
    vi.stubEnv('TMPDIR', tmp);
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
      await expect(stat(decodeURIComponent(new URL(env.UV_CONSTRAINT ?? '').pathname))).rejects.toThrow();
    } finally {
      // As it was, unset too: `process.env` would keep an undefined value as text.
      vi.unstubAllEnvs();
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
