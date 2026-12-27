/**
 * The two command lines that open a WebUI without the desktop app: the standalone `aelix-studio-web`
 * and the repository's `bun run webui`. The real launcher and listener run; the host is a stand-in.
 */

import type { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn), spawnSync: vi.fn(() => ({ status: 0 })) };
});

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const STANDALONE = '../../../packages/web-cli/src/index';
const DEVELOPMENT = '../../../scripts/webui';

let directory: string;
let events: string[];
let exits: unknown[];
let argv: string[];
let environment: NodeJS.ProcessEnv;
let handlers: Map<NodeJS.Signals, NodeJS.SignalsListener[]>;
let exitHandlers: NodeJS.ExitListener[];

beforeEach(async () => {
  vi.resetModules();
  environment = { ...process.env };
  // `bun run webui` names its directories by their real path.
  directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-web-cli-')));
  await fs.writeFile(path.join(directory, 'index.html'), '<!doctype html><title>Studio</title>');
  for (const [name, value] of Object.entries({
    AIONUI_DATA_DIR: path.join(directory, 'data'),
    AIONUI_LOG_DIR: undefined,
    AIONUI_STATIC_DIR: directory,
    // Any existing file: the stand-in answers for the host binary.
    AIONUI_BACKEND_BIN: path.join(directory, 'index.html'),
    AIONUI_OPEN_BROWSER: '0',
    AIONUI_PORT: undefined,
    PORT: undefined,
    AIONUI_HOST: undefined,
    AIONUI_ALLOW_REMOTE: undefined,
    AIONUI_REMOTE: undefined,
    AELIX_STUDIO_ORIGIN: undefined,
    NVM_DIR: path.join(directory, 'no-nvm'),
  })) {
    vi.stubEnv(name, value);
  }
  argv = process.argv;
  handlers = new Map(SIGNALS.map((signal) => [signal, process.listeners(signal)]));
  exitHandlers = process.listeners('exit');
  exits = [];
  vi.spyOn(process, 'exit').mockImplementation((code) => void exits.push(code) as never);
});

afterEach(async () => {
  process.argv = argv;
  for (const signal of SIGNALS) {
    for (const handler of process.listeners(signal)) {
      if (!handlers.get(signal)!.includes(handler)) process.removeListener(signal, handler);
    }
  }
  // At its exit, `bun run webui` removes the scratch home it ran with. A test worker goes on.
  for (const handler of process.listeners('exit').filter((added) => !exitHandlers.includes(added))) {
    process.removeListener('exit', handler);
    handler(0);
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const name of Object.keys(process.env)) if (!(name in environment)) delete process.env[name];
  Object.assign(process.env, environment);
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 5 });
});

/** Run an entry point until it is ready or has given up, with its output and listeners in `events`. */
async function run(entry: string, args: string[], prepare?: (host: Host) => void): Promise<Host> {
  const { keepListenersLocal, replaceHost } = await import('../../../packages/web-host/tests/fixtures/studioHost');
  const host = replaceHost();
  events = host.events;
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...parts) => void events.push(parts.join(' ')));
  }
  keepListenersLocal(events);
  prepare?.(host);
  process.argv = ['node', entry, ...args, '--port', '0', '--static-dir', directory];
  await import(entry);
  await vi.waitFor(() => expect(exits.length > 0 || events.includes('Press Ctrl+C to stop.')).toBe(true), 8000);
  return host;
}
type Host = ReturnType<(typeof import('../../../packages/web-host/tests/fixtures/studioHost'))['replaceHost']>;

/** Ask the running entry point to stop, as Ctrl+C does. */
async function stop(host: Host): Promise<void> {
  const added = process.listeners('SIGINT').filter((handler) => !handlers.get('SIGINT')!.includes(handler));
  for (const handler of added) handler('SIGINT');
  await vi.waitFor(() => expect(host.running()).toBe(false), 8000);
  await vi.waitFor(() => expect(exits).toEqual([0]), 8000);
}

const listeners = (): string[] => events.filter((event) => event.startsWith('listen '));
const at = (part: string): number => events.findIndex((event) => event.includes(part));

describe.each([
  { command: 'aelix-studio-web start', entry: STANDALONE, args: ['start'], reset: () => 'bun run resetpass' },
  {
    command: 'bun run webui',
    entry: DEVELOPMENT,
    args: [],
    // Its default is a temporary profile, so the command names the data directory in use.
    reset: () => `bun run resetpass --data-dir ${path.join(directory, 'data')}`,
  },
])('$command', ({ entry, args, reset }) => {
  it('gives a new operator a password before other devices can connect', async () => {
    const host = await run(entry, [...args, '--remote']);
    expect(at(`Generated initial admin password: ${host.password}`)).toBeGreaterThan(-1);
    expect(at('listen 0.0.0.0')).toBeGreaterThan(at('Generated initial admin password'));
    await stop(host);
  });

  it('gives up network access when the operator cannot get a password', async () => {
    const host = await run(entry, [...args, '--remote'], ({ replies }) => {
      replies.set('/api/webui/reset-password', { status: 500 });
    });
    expect(exits).toEqual([1]);
    expect(listeners()).toEqual([]);
    expect(host.running()).toBe(false);
  });

  it('still opens on this computer when the operator cannot get a password', async () => {
    const host = await run(entry, args, ({ replies }) => {
      replies.set('/api/webui/reset-password', { status: 500 });
    });
    expect(listeners()).toEqual(['listen 127.0.0.1', 'listen ::1']);
    expect(at(`run \`${reset()}\``)).toBeGreaterThan(-1);
    await stop(host);
  });
});

describe('aelix-studio-web', () => {
  it('does not serve other devices without a backend', async () => {
    vi.stubEnv('AIONUI_BACKEND_BIN', path.join(directory, 'missing-host'));
    await run(STANDALONE, ['start', '--remote']);
    expect(exits).toEqual([1]);
    expect(listeners()).toEqual([]);
    expect(at('network access needs the backend')).toBeGreaterThan(-1);
  });

  it('resets the password only through the host, which refuses while the WebUI runs', async () => {
    const { spawnSync: runHost } = (await import('node:child_process')) as { spawnSync: typeof spawnSync };
    process.argv = ['node', STANDALONE, 'resetpass', '--password-stdin'];
    const exitCode = process.exitCode;
    await import(STANDALONE);
    await vi.waitFor(() => expect(runHost).toHaveBeenCalledOnce());
    process.exitCode = exitCode;
    expect(vi.mocked(runHost).mock.calls[0][1]).toEqual([
      '--data-dir',
      path.join(directory, 'data'),
      'user',
      'set-password',
      '--require-stopped',
      '--password-stdin',
    ]);
  });
});
