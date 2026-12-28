/**
 * Who may use the WebUI, checked on the real listener with a host behind it.
 *
 * The host is a stand-in with the pinned host's access rules. To run the sign-in, WebSocket, Origin
 * and QR checks against a real host as well, name its binary:
 *
 *   AELIX_STUDIO_TEST_HOST=/path/to/aelix-studio-host bunx vitest run packages/web-host/tests/webui-access.test.ts
 */

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os, { networkInterfaces } from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchStudioBackend,
  OperatorPasswordRequiredError,
  startStaticServer,
  startWebHost,
  type WebHostHandle,
  type WebHostOptions,
} from '../src/index.js';
import {
  accepts,
  cookiesFrom,
  freePort,
  type HttpReply,
  keepListenersLocal,
  send,
  type StudioHost,
  upgrade,
  replaceHost,
} from './fixtures/studioHost.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, networkInterfaces: vi.fn(() => ({})) };
});

const LAN_ADDRESS = '192.168.40.23';
const REAL_HOST = process.env.AELIX_STUDIO_TEST_HOST;
const realSpawn = vi.mocked(spawn).getMockImplementation()!;
let directory = '';

async function makeDirectory(): Promise<void> {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-webui-access-'));
  await fs.mkdir(path.join(directory, 'static'));
  await fs.writeFile(path.join(directory, 'static', 'index.html'), '<!doctype html><title>Studio</title>');
  for (const name of ['HOME', 'USERPROFILE', 'CFFIXED_USER_HOME']) vi.stubEnv(name, path.join(directory, 'home'));
  vi.stubEnv('AELIX_STUDIO_ORIGIN', undefined);
  vi.spyOn(console, 'log').mockReturnValue(undefined);
  vi.spyOn(console, 'info').mockReturnValue(undefined);
  vi.spyOn(console, 'error').mockReturnValue(undefined);
  vi.mocked(networkInterfaces).mockReturnValue({
    lan: [{ address: LAN_ADDRESS, family: 'IPv4', internal: false, netmask: '255.255.255.0', cidr: null, mac: '' }],
  });
}

async function removeDirectory(): Promise<void> {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 5 });
}

function open(options: Partial<WebHostOptions> = {}, hostBinary = 'studio-host'): Promise<WebHostHandle> {
  return startWebHost({
    app: { version: '0.0.0', isPackaged: false, resourcesPath: '', userDataPath: path.join(directory, 'user') },
    staticDir: path.join(directory, 'static'),
    dataDir: path.join(directory, 'data'),
    port: 0,
    backend: { kind: 'ownBackend', resolveBackend: () => hostBinary },
    ...options,
  });
}

/** A call only Studio itself can make: it carries the credential the host was launched with. */
async function asStudio<T>(backendPort: number, route: string): Promise<T> {
  const reply = await fetchStudioBackend(`http://127.0.0.1:${backendPort}${route}`, { method: 'POST' });
  expect(reply.status).toBe(200);
  return ((await reply.json()) as { data: T }).data;
}
const setPassword = (backendPort: number): Promise<{ new_password: string }> =>
  asStudio(backendPort, '/api/webui/reset-password');

