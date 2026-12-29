/**
 * HTTP/WS bridge factory — drop-in replacement for bridge.buildProvider / bridge.buildEmitter
 * that routes calls to aioncore via REST API and WebSocket.
 *
 * Exported helpers produce objects with the same shape as the local IPC bridge,
 * so existing renderer code works without changes.
 */

import { readStudioCsrfToken, STUDIO_CSRF_ROUTE } from '@aionui/web-host/webui-cookies';
import { fetchFromDesktopOrBrowser } from './desktopBackendFetch';
import { refreshSession, WS_CLOSE_POLICY_VIOLATION } from './sessionRefresh';
import { onPageReturn } from '../platform/pageReturn';

// ---------------------------------------------------------------------------
// Base URL
// ---------------------------------------------------------------------------

declare global {
  interface Window {
    __backendPort?: number;
  }
}

/**
 * Resolve the backend port, honoring both renderer and main-process contexts.
 *
 * - Renderer (Electron): the preload bridge writes `window.__backendPort` before
 *   the first HTTP call, so reading from window is authoritative.
 * - Renderer (WebUI browser): no preload, so `window.__backendPort` is missing.
 *   Requests must go to the same origin that served the page; web-host's
 *   static-server reverse-proxies `/api/*` and upgrades `/ws` to the backend
 *   port. See getBaseUrl / getWsUrl below for the WebUI branch.
 * - Main process: `window` is undefined. `src/index.ts` writes the port to
 *   `globalThis.__backendPort` immediately after `backendManager.start()`
 *   resolves, so any main-process ipcBridge caller (e.g. the one-shot
 *   assistant migration hook) hits the correct port.
 * - Fallback `13400` only applies when neither is initialized — the request
 *   will still fail cleanly with ECONNREFUSED rather than masking the bug.
 */
function getBackendPort(): number {
  if (typeof window !== 'undefined' && (window as Window).__backendPort) {
    return (window as Window).__backendPort as number;
  }
  const g = globalThis as typeof globalThis & { __backendPort?: number };
  return g.__backendPort ?? 13400;
}

/**
 * WebUI (browser) mode: no Electron preload, so `window.__backendPort` is not
 * injected. Use same-origin URLs; web-host's static-server handles the reverse
 * proxy / WS upgrade to the backend.
 */
function isWebUiBrowserMode(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined' && !(window as Window).__backendPort;
}

export function getBaseUrl(): string {
  if (isWebUiBrowserMode()) {
    // Same-origin: calls like fetch(`${baseUrl}/api/foo`) resolve to `/api/foo`
    // on whatever host the page was served from.
    return '';
  }
  return `http://127.0.0.1:${getBackendPort()}`;
}

function getWsUrl(): string {
  if (isWebUiBrowserMode()) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws`;
  }
  return `ws://127.0.0.1:${getBackendPort()}/ws`;
}

// ---------------------------------------------------------------------------
// Structured backend error
// ---------------------------------------------------------------------------

// Keep response details off the instance, including in DevTools object previews.
const backendErrorResponses = new WeakMap<
  BackendHttpError,
  { code: string; backendMessage: string; details: unknown; body: unknown }
>();

/**
 * Error thrown by `httpRequest` when the backend returns a non-2xx response.
 * Carries the structured error envelope (`success: false, error, code`) so
 * callers can branch on `code` without parsing the stringified message.
 *
 * @example
 *   try { await ipcBridge.conversation.sendMessage.invoke(...); }
 *   catch (e) {
 *     if (isBackendHttpError(e) && e.code === 'CONVERSATION_ARCHIVED') { ... }
 *   }
 */
export class BackendHttpError extends Error {
  readonly status: number;

  constructor(params: { method: string; path: string; status: number; body: unknown }) {
    const { status, body } = params;
    let code = '';
    let backendMessage = '';
    let details: unknown;
    if (body && typeof body === 'object') {
      const b = body as { code?: unknown; error?: unknown; details?: unknown };
      if (typeof b.code === 'string') code = b.code;
      if (typeof b.error === 'string') backendMessage = b.error;
      details = b.details;
    } else if (typeof body === 'string') {
      backendMessage = body;
    }
    super(`Backend request failed (${status})`);
    this.name = 'BackendHttpError';
    this.status = status;
    backendErrorResponses.set(this, { code, backendMessage, details, body });
  }

