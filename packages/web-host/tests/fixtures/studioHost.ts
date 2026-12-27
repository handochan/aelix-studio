/**
 * A stand-in for the host that applies the access rules of its Studio boundary
 * (aelix-studio-host: crates/aionui-app/src/router/studio_auth.rs and crates/aionui-auth).
 * Studio's own launcher starts it, so the launch credential, the WebUI listener and the host
 * meet here as they do in the app.
 *
 * It differs from the pinned aelix.14 in one thing: its QR page sends `qr_token`, the field that the
 * host's API accepts, as the next host release does. The page of aelix.14 sends another name, so a
 * scanned code does not sign the phone in there.
 *
 * The test file must make `spawn` replaceable:
 *
 *   vi.mock('node:child_process', async (importOriginal) => {
 *     const actual = await importOriginal<typeof import('node:child_process')>();
 *     return { ...actual, spawn: vi.fn(actual.spawn) };
 *   });
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { PassThrough, type Duplex } from 'node:stream';
import { text } from 'node:stream/consumers';
import { vi } from 'vitest';

const PUBLIC_ROUTES = new Set([
  'GET /health',
  'GET /qr-login',
  'POST /login',
  'POST /api/auth/qr-login',
  'POST /api/auth/refresh',
]);

/** What a phone opens after scanning the code: the page exchanges the token by itself. */
const QR_LOGIN_PAGE = `<!doctype html>
<title>QR Login</title>
<p id="status">Processing login...</p>
<script>
  fetch('/api/auth/qr-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ qr_token: new URLSearchParams(location.search).get('token') }),
  });
</script>`;

type Reply = { status: number; body?: unknown };

export type StudioHost = {
  /** Requests that reached the host and addresses the WebUI asked to listen on, in order. */
  events: string[];
  /** The operator's password; undefined on a fresh data directory. */
  password: string | undefined;
  /** Client preferences, as /api/settings/client stores them. */
  settings: Record<string, unknown>;
  /** Replies that replace the host's own, by path. */
  replies: Map<string, Reply>;
  /** What the host waits for before it answers, by path. */
  waits: Map<string, Promise<unknown>>;
  /** Whether a launched host process is still running. */
  running: () => boolean;
};

/** Launch this host instead of the binary that the code under test resolves. */
export function replaceHost(): StudioHost {
  const children = new Map<number, () => void>();
  const host: StudioHost = {
    events: [],
    password: undefined,
    settings: {},
    replies: new Map(),
    waits: new Map(),
    running: () => children.size > 0,
  };

  const kill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    const exit = children.get(Math.abs(pid));
    if (!exit) return kill(pid, signal);
    exit();
    return true;
  });

  // Above every real process id, so a missed signal reaches nothing.
  let nextPid = 2 ** 30;
  const launch = ((file: string, args: readonly string[] = []) => {
    const pid = nextPid++;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const streams = { stdin, stdout, stderr: new PassThrough() };
    const child = Object.assign(new EventEmitter(), { ...streams, pid, unref: () => undefined });
    const exited = (): void => {
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    };
    if (file === 'taskkill') {
      children.get(Number(args[args.indexOf('/PID') + 1]))?.();
      setImmediate(exited);
      return child as unknown as ChildProcess;
    }

    const sockets = new Set<Duplex>();
    const server = http.createServer();
    children.set(pid, () => {
      children.delete(pid);
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      server.close();
      setImmediate(exited);
    });
    void text(stdin).then((credential) => {
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as AddressInfo;
        serveStudioHost(host, server, sockets, port, credential);
        stdout.write(`AIONCORE_LISTENING ${JSON.stringify({ port })}\nAIONCORE_READY\n`);
      });
    });
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;
  vi.mocked(spawn).mockImplementation(launch);
  return host;
}

/** A header's value if it was sent exactly once. */
function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === 'string' ? value : undefined;
}