describe('WebUI network access and the operator password', () => {
  let host: StudioHost;
  let webui: WebHostHandle | undefined;

  beforeEach(async () => {
    await makeDirectory();
    host = replaceHost();
    keepListenersLocal(host.events);
  });
  afterEach(async () => {
    await webui?.stop();
    webui = undefined;
    await removeDirectory();
  });

  const listeners = (): string[] => host.events.filter((event) => event.startsWith('listen '));
  /** When the operator got a password, and when which listener opened. */
  const passwordAndListeners = (): string[] =>
    host.events.filter((event) => event === 'POST /api/webui/reset-password' || event.startsWith('listen '));

  it('opens nothing for other devices while the operator has no password', async () => {
    await expect(open({ allowRemote: true })).rejects.toBeInstanceOf(OperatorPasswordRequiredError);
    expect(listeners()).toEqual([]);
    expect(host.running()).toBe(false);
  });

  it('lets a new operator register before anything can connect', async () => {
    const port = await freePort();
    let reachedEarly = false;
    webui = await open({
      port,
      allowRemote: true,
      beforeListen: async (backendPort) => {
        reachedEarly = await accepts(port);
        await setPassword(backendPort);
      },
    });
    expect(reachedEarly).toBe(false);
    expect(passwordAndListeners()).toEqual(['POST /api/webui/reset-password', 'listen 0.0.0.0', 'listen ::1']);
    expect(webui.networkUrl).toBe(`http://${LAN_ADDRESS}:${port}`);
  });

  it('opens at once for an operator who already has a password', async () => {
    host.password = 'chosen earlier';
    webui = await open({ allowRemote: true });
    expect(listeners()).toEqual(['listen 0.0.0.0', 'listen ::1']);
  });

  it.each([
    ['an error', { status: 500, body: { success: true, needs_setup: false } }],
    ['no JSON', { status: 200, body: 'starting' }],
    ['no answer about the account', { status: 200, body: { success: true } }],
  ])('stays closed to other devices when the host replies with %s', async (_reply, reply) => {
    host.password = 'chosen earlier';
    host.replies.set('/api/auth/status', reply);
    await expect(open({ allowRemote: true })).rejects.toBeInstanceOf(OperatorPasswordRequiredError);
    expect(listeners()).toEqual([]);
  });

  it('stays closed to other devices when the host never replies', async () => {
    host.password = 'chosen earlier';
    host.waits.set('/api/auth/status', new Promise(() => {}));
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadlines = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(Math.min(ms, 50)));
    await expect(open({ allowRemote: true })).rejects.toBeInstanceOf(OperatorPasswordRequiredError);
    expect(deadlines).toHaveBeenCalledExactlyOnceWith(10_000);
    expect(listeners()).toEqual([]);
  });

  it('counts a configured reverse proxy as network access', async () => {
    vi.stubEnv('AELIX_STUDIO_ORIGIN', 'https://studio.example.test');
    await expect(open()).rejects.toBeInstanceOf(OperatorPasswordRequiredError);
    expect(listeners()).toEqual([]);

    vi.stubEnv('AELIX_STUDIO_ORIGIN', 'http://localhost:8080');
    webui = await open();
    expect(listeners()).toEqual(['listen 127.0.0.1', 'listen ::1']);
  });

  it('opens on this computer alone by default, with or without a password', async () => {
    webui = await open();
    expect(listeners()).toEqual(['listen 127.0.0.1', 'listen ::1']);
    expect(webui.networkUrl).toBeUndefined();
  });

  it('answers for a missing backend itself and refuses network access without one', async () => {
    const staticDir = path.join(directory, 'static');
    await expect(startStaticServer({ staticDir, backendPort: 0, port: 0, allowRemote: true })).rejects.toBeInstanceOf(
      OperatorPasswordRequiredError
    );

    const server = await startStaticServer({ staticDir, backendPort: 0, port: 0 });
    const request = vi.spyOn(http, 'request');
    try {
      const headers = { host: new URL(server.localUrl).host, origin: server.localUrl };
      expect((await send(server.port, 'POST', '/login', headers, { password: 'typed here' })).status).toBe(502);
      expect((await send(server.port, 'GET', '/api/system/info', headers)).status).toBe(502);
      expect(await upgrade(server.port, '/ws', headers)).toBe(502);
      // These three requests themselves: the listener passes none of them on. A health check of an earlier test can
      // still run on a slow machine. It names its own host in a URL, and the port of a missing backend is 0.
      const ports = request.mock.calls
        .filter(([target]) => typeof target !== 'string' || new URL(target).port === '0')
        .map(([options]) => (options as http.RequestOptions).port);
      expect(ports).toEqual([server.port, server.port, server.port]);
    } finally {
      await server.stop();
    }
  });
});