  /** Machine-readable error code from the backend `ErrorResponse.code`, when present. */
  get code(): string {
    return backendErrorResponses.get(this)?.code ?? '';
  }

  /** Backend-provided human message, falling back to the raw body for text responses. */
  get backendMessage(): string {
    return backendErrorResponses.get(this)?.backendMessage ?? '';
  }

  /** Structured backend metadata from `ErrorResponse.details`, when present. */
  get details(): unknown {
    return backendErrorResponses.get(this)?.details;
  }

  /** Raw parsed body (object on JSON response, string on text/non-JSON). */
  get body(): unknown {
    return backendErrorResponses.get(this)?.body;
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return this.stack ?? this.toString();
  }
}

export function isBackendHttpError(error: unknown): error is BackendHttpError {
  // Prefer instanceof — fast path in production/bundled contexts.
  if (error instanceof BackendHttpError) return true;
  // Fallback: vite-dev HMR can split the module across chunks, breaking
  // instanceof. Detect by duck-typing on the shape produced by our
  // constructor.
  if (
    error &&
    typeof error === 'object' &&
    'name' in error &&
    (error as { name: unknown }).name === 'BackendHttpError' &&
    'status' in error &&
    typeof (error as { status: unknown }).status === 'number' &&
    'code' in error &&
    typeof (error as { code: unknown }).code === 'string'
  ) {
    return true;
  }
  return false;
}

/** A transport failure while fetching the Host or reading its response body. */
export class BackendConnectionError extends TypeError {
  constructor(cause: TypeError) {
    super(cause.message, { cause });
    this.name = 'BackendConnectionError';
  }
}

// ---------------------------------------------------------------------------
// HTTP request helper
// ---------------------------------------------------------------------------

/**
 * Per-request overrides for `httpRequest`.
 *
 * `silentStatuses` lets known-soft failures (e.g. a runtime-scoped lookup
 * returning 404 before the agent has attached) log at debug level. The error
 * is still thrown so the caller's existing try/catch keeps working.
 */
export type HttpRequestOptions = {
  silentStatuses?: number[];
  /** Skip diagnostics and omit private error details from the rejection. */
  omitDiagnostics?: boolean;
  keepalive?: boolean;
  /** Total deadline for the initial request, refresh wait and optional replay. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Unloading pages can only send their departure once. */
  refreshAuth?: boolean;
  /** Extra request headers merged on top of the default `Content-Type`. */
  headers?: Record<string, string>;
  /** Add the WebUI token for the host's double-submit check. */
  csrf?: boolean;
};

const REFRESH_ENDPOINT = '/api/auth/refresh';

/**
 * Paths where a 401 is a genuine credential decision rather than an expired
 * session — refreshing and replaying them would be recursive or nonsensical.
 */
function isAuthEndpoint(path: string): boolean {
  return path.startsWith(REFRESH_ENDPOINT) || path === '/login' || path === '/logout';
}

/** As long as a call to the agent may take: the question can wait for one of the browser's few connections. */
const CSRF_TOKEN_TIMEOUT_MS = 125_000;

/** Ask the server which token the browser sends now. */
async function requestCsrfToken(): Promise<string> {
  try {
    const response = await fetch(STUDIO_CSRF_ROUTE, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(CSRF_TOKEN_TIMEOUT_MS),
    });
    const reply = response.ok ? ((await response.json()) as { token?: unknown }) : undefined;
    return typeof reply?.token === 'string' ? reply.token : '';
  } catch {
    // Without the token the host refuses the request, as it does without a cookie.
    return '';
  }
}

/**
 * The Studio token for the host's double-submit check. The page may be unable to read the cookie at
 * an IPv6 address; only there it has to ask the server and wait. The cookie stays the only place that
 * keeps the token, so resolve it anew for each request.
 */
export function resolveCoreCsrfToken(): string | Promise<string> {
  if (!isWebUiBrowserMode()) return '';
  const token = readStudioCsrfToken(document.cookie);
  return token || !window.location.hostname.startsWith('[') ? token : requestCsrfToken();
}

function rethrowBackendTransportError(error: unknown, signal?: AbortSignal): never {
  signal?.throwIfAborted();
  if (error instanceof TypeError) throw new BackendConnectionError(error);
  throw error;
}