function cookie(req: IncomingMessage, name: string): string | undefined {
  return header(req, 'cookie')
    ?.split('; ')
    .find((field) => field.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

function serveStudioHost(
  host: StudioHost,
  server: http.Server,
  sockets: Set<Duplex>,
  port: number,
  credential: string
): void {
  const authority = `127.0.0.1:${port}`;
  const sessions = new Set<string>();
  const refreshTokens = new Set<string>();
  const qrTokens = new Set<string>();
  const token = (): string => randomBytes(16).toString('hex');

  /** The host's `admit` middleware: who is asking, or the status that refuses them. */
  const admit = (
    req: IncomingMessage,
    path: string,
    websocket: boolean
  ): 'desktop' | 'operator' | 'anyone' | number => {
    if (header(req, 'host') !== authority) return 403;
    const supplied = header(req, 'x-aionui-studio-auth');
    if (supplied !== undefined && supplied !== credential) return 401;
    const origin = header(req, 'origin');
    const ownOrigin = origin === `http://${authority}`;
    if (supplied !== undefined) return (origin !== undefined || websocket) && !ownOrigin ? 403 : 'desktop';
    if (path.startsWith('/api/webui/') || path.startsWith('/api/auth/internal/')) return 403;
    const site = header(req, 'sec-fetch-site');
    if (site !== undefined && site !== 'none' && site !== 'same-origin') return 403;
    const reads = req.method === 'GET' || req.method === 'HEAD';
    if (origin === undefined ? websocket || !reads : !ownOrigin) return 403;
    if (!websocket && PUBLIC_ROUTES.has(`${req.method} ${path}`)) return 'anyone';
    return sessions.has(cookie(req, 'aionui-session') ?? '') ? 'operator' : 401;
  };

  const signIn = (res: ServerResponse): void => {
    const [session, refresh] = [token(), token()];
    sessions.add(session);
    refreshTokens.add(refresh);
    res.setHeader('set-cookie', [
      `aionui-session=${session}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
      `aionui-refresh=${refresh}; Path=/api/auth/refresh; HttpOnly; SameSite=Lax; Max-Age=2592000`,
    ]);
  };

  const answer = async (req: IncomingMessage, res: ServerResponse): Promise<Reply> => {
    const path = (req.url ?? '').split('?', 1)[0];
    host.events.push(`${req.method} ${path}`);
    const replaced = host.replies.get(path);
    if (replaced) return replaced;
    const who = admit(req, path, false);
    if (typeof who === 'number') return { status: who, body: { success: false } };
    const body = req.method === 'GET' ? {} : (JSON.parse((await text(req)) || '{}') as Record<string, unknown>);

    switch (`${req.method} ${path}`) {
      case 'GET /api/auth/status':
        return { status: 200, body: { success: true, needs_setup: !host.password, user_count: 1 } };
      case 'POST /api/webui/reset-password':
        host.password = token();
        return { status: 200, body: { success: true, data: { new_password: host.password } } };
      case 'POST /api/webui/generate-qr-token': {
        const qrToken = token();
        qrTokens.add(qrToken);
        return { status: 200, body: { success: true, data: { token: qrToken, expires_at_ms: Date.now() + 300_000 } } };
      }
      case 'GET /api/auth/internal/users/system':
        return { status: 200, body: { success: true, data: { username: 'admin' } } };
      case 'GET /qr-login':
        res.setHeader('content-type', 'text/html');
        return { status: 200, body: QR_LOGIN_PAGE };
      case 'POST /api/auth/qr-login':
        if (typeof body.qr_token !== 'string') return { status: 400, body: { success: false } };
        if (!qrTokens.delete(body.qr_token)) return { status: 401, body: { success: false } };
        break;
      case 'POST /login':
        if (!host.password || body.username !== 'admin' || body.password !== host.password) {
          return { status: 401, body: { success: false } };
        }
        break;
      case 'POST /api/auth/refresh':
        if (!refreshTokens.delete(cookie(req, 'aionui-refresh') ?? ''))
          return { status: 401, body: { success: false } };
        break;
      case 'POST /logout':
        sessions.delete(cookie(req, 'aionui-session') ?? '');
        res.setHeader('set-cookie', 'aionui-session=; Path=/; HttpOnly; Max-Age=0');
        return { status: 200, body: { success: true } };
      case 'GET /api/settings/client':
      case 'PUT /api/settings/client':
        Object.assign(host.settings, body);
        return { status: 200, body: { success: true, data: host.settings } };
      case 'GET /api/auth/user':
        return { status: 200, body: { success: true, user: { id: 'system_default_user', username: 'admin' } } };
      default:
        return { status: 200, body: { success: true, data: {} } };
    }
    signIn(res);
    return { status: 200, body: { success: true, user: { id: 'system_default_user', username: 'admin' } } };
  };

  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    void answer(req, res).then(async ({ status, body }) => {
      await host.waits.get((req.url ?? '').split('?', 1)[0]);
      if (!res.hasHeader('content-type')) res.setHeader('content-type', 'application/json');
      res.writeHead(status).end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
    const path = (req.url ?? '').split('?', 1)[0];
    host.events.push(`UPGRADE ${path}`);
    const who = admit(req, path, true);
    if (typeof who === 'number') {
      socket.end(`HTTP/1.1 ${who} ${http.STATUS_CODES[who]}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.once('error', () => socket.destroy());
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  });
}

/**
 * Add to `events` every address the WebUI listener asks for, as `listen <host>`, and keep all of
 * them on this machine: tests must never open the network of the machine they run on.
 */
export function keepListenersLocal(events: string[] = []): string[] {
  const listen = net.Server.prototype.listen;
  vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server, ...args: unknown[]) {
    const [options, ...rest] = args;
    if (options && typeof options === 'object' && 'host' in options) {
      events.push(`listen ${String(options.host)}`);
      if (options.host === '0.0.0.0') args = [{ ...options, host: '127.0.0.1' }, ...rest];
    }
    return Reflect.apply(listen, this, args) as net.Server;
  });
  return events;
}

/** A loopback port that nothing listens on. */
export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Whether something on this machine accepts a connection at `port`. */
export function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

type RequestHeaders = Record<string, string>;
export type HttpReply = { status: number; headers: http.IncomingHttpHeaders; body: string };

/** One request to the WebUI listener with exactly these headers, on a connection of its own. */
export function send(
  port: number,
  method: string,
  path: string,
  headers: RequestHeaders,
  body?: unknown
): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        agent: false,
        method,
        path,
        headers: { ...headers, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
      },
      (res) => {
        text(res).then((reply) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: reply }), reject);
      }
    );
    req.once('error', reject);
    req.end(payload);
  });
}

/** The status a WebSocket upgrade gets from the WebUI listener. An opened socket is closed again. */
export function upgrade(port: number, path: string, headers: RequestHeaders): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      agent: false,
      path,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': randomBytes(16).toString('base64'),
        ...headers,
      },
    });
    req.once('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.once('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.once('error', reject);
    req.end();
  });
}

/** The Cookie header a browser would send after this reply. */
export function cookiesFrom(reply: HttpReply): string {
  return (reply.headers['set-cookie'] ?? []).map((value) => value.split(';', 1)[0]).join('; ');
}
