/** One Studio window for `realHost.ts`: the product's S3 transport, driver and reducer on their own socket. */
import { registerDesktopBackendFetcher } from '@/common/adapter/desktopBackendFetch';
import {
  createHostChildRecordsTransport,
  startChildRecords,
  type ChildRecordsDriver,
} from '@/renderer/services/runtime/ChildRecords';

export type WindowCommand =
  | { type: 'start'; base: string; auth: string; conversationId: string }
  | { type: 'call'; method: Exclude<keyof ChildRecordsDriver, 'getState'>; args: unknown[] }
  /** Send the next POST that contains `match`, but lose its reply. */
  | { type: 'loseReply'; match: string }
  | { type: 'closeSocket' };
export type WindowEvent =
  | { type: 'state'; state: ReturnType<ChildRecordsDriver['getState']> }
  | { type: 'sent'; path: string; body: Record<string, unknown> }
  | { type: 'log'; line: string };

const port = globalThis as unknown as {
  postMessage: (event: WindowEvent) => void;
  onmessage: ((event: { data: WindowCommand }) => void) | null;
};
for (const level of ['debug', 'log', 'info', 'warn', 'error'] as const) {
  console[level] = (...args: unknown[]) => port.postMessage({ type: 'log', line: args.map(String).join(' ') });
}

const lose: string[] = [];
let socket: WebSocket | undefined;
let driver: ChildRecordsDriver | undefined;

function start({ base, auth, conversationId }: Extract<WindowCommand, { type: 'start' }>): void {
  // What Electron adds for its own document: the backend port and the launch credential.
  Object.assign(globalThis, { window: { __backendPort: Number(new URL(base).port) } });
  const options = { headers: { 'x-aionui-studio-auth': auth, origin: base } };
  globalThis.WebSocket = new Proxy(globalThis.WebSocket, {
    construct: (Plain, [url]: [string]) => (socket = new Plain(url, options as unknown as string[])),
  });
  registerDesktopBackendFetcher(async (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set('x-aionui-studio-auth', auth);
    const { pathname } = new URL(url);
    const text = typeof init?.body === 'string' ? init.body : '';
    if (init?.method === 'POST') port.postMessage({ type: 'sent', path: pathname, body: JSON.parse(text) });
    const response = await fetch(url, { ...init, headers });
    const lost = init?.method === 'POST' ? lose.findIndex((match) => (pathname + text).includes(match)) : -1;
    if (lost < 0) return response;
    lose.splice(lost, 1);
    await response.arrayBuffer();
    throw new TypeError('fixture reply loss');
  });
  driver = startChildRecords({
    conversationId,
    transport: createHostChildRecordsTransport(),
    onChange: (state) => port.postMessage({ type: 'state', state }),
  });
}

port.onmessage = ({ data }) => {
  if (data.type === 'start') start(data);
  else if (data.type === 'loseReply') lose.push(data.match);
  else if (data.type === 'closeSocket') socket?.close();
  else if (driver) (driver[data.method] as (...args: unknown[]) => unknown)(...data.args);
};