describe.each([
  { host: 'the stand-in host', binary: undefined, startMs: 10_000 },
  ...(REAL_HOST ? [{ host: 'the pinned host', binary: REAL_HOST, startMs: 120_000 }] : []),
])('WebUI requests to $host', ({ binary, startMs }) => {
  describe.each([
    { access: 'on this computer only', allowRemote: false },
    { access: 'with network access on', allowRemote: true },
  ])('$access', ({ allowRemote }) => {
    let webui: WebHostHandle;
    let password: string;
    let page: { host: string; origin: string };
    let session: Promise<string> | undefined;

    beforeAll(async () => {
      await makeDirectory();
      if (binary) vi.mocked(spawn).mockImplementation(realSpawn);
      else replaceHost();
      keepListenersLocal();
      webui = await open(
        {
          allowRemote,
          beforeListen: async (backendPort) => void ({ new_password: password } = await setPassword(backendPort)),
        },
        binary
      );
      // The page another device has open names the LAN address, not this computer.
      const origin = allowRemote ? webui.networkUrl! : webui.localUrl;
      page = { host: new URL(origin).host, origin };
      session = undefined;
    }, startMs);
    afterAll(async () => {
      await webui?.stop();
      await removeDirectory();
    }, 30_000);

    const signIn = async (): Promise<string> => {
      const reply = await send(webui.port, 'POST', '/login', page, { username: 'admin', password, remember: false });
      expect(reply.status).toBe(200);
      return cookiesFrom(reply);
    };
    /** Headers of a page where the operator is signed in. */
    const signedIn = async (): Promise<{ host: string; origin: string; cookie: string }> => ({
      ...page,
      cookie: await (session ??= signIn()),
    });
    const readUser = async (headers: Record<string, string>): Promise<number> =>
      (await send(webui.port, 'GET', '/api/auth/user', headers)).status;

    it.each(['/api/auth/user', '/api/auth/status', '/api/system/info', '/api/settings/client', '/api/conversations'])(
      'refuses GET %s without a sign-in',
      async (route) => {
        expect((await send(webui.port, 'GET', route, page)).status).toBe(401);
        const forged = { ...page, cookie: 'aelix-studio-session=forged; aionui-session=forged' };
        expect((await send(webui.port, 'GET', route, forged)).status).toBe(401);
      }
    );

    it('refuses to change anything without a sign-in', async () => {
      expect((await send(webui.port, 'POST', '/api/conversations', page, {})).status).toBe(401);
      expect((await send(webui.port, 'PUT', '/api/settings/client', page, {})).status).toBe(401);
    });

    it.each(['/ws', '/api/stt/stream'])('refuses a WebSocket on %s without a sign-in', async (route) => {
      expect(await upgrade(webui.port, route, page)).toBe(401);
      expect(await upgrade(webui.port, route, { ...page, cookie: 'aelix-studio-session=forged' })).toBe(401);
    });

    it('refuses a wrong password', async () => {
      const reply = await send(webui.port, 'POST', '/login', page, { username: 'admin', password: 'not the password' });
      expect(reply.status).toBe(401);
      expect(cookiesFrom(reply)).not.toContain('aelix-studio-session=');
    });

    it('serves the API and the WebSocket to the signed-in operator', async () => {
      const operator = await signedIn();
      expect(await readUser(operator)).toBe(200);
      expect((await send(webui.port, 'GET', '/api/system/info', operator)).status).toBe(200);
      expect(await upgrade(webui.port, '/ws', operator)).toBe(101);
    });

    it.each([
      ['POST', '/api/webui/reset-password'],
      ['POST', '/api/webui/change-password'],
      ['POST', '/api/webui/generate-qr-token'],
      ['POST', '/api/auth/internal/users/system/credentials'],
      ['GET', '/api/auth/internal/users/system'],
    ])('keeps %s %s to Studio itself, even from a signed-in browser', async (method, route) => {
      const body = method === 'POST' ? { new_password: 'taken over by a browser' } : undefined;
      const claim = { 'x-aionui-studio-auth': 'f'.repeat(64) };
      for (const headers of [page, { ...page, ...claim }, { ...(await signedIn()), ...claim }]) {
        expect((await send(webui.port, method, route, headers, body)).status).toBe(403);
      }
    });

    it('refuses the operator session to pages from another site', async () => {
      const operator = await signedIn();
      const elsewhere = [
        { ...operator, origin: 'https://attacker.example' },
        { ...operator, origin: 'null' },
        { host: operator.host, cookie: operator.cookie },
        { ...operator, 'sec-fetch-site': 'cross-site' },
        { ...operator, 'sec-fetch-site': 'same-site' },
      ];
      for (const headers of elsewhere) {
        expect((await send(webui.port, 'PUT', '/api/settings/client', headers, {})).status).toBe(403);
        expect(await upgrade(webui.port, '/ws', headers)).toBe(403);
      }
    });

    it('refuses the operator session under a host name it does not serve', async () => {
      const rebound = `attacker.example:${webui.port}`;
      const headers = { ...(await signedIn()), host: rebound, origin: `http://${rebound}` };
      expect(await readUser(headers)).toBe(403);
      expect(await upgrade(webui.port, '/ws', headers)).toBe(403);
    });

    /** Scan a QR code: open its page as a phone does and return the reply to what the page sends by itself. */
    const scan = async (token: string, headers: Record<string, string> = page): Promise<HttpReply> => {
      const opened = await send(webui.port, 'GET', `/qr-login?token=${token}`, { host: page.host });
      expect(opened.status).toBe(200);
      return new Promise((resolve, reject) => {
        const { window } = new JSDOM(opened.body, {
          url: `${page.origin}/qr-login?token=${token}`,
          runScripts: 'dangerously',
          beforeParse: (phone) => {
            phone.fetch = (async (route: string, init: { method: string; body: string }) => {
              const reply = send(webui.port, init.method, route, headers, JSON.parse(init.body));
              reply.then(resolve, reject).finally(() => window.close());
              return new Promise(() => undefined);
            }) as unknown as typeof fetch;
          },
        });
      });
    };
    const newCode = async (): Promise<string> =>
      (await asStudio<{ token: string }>(webui.backendPort, '/api/webui/generate-qr-token')).token;

    it('signs a phone in with a QR code', async () => {
      const reply = await scan(await newCode());
      expect(reply.status).toBe(200);
      const cookie = cookiesFrom(reply);
      expect(await readUser({ ...page, cookie })).toBe(200);
      expect(await upgrade(webui.port, '/ws', { ...page, cookie })).toBe(101);
    });

    it('accepts a QR code once, and only from its own page', async () => {
      const token = await newCode();
      expect((await scan(token, { ...page, origin: 'https://attacker.example' })).status).toBe(403);
      expect((await scan(token)).status).toBe(200);
      expect((await scan(token)).status).toBe(401);
    });

    it('stops serving a browser that signed out', async () => {
      const cookie = await signIn();
      expect((await send(webui.port, 'POST', '/logout', { ...page, cookie })).status).toBe(200);
      expect(await readUser({ ...page, cookie })).toBe(401);
      expect(await upgrade(webui.port, '/ws', { ...page, cookie })).toBe(401);
    });
  });
});
