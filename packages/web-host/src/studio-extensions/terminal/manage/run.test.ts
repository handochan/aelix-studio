/**
 * Changes to the user's terminal CLI (D04 stage 2, Studio #165) through the helper service:
 * the target check, the confirmation, the environment each run gets, native's exit codes, the
 * selection conversation, and the honest result. The native CLI is faked; its files are real.
 */
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeWheel } from '../../../../tests/fixtures/extensionWheels';
import { cliVenv, distribution, write } from '../../../../tests/fixtures/terminalCli';
import { ExtensionService } from '../../host/service';
import type { Child, Spawn, SpawnSpec } from '../../process';
import type { ExtensionOperation, ExtensionReply, TerminalCliListing } from '../../types';
import { terminalScanEnded } from '../list';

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
  spawn: Spawn;
};

function fakeCli(site: string): FakeCli {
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
      const run = async (): Promise<number> => {
        const args = spec.args.filter((arg) => arg !== '--offline');
        if (args[0] === 'extension' && args[1] === 'install') {
          if (fake.output) emit(fake.output);
          const target = args[2];
          const name = target.endsWith('.whl') ? path.basename(target).split('-')[0] : target.split(/[=<>~!]/)[0];
          if (fake.installExit === 0 || fake.installExit === 3)
            await distribution(site, name, '1.0.0', `[aelix.extensions]\n${name} = ${name}:setup\n`);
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
      const child: Child = {
        onStdout: (listener) => out.push(listener),
        onStderr: () => {},
        write: (text) => {
          for (const line of text.split('\n').filter(Boolean)) {
            const message = JSON.parse(line) as { id: string; method: string; params: Record<string, unknown> };
            if (message.method === 'selections/list') {
              const reply = fake.noSelections
                ? { id: message.id, type: 'response', success: false, error: 'Unsupported runtime control method' }
                : { id: message.id, type: 'response', success: true, data: { kind: 'extension', items: fake.rows } };
              queueMicrotask(() => emit(JSON.stringify(reply) + '\n'));
            } else if (message.method === 'selections/set') {
              const changes = message.params.changes as { key: string; on: boolean }[];
              for (const change of changes) {
                const row = fake.rows.find((candidate) => candidate.key === change.key);
                if (row) row.saved = change.on;
              }
              queueMicrotask(() =>
                emit(
                  JSON.stringify({ id: message.id, type: 'response', success: true, data: { written: ['g'] } }) + '\n'
                )
              );
            }
          }
        },
        end: () => {
          if (spec.args.includes('--mode')) resolveExit(0);
        },
        kill: () => resolveExit(-1),
        exited: exited.then((code) => ({ code, signal: null, failedToStart: false })),
      };
      // After the caller has attached its listeners, as a real child's output comes later.
      if (!spec.args.includes('--mode')) void Promise.resolve().then(run).then(resolveExit);
      return child;
    },
  };
  return fake;
}