async function sendHttpRequest(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
  options?: Pick<HttpRequestOptions, 'keepalive'>,
  signal?: AbortSignal
): Promise<Response> {
  const url = `${getBaseUrl()}${path}`;
  try {
    return await fetchFromDesktopOrBrowser(url, {
      method,
      headers,
      body,
      ...(options?.keepalive ? { keepalive: true } : {}),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    rethrowBackendTransportError(error, signal);
  }
}

function refreshWithinDeadline(signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  const refresh = refreshSession();
  if (!signal) return refresh;

  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void refresh.then((refreshed) => {
      signal.removeEventListener('abort', abort);
      resolve(refreshed);
    });
  });
}

export async function httpRequest<T>(
  method: string,
  path: string,
  body?: unknown,
  options?: HttpRequestOptions
): Promise<T> {
  const headers: Record<string, string> = {};

  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  if (options?.headers) {
    Object.assign(headers, options.headers);
  }

  const serializedBody = body === undefined ? undefined : JSON.stringify(body);
  if (!options?.omitDiagnostics) console.debug('[httpBridge] request', serializedBody?.length ?? 0);

  const deadline = options?.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
  const lifetime = options?.signal;
  const signal = deadline && lifetime ? AbortSignal.any([deadline, lifetime]) : (deadline ?? lifetime);
  signal?.throwIfAborted();
  if (options?.csrf) {
    const token = resolveCoreCsrfToken();
    const csrf = typeof token === 'string' ? token : await token;
    if (csrf) headers['x-csrf-token'] = csrf;
    signal?.throwIfAborted();
  }
  let response = await sendHttpRequest(method, path, headers, serializedBody, options, signal);

  // Expired access cookie → 401. Attempt one silent session refresh, then replay
  // the original request — the WebUI half of the #4124 fix. refreshSession() is a
  // no-op outside browser mode and single-flights concurrent 401s into one POST.
  // The auth endpoints themselves are skipped to avoid recursion.
  if (response.status === 401 && options?.refreshAuth !== false && !isAuthEndpoint(path)) {
    if (!options?.omitDiagnostics) console.debug('[httpBridge] session refresh', response.status);
    const refreshed = await refreshWithinDeadline(signal);
    if (refreshed) {
      if (!options?.omitDiagnostics) console.debug('[httpBridge] request replay', serializedBody?.length ?? 0);
      signal?.throwIfAborted();
      response = await sendHttpRequest(method, path, headers, serializedBody, options, signal);
    }
  }

  if (!response.ok) {
    if (options?.omitDiagnostics) {
      throw new BackendHttpError({ method, path: '[private request]', status: response.status, body: undefined });
    }
    // Response body can only be consumed once — read as text, then try JSON
    const rawText = await response.text().catch((error: unknown) => rethrowBackendTransportError(error, signal));
    let errorBody: unknown;
    try {
      errorBody = JSON.parse(rawText);
    } catch {
      errorBody = rawText;
    }
    const level = options?.silentStatuses?.includes(response.status) ? 'debug' : 'error';
    console[level]('[httpBridge] request failed', response.status, rawText.length);
    throw new BackendHttpError({ method, path, status: response.status, body: errorBody });
  }

  if (!options?.omitDiagnostics) console.debug('[httpBridge] request succeeded', response.status);

  const contentType = response.headers.get('Content-Type');
  if (!contentType?.includes('application/json')) {
    return undefined as T;
  }

  const json: unknown = await response.json().catch((error: unknown) => {
    signal?.throwIfAborted();
    if (error instanceof SyntaxError) throw new SyntaxError('Backend returned invalid JSON');
    rethrowBackendTransportError(error, signal);
  });
  // Backend wraps in { success, data, ... } — unwrap when present
  if (json && typeof json === 'object' && 'data' in json) {
    return json.data as T;
  }
  return json as T;
}

// ---------------------------------------------------------------------------
// Provider factories (same shape as bridge.buildProvider)
// ---------------------------------------------------------------------------

type ProviderLike<Data, Params> = {
  provider: (handler: (params: Params) => Promise<Data>) => void;
  invoke: Params extends undefined ? () => Promise<Data> : (params: Params) => Promise<Data>;
};

