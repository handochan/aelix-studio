/** How Studio's own processes reach the host on this computer. */

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http, { type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { fetchHost } from '../src/studio-auth/request.js';

const servers: http.Server[] = [];

/** A server on this computer, with every request it gets. */
async function serve(answer: RequestListener): Promise<{ port: number; requests: string[] }> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    answer(req, res);
  });
  server.on('upgrade', (req, socket) => {
    requests.push(`UPGRADE ${req.url}`);
    socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  });
  server.on('connect', (req, socket) => {
    requests.push(`CONNECT ${req.url}`);
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { port: (server.address() as AddressInfo).port, requests };
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

describe('connections to the host', () => {
  // Bun runs the standalone WebUI, and Node runs in the desktop app.
  it.each([
    { runtime: 'Bun', command: 'bun', options: [] },
    { runtime: 'Node', command: process.execPath, options: ['--import', 'tsx'] },
  ])('are direct in $runtime whatever proxy the environment names', { timeout: 60_000 }, async (run) => {
    const staticDir = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-host-connection-'));
    try {
      const host = await serve((req, res) => {
        const user = { success: true, needs_setup: false, user: { id: 'system_default_user' } };
        res.setHeader('content-type', 'application/json').end(JSON.stringify(user));
      });
      const proxy = await serve((_req, res) => res.writeHead(502).end());
      const env: NodeJS.ProcessEnv = { ...process.env, NODE_USE_ENV_PROXY: '1' };
      for (const name of ['NO_PROXY', 'no_proxy']) delete env[name];
      for (const name of ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
        env[name] = `http://127.0.0.1:${proxy.port}`;
      }

      const script = fileURLToPath(new URL('./fixtures/hostConnections.ts', import.meta.url));
      const child = spawn(run.command, [...run.options, script, String(host.port), staticDir], { env });
      const [output, errors] = await Promise.all([text(child.stdout), text(child.stderr)]);

      expect(output.trim().split('\n').at(-1), errors).toBe(
        JSON.stringify({ passedOn: 200, webSocket: 101, facade: 400 })
      );
      expect(host.requests).toEqual([
        'GET /api/auth/status',
        'GET /api/system/info',
        'UPGRADE /ws',
        'GET /api/auth/user',
      ]);
      expect(proxy.requests).toEqual([]);
    } finally {
      await fs.rm(staticDir, { recursive: true, force: true });
    }
  });
});

describe('fetchHost', () => {
  // http.request sends the body of these two differently.
  it.each(['POST', 'DELETE'])('sends and returns what fetch does for a %s', async (method) => {
    let received: unknown;
    const { port } = await serve((req, res) => {
      void text(req).then((body) => {
        received = {
          method: req.method,
          url: req.url,
          type: req.headers['content-type'],
          length: req.headers['content-length'],
          mark: req.headers.mark,
          body,
        };
        res.writeHead(201, 'Made', { 'content-type': 'application/json', 'set-cookie': ['a=1', 'b=2'] });
        res.end('{"made":"한글"}');
      });
    });
    const reply = await fetchHost(`http://127.0.0.1:${port}/api/things?x=1`, {
      method,
      headers: { 'Content-Type': 'application/json', Mark: 'yes' },
      body: JSON.stringify({ name: '이름' }),
    });
    expect(received).toEqual({
      method,
      url: '/api/things?x=1',
      type: 'application/json',
      length: '17',
      mark: 'yes',
      body: '{"name":"이름"}',
    });
    expect([reply.ok, reply.status, reply.statusText]).toEqual([true, 201, 'Made']);
    expect(reply.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    expect(await reply.json()).toEqual({ made: '한글' });
  });

  it('returns a redirect instead of following it', async () => {
    const elsewhere = await serve((_req, res) => res.end());
    const { port } = await serve((_req, res) =>
      res.writeHead(307, { location: `http://127.0.0.1:${elsewhere.port}/` }).end()
    );
    const reply = await fetchHost(`http://127.0.0.1:${port}/`);
    expect([reply.ok, reply.status]).toEqual([false, 307]);
    expect(elsewhere.requests).toEqual([]);
  });

  it('rejects like fetch when nothing answers at the port', async () => {
    const { port } = await serve((_req, res) => res.end());
    const closed = servers.pop()!;
    await new Promise((resolve) => closed.close(resolve));
    const error = await fetchHost(`http://127.0.0.1:${port}/`).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as TypeError).cause).toMatchObject({ code: 'ECONNREFUSED' });
  });

  it.each([
    ['before its answer', () => undefined],
    ['in the middle of its answer', (res: http.ServerResponse) => void res.writeHead(200).write('{"needs_')],
  ])('stops waiting for a host that falls silent %s', async (_when, answer) => {
    const { port } = await serve((_req, res) => answer(res));
    const waiting = fetchHost(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(100) });
    await expect(waiting).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});