describe.skipIf(process.platform === 'win32')('terminal CLI changes', () => {
  let scratch = '';
  let home = '';
  let environment = '';
  let site = '';
  let cli: FakeCli;
  let service: ExtensionService;
  let policyOnline = true;

  const make = (extra: { runtime?: string; root?: string } = {}): ExtensionService =>
    new ExtensionService({
      runtime: extra.runtime ?? path.join(scratch, 'no-runtime'),
      root: extra.root ?? path.join(scratch, 'user data', 'aelix-runtime'),
      spawn: cli.spawn,
      env: { PATH: '/usr/bin:/bin', HOME: home },
      onlineInstallEnabled: () => policyOnline,
      terminal: {
        env: { UV_TOOL_DIR: path.join(home, 'tools'), PATH: '/usr/bin:/bin' },
        home,
        platform: 'darwin',
        username: 'tester',
      },
    });

  beforeEach(async () => {
    scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-terminal-')));
    home = path.join(scratch, 'home');
    environment = path.join(home, 'tools', 'aelix');
    site = path.join(environment, 'lib', 'python3.12', 'site-packages');
    await cliVenv(environment, scratch, { 'aelix-hello': 'hello' });
    await mkdir(path.join(site, 'pip'));
    policyOnline = true;
    cli = fakeCli(site);
    service = make();
  });
  afterEach(async () => {
    await service.dispose();
    await terminalScanEnded();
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
  const run = async (command: Record<string, unknown>): Promise<ExtensionOperation> =>
    settle(await service.request('window:1', { confirmed: true, environmentId: await environmentId(), ...command }));
  const callOf = (verb: string): SpawnSpec | undefined =>
    cli.calls.find((call) => call.args.includes(verb) && !call.args.includes('list'));

  it('gives listed environments an id that tells nothing of their path, and none to others', async () => {
    const id = await environmentId();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(id).not.toContain('tester');
    expect(await environmentId()).toBe(id);
  });

  it('runs nothing without the confirmation, or for an id that is not one', async () => {
    const id = await environmentId();
    for (const action of ['terminal_state', 'terminal_remove', 'terminal_install', 'terminal_set_enabled'])
      expect(
        await service.request('window:1', {
          action,
          environmentId: id,
          name: 'hello',
          key: 'ext:hello',
          enabled: false,
          source: { kind: 'index', name: 'aelix-hello' },
        })
      ).toEqual({ ok: false, code: 'CONFIRMATION_REQUIRED' });
    expect(
      await service.request('window:1', { action: 'terminal_state', environmentId: '../x', confirmed: true })
    ).toEqual({ ok: false, code: 'INVALID_INPUT' });
    const unknown = await settle(
      await service.request('window:1', { action: 'terminal_state', environmentId: 'f'.repeat(32), confirmed: true })
    );
    expect(unknown).toMatchObject({ phase: 'failed', code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE' });
    expect(cli.calls).toEqual([]);
  });

  it('never changes an environment inside Studio runtime or extension state', async () => {
    await service.dispose();
    service = make({ root: path.join(home, 'tools') });
    const state = await run({ action: 'terminal_state' });
    expect(state).toMatchObject({ phase: 'failed', code: 'TERMINAL_ENVIRONMENT_UNAVAILABLE' });
    expect(cli.calls).toEqual([]);
  });

  it('imports a wheel offline from a copy, with the user agent directory and no bundle binding', async () => {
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
    expect(call?.command).toBe(path.join(environment, 'bin', 'aelix'));
    expect(call?.args[0]).toBe('--offline');
    expect(call?.args.at(-1)).toBe('--yes');
    // Installed from the user's path, which native records; dependencies only from the checked copies.
    expect(call?.args[3]).toBe(wheel);
    expect(call?.env.PIP_FIND_LINKS).toMatch(/^file:\/\//);
    expect(call?.env.PIP_FIND_LINKS).not.toContain(encodeURI(path.dirname(wheel)));
    expect(call?.env).toMatchObject({
      AELIX_CODING_AGENT_DIR: path.join(home, '.aelix', 'agent'),
      PIP_NO_INDEX: '1',
      PIP_CONFIG_FILE: '/dev/null',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      HOME: home,
    });
    expect(call?.env.PYTHONPATH).toBeUndefined();
    expect(call?.env.PIP_CONSTRAINT).toBeUndefined();
    expect(call?.cwd?.startsWith(home)).toBe(false);
  });

  it('refuses an import that is not a wheel or brings a direct reference, before anything runs', async () => {
    const directory = path.join(scratch, 'wheels');
    const wheel = await writeWheel(directory, {
      name: 'aelix-direct',
      version: '1.0.0',
      entry: 'direct',
      requires: ['dep @ https://example.invalid/dep.whl'],
    });
    expect(await run({ action: 'terminal_install', source: { kind: 'file', path: wheel } })).toMatchObject({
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
    expect(cli.calls).toEqual([]);
  });

  it('installs a name from Studio index with a private home, and honours the online switches', async () => {
    const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-web' } });
    expect(state.phase).toBe('completed');
    const call = callOf('install');
    expect(call?.args).toEqual([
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
    expect(
      await service.request('window:1', {
        action: 'terminal_install',
        environmentId: await environmentId(),
        source: { kind: 'index', name: 'aelix-web' },
        confirmed: true,
      })
    ).toEqual({ ok: false, code: 'ONLINE_INSTALL_DISABLED' });
  });

  it('reports a failed installer with what changed anyway, and the home masked in its output', async () => {
    cli.installExit = 1;
    cli.output = `ERROR: could not build in ${home}/build\n`;
    const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-broken' } });
    expect(state).toMatchObject({ phase: 'failed', code: 'INSTALLER_FAILED', terminal: { exitCode: 1, changes: [] } });
    expect(state.output).toContain('~/build');
    expect(state.output).not.toContain(home);
  });

  it('keeps an install whose manifest does not bind (exit 3) as done', async () => {
    cli.installExit = 3;
    const state = await run({ action: 'terminal_install', source: { kind: 'index', name: 'aelix-loose' } });
    expect(state).toMatchObject({ phase: 'completed', terminal: { exitCode: 3 } });
  });

  it('removes an extension by a name native resolves to it alone, and never the CLI itself', async () => {
    const state = await run({ action: 'terminal_remove', name: 'hello' });
    expect(state.phase).toBe('completed');
    expect(callOf('remove')?.args).toEqual(['extension', 'remove', 'hello', '--yes']);
    expect(state.terminal?.changes).toEqual([{ name: 'aelix-hello', before: '1.0.0', after: null }]);
    for (const name of ['nothing', 'aelix'])
      expect(await run({ action: 'terminal_remove', name })).toMatchObject({ phase: 'failed', code: 'NOT_INSTALLED' });
    expect(cli.calls.filter((call) => call.args.includes('remove'))).toHaveLength(1);
  });

  /** The key a reply gives a native row, read through the state. */
  const keyOf = async (label: string): Promise<string> => {
    const state = await run({ action: 'terminal_state' });
    const key = state.terminal?.selections?.find((row) => row.label === label)?.key;
    if (!key) throw new Error(`no row ${label}`);
    return key;
  };

  it('turns an extension off through native selections, in the global scope, and reads it back', async () => {
    cli.rows[0].key = `installed:${site}/hello`;
    const key = await keyOf('hello');
    // Native keys can hold paths: replies carry a keyed hash instead.
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    const state = await run({ action: 'terminal_set_enabled', key, enabled: false });
    expect(state.phase).toBe('completed');
    expect(state.terminal?.selections).toEqual([
      { key, label: 'hello', identities: [], on: false, inForce: true, refusal: null, problem: null },
    ]);
    expect(JSON.stringify(state)).not.toContain(site);
    const call = cli.calls.findLast((entry) => entry.args.includes('--mode'));
    expect(call?.args).toEqual(['--offline', '--mode', 'rpc', '--no-session']);
    expect(call?.env.AELIX_CODING_AGENT_DIR).toBe(path.join(home, '.aelix', 'agent'));
    expect(cli.rows[0].saved).toBe(false);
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
    expect(await run({ action: 'terminal_state' })).toMatchObject({ phase: 'failed', code: 'SELECTIONS_UNSUPPORTED' });
  });

  it('puts an absolute uv first on PATH, with uv kept from its configuration, where there is no pip', async () => {
    await rm(path.join(site, 'pip'), { recursive: true });
    const uv = path.join(home, '.local', 'bin', 'uv');
    await write(uv, '#!/bin/sh\n');
    await chmod(uv, 0o755);
    const wheel = await writeWheel(path.join(scratch, 'wheels'), {
      name: 'aelix-uv',
      version: '1.0.0',
      entry: 'uvx',
    });
    await run({ action: 'terminal_install', source: { kind: 'file', path: wheel } });
    const env = callOf('install')?.env ?? {};
    expect(env.PATH?.split(':')[0]).toBe(path.dirname(uv));
    expect(env).toMatchObject({ UV_NO_CONFIG: '1', UV_OFFLINE: '1', UV_NO_INDEX: '1', UV_PYTHON_DOWNLOADS: 'never' });
  });
});