export function withResponseMap<Raw, Mapped, Params>(
  inner: ProviderLike<Raw, Params>,
  map: (data: Raw) => Mapped
): ProviderLike<Mapped, Params> {
  return {
    provider: () => {},
    invoke: (async (params?: Params) => {
      const raw = await (inner.invoke as (p?: Params) => Promise<Raw>)(params);
      return map(raw);
    }) as ProviderLike<Mapped, Params>['invoke'],
  };
}

export function httpGet<Data, Params = undefined>(
  path: string | ((params: Params) => string),
  options?: HttpRequestOptions | ((params: Params) => HttpRequestOptions)
): ProviderLike<Data, Params> {
  return {
    provider: () => {},
    invoke: (async (params?: Params) => {
      const resolvedPath = typeof path === 'function' ? path(params!) : path;
      const requestOptions = typeof options === 'function' ? options(params!) : options;
      return httpRequest<Data>('GET', resolvedPath, undefined, requestOptions);
    }) as ProviderLike<Data, Params>['invoke'],
  };
}

export function httpPost<Data, Params = undefined>(
  path: string | ((params: Params) => string),
  mapBody?: (params: Params) => unknown,
  options?: HttpRequestOptions | ((params: Params) => HttpRequestOptions)
): ProviderLike<Data, Params> {
  return {
    provider: () => {},
    invoke: (async (params?: Params) => {
      const resolvedPath = typeof path === 'function' ? path(params!) : path;
      const body = mapBody ? mapBody(params!) : params;
      const requestOptions = typeof options === 'function' ? options(params!) : options;
      return httpRequest<Data>('POST', resolvedPath, body, requestOptions);
    }) as ProviderLike<Data, Params>['invoke'],
  };
}

export function httpPut<Data, Params = undefined>(
  path: string | ((params: Params) => string),
  mapBody?: (params: Params) => unknown,
  mapHeaders?: (params: Params) => Record<string, string> | undefined
): ProviderLike<Data, Params> {
  return {
    provider: () => {},
    invoke: (async (params?: Params) => {
      const resolvedPath = typeof path === 'function' ? path(params!) : path;
      const body = mapBody ? mapBody(params!) : params;
      const headers = mapHeaders ? mapHeaders(params!) : undefined;
      return httpRequest<Data>('PUT', resolvedPath, body, headers ? { headers } : undefined);
    }) as ProviderLike<Data, Params>['invoke'],
  };
}

export function httpPatch<Data, Params = undefined>(
  path: string | ((params: Params) => string),
  mapBody?: (params: Params) => unknown
): ProviderLike<Data, Params> {
  return {
    provider: () => {},
    invoke: (async (params?: Params) => {
      const resolvedPath = typeof path === 'function' ? path(params!) : path;
      const body = mapBody ? mapBody(params!) : params;
      return httpRequest<Data>('PATCH', resolvedPath, body);
    }) as ProviderLike<Data, Params>['invoke'],
  };
}

export function httpDelete<Data, Params = undefined>(
  path: string | ((params: Params) => string)
): ProviderLike<Data, Params> {
  return {
    provider: () => {},
    invoke: (async (params?: Params) => {
      const resolvedPath = typeof path === 'function' ? path(params!) : path;
      return httpRequest<Data>('DELETE', resolvedPath);
    }) as ProviderLike<Data, Params>['invoke'],
  };
}

/**
 * Stub provider for features not yet implemented in the backend.
 * Returns a sensible default value and logs a warning.
 */
export function stubProvider<Data, Params = undefined>(name: string, defaultValue: Data): ProviderLike<Data, Params> {
  return {
    provider: () => {},
    invoke: (async (_params?: Params) => {
      console.warn(`[httpBridge] stub: ${name} not yet implemented in backend`);
      return defaultValue;
    }) as ProviderLike<Data, Params>['invoke'],
  };
}

// ---------------------------------------------------------------------------
// WebSocket singleton
// ---------------------------------------------------------------------------

type WsCallback = (data: unknown) => void;
/** A `wsFrameEmitter` listener; `frame` is the received text when the event came from the socket. */
type WsFrameCallback = (data: unknown, frame: string | undefined) => void;
const REALTIME_RECONNECTED_EVENT = 'realtime.reconnected';
const wsListeners = new Map<string, Set<WsCallback>>();
const wsFrameListeners = new Map<string, Set<WsFrameCallback>>();
let ws: WebSocket | null = null;
/** The connection that `ws` is about to replace, unless it proves first that it is alive. Until then it is used. */
let retiringWs: WebSocket | null = null;
/**
 * The Host does not know this message. It tells so to the sender of each such message and to nobody else, so its answer
 * proves that the connection is alive.
 */
const WS_PROBE = JSON.stringify({ name: 'studio.still-there', data: {} });
const WS_PROBE_ANSWER = 'REALTIME_UNSUPPORTED_MESSAGE';
let watchesPage = false;
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let wsReconnectAttempt = 0;
let wsHasOpened = false;

function dispatchWsEvent(eventName: string, payload: unknown, frame?: string): void {
  for (const handler of wsListeners.get(eventName) ?? []) {
    try {
      handler(payload);
    } catch {
      /* never crash listener */
    }
  }
  for (const handler of wsFrameListeners.get(eventName) ?? []) {
    try {
      handler(payload, frame);
    } catch {
      /* never crash listener */
    }
  }
}

function ensureWs(): void {
  if (typeof window === 'undefined') {
    console.debug('[ensureWs] skipped: no window');
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    console.debug('[ensureWs] skipped: already open/connecting, readyState=', ws.readyState);
    return;
  }

  if (!watchesPage && isWebUiBrowserMode()) {
    watchesPage = true;
    onPageReturn(renewWs);
  }

  const url = getWsUrl();
  console.debug('[ensureWs] connecting');
  try {
    ws = new WebSocket(url);
  } catch {
    console.error('[ensureWs] WebSocket construction failed');
    scheduleWsReconnect();
    return;
  }

  const current = ws;

  current.addEventListener('open', () => {
    if (ws !== current) return;
    console.debug('[ensureWs] CONNECTED');
    dropRetiringWs();
    const isReconnect = wsHasOpened;
    wsHasOpened = true;
    wsReconnectAttempt = 0;
    dispatchWsEvent(isReconnect ? REALTIME_RECONNECTED_EVENT : 'realtime.connected', { timestamp: Date.now() });
  });

  current.addEventListener('close', (e) => {
    console.debug('[ensureWs] CLOSED', e.code);
    if (retiringWs === current) retiringWs = null;
    // Another connection has taken its place and takes care of itself.
    if (ws !== current) return;
    ws = null;
    dropRetiringWs();
    if (e.code === WS_CLOSE_POLICY_VIOLATION) {
      // Auth policy violation (expired/missing session). Blindly reconnecting with
      // the same dead cookie is the #4124 loop — refresh once and only reconnect if
      // it succeeds. On failure the realtime stream stays down until re-auth;
      // browser.ts's bridge socket drives the /login redirect.
      void handleWsAuthClose();
      return;
    }
    scheduleWsReconnect();
  });

  current.addEventListener('error', () => {
    console.error('[ensureWs] ERROR');
    current.close();
  });

  current.addEventListener('message', (event: MessageEvent) => {
    if (ws !== current && retiringWs !== current) return;
    const frame: unknown = event.data;
    if (typeof frame !== 'string') return;
    try {
      const msg = JSON.parse(frame) as {
        name?: string;
        event?: string;
        data?: unknown;
        payload?: unknown;
      };
      const eventName = msg.name ?? msg.event;
      if (current === retiringWs && isProbeAnswer(eventName, msg.data)) {
        keepRetiringWs();
        return;
      }
      if (typeof eventName === 'string' && eventName) {
        // Only echo event names registered locally by a bridge consumer.
        const subscribed = wsListeners.has(eventName) || wsFrameListeners.has(eventName);
        console.debug('[WS:msg]', subscribed ? eventName : 'unsubscribed', frame.length);
        dispatchWsEvent(eventName, msg.data ?? msg.payload, frame);
      }
    } catch {
      // ignore non-JSON
    }
  });
}

function dropRetiringWs(): void {
  const old = retiringWs;
  retiringWs = null;
  old?.close();
}

const isProbeAnswer = (eventName: string | undefined, data: unknown): boolean =>
  eventName === 'realtime.error' && (data as { code?: unknown } | undefined)?.code === WS_PROBE_ANSWER;

/** The old connection is alive, so it has missed nothing. The new one goes, and nobody needs to read anything again. */
function keepRetiringWs(): void {
  const unneeded = ws;
  ws = retiringWs;
  retiringWs = null;
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  wsReconnectTimer = null;
  unneeded?.close();
}

/**
 * Connect anew at once, because the present connection may be dead without a sign, see `onPageReturn`. It is asked at
 * the same time. If it answers before the new one is open, it stays, so that a running answer loses no word.
 */
function renewWs(): void {
  // Nobody listens yet, or the session has ended and the stream waits for the next sign-in.
  if (!ws && !wsReconnectTimer) return;
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  wsReconnectTimer = null;
  wsReconnectAttempt = 0;
  dropRetiringWs();
  const old = ws;
  ws = null;
  if (old?.readyState === WebSocket.OPEN) {
    retiringWs = old;
    old.send(WS_PROBE);
  } else {
    old?.close();
  }
  ensureWs();
}

function scheduleWsReconnect(): void {
  if (wsReconnectTimer) return;
  const delay = Math.min(1000 * Math.pow(2, wsReconnectAttempt), 30000);
  wsReconnectAttempt++;
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    ensureWs();
  }, delay);
}

/**
 * Handle a realtime socket closed for auth policy violation (code 1008): attempt
 * one shared session refresh, then reconnect only if the session was renewed.
 * A failed refresh means the session is truly dead — we stop rather than loop.
 */
async function handleWsAuthClose(): Promise<void> {
  const refreshed = await refreshSession();
  if (refreshed) {
    wsReconnectAttempt = 0;
    ensureWs();
  }
}

/**
 * Send an outbound frame over the shared WS singleton, wrapped in the realtime
 * envelope `{ name, data }` (backend routes by `name`; the fs monitor uses
 * `name === "fs"`, see stage-1 protocol.md v3).
 *
 * Ordered-stream semantics: if the socket is not OPEN the frame is **dropped**
 * (never buffered). The caller re-declares full state on reconnect (the monitor
 * client zeroes `current` and re-subscribes via `realtime.reconnected`), so a
 * dropped outbound never leaves an undetectable gap. Returns `true` when the
 * frame was handed to the socket.
 */
export function wsSend(name: string, data: unknown): boolean {
  ensureWs();
  const open = ws?.readyState === WebSocket.OPEN ? ws : retiringWs;
  if (open?.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    open.send(JSON.stringify({ name, data }));
    return true;
  } catch {
    console.error('[wsSend] send failed');
    return false;
  }
}

// ---------------------------------------------------------------------------
// Emitter factory (same shape as bridge.buildEmitter)
// ---------------------------------------------------------------------------

type EmitterLike<Params> = {
  on: (callback: Params extends undefined ? () => void : (params: Params) => void) => () => void;
  emit: Params extends undefined ? () => void : (params: Params) => void;
};

export function wsEmitter<Params = undefined>(eventName: string): EmitterLike<Params> {
  return {
    on: (callback: (params: Params) => void) => {
      ensureWs();
      if (!wsListeners.has(eventName)) {
        wsListeners.set(eventName, new Set());
      }
      const cb = callback as WsCallback;
      wsListeners.get(eventName)!.add(cb);
      return () => {
        wsListeners.get(eventName)?.delete(cb);
      };
    },
    emit: (() => {}) as EmitterLike<Params>['emit'],
  };
}

/**
 * Like `wsEmitter`, but each listener also gets the frame's received text, for
 * consumers that must bound what actually arrived (the S3 relay buffer, Studio #93).
 */
export function wsFrameEmitter(eventName: string): { on: (callback: WsFrameCallback) => () => void } {
  return {
    on: (callback) => {
      ensureWs();
      const listeners = wsFrameListeners.get(eventName) ?? new Set<WsFrameCallback>();
      wsFrameListeners.set(eventName, listeners);
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
  };
}

export function wsMappedEmitter<Params = undefined>(
  eventName: string,
  transform: (raw: unknown) => Params
): EmitterLike<Params> {
  const inner = wsEmitter<unknown>(eventName);
  return {
    on: (callback: (params: Params) => void) => {
      return inner.on((raw) => {
        callback(transform(raw));
      });
    },
    emit: (() => {}) as EmitterLike<Params>['emit'],
  };
}

/**
 * Stub emitter for events not yet implemented in the backend.
 */
export function stubEmitter<Params = undefined>(_name: string): EmitterLike<Params> {
  return {
    on: () => () => {},
    emit: (() => {}) as EmitterLike<Params>['emit'],
  };
}
