import { fetchFromDesktopOrBrowser } from '@/common/adapter/desktopBackendFetch';
import { getBaseUrl, resolveCoreCsrfToken } from '@/common/adapter/httpBridge';

export const INPUT_METHODS = {
  state: '_aelix/session/input/state',
  steer: '_aelix/session/input/steer',
  'follow-up': '_aelix/session/input/follow-up',
  lookup: '_aelix/session/requests/lookup',
  imageState: '_aelix/session/input/image-state',
  steerImages: '_aelix/session/input/steer-images',
  followUpImages: '_aelix/session/input/follow-up-images',
  imageRead: '_aelix/session/input/image-read',
  imageDismiss: '_aelix/session/input/image-dismiss',
} as const;

const RELAY_CODES = [
  'AUTH_REQUIRED',
  'CONVERSATION_NOT_FOUND',
  'CSRF_INVALID',
  'EXT_AGENT_ERROR',
  'EXT_INVALID',
  'EXT_MEDIA_TYPE',
  'EXT_METHOD_DENIED',
  'EXT_NO_LIVE_TASK',
  'EXT_OUTCOME_UNKNOWN',
  'EXT_RATE_LIMITED',
  'EXT_STALE_BINDING',
  'EXT_TOO_LARGE',
  'EXT_UNAVAILABLE',
  'INTERNAL_ERROR',
  'SOURCE_FORBIDDEN',
] as const;

export type RelayFailure = Readonly<{
  status: number;
  code?: (typeof RELAY_CODES)[number];
  rpcCode?: number;
  /** A rate-limited or unavailable reply's `Retry-After`, in milliseconds (at most 30 s). */
  retryAfterMs?: number;
  reportedCode?: string;
  emptyBody?: boolean;
  malformedEnvelope?: boolean;
}>;

type RelayReply = { kind: 'success'; data: unknown } | { kind: 'failure'; failure: RelayFailure };
export type RelayCall = {
  bindingId: string;
  method: (typeof INPUT_METHODS)[keyof typeof INPUT_METHODS];
  payload: Record<string, string | number | readonly string[]>;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type JsonBody = { body: unknown; empty: boolean };

const RETRY_AFTER_CEILING_MS = 30_000;

/** `Retry-After` as delta-seconds or an HTTP date, bounded; absent or unreadable is undefined. */
function retryAfterOf(response: Response): number | undefined {
  const value = typeof response.headers?.get === 'function' ? response.headers.get('retry-after') : null;
  if (!value) return undefined;
  const seconds = /^\d+$/.test(value.trim()) ? Number(value.trim()) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(seconds) ? Math.min(Math.max(seconds, 0), RETRY_AFTER_CEILING_MS) : undefined;
}

/** Send one JSON request and preserve the status of replies with malformed or empty bodies. */
export async function requestJson(
  url: string,
  init: RequestInit,
  lifetime: AbortSignal | undefined,
  timeoutMs: number,
  maxResponseBytes?: number
): Promise<JsonBody & { status: number; retryAfterMs?: number }> {
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetchFromDesktopOrBrowser(url, {
      ...init,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: lifetime ? AbortSignal.any([lifetime, timeout]) : timeout,
    });
    const retryAfterMs = response.status === 429 || response.status === 503 ? retryAfterOf(response) : undefined;
    const retry = retryAfterMs === undefined ? {} : { retryAfterMs };
    try {
      const parsed =
        maxResponseBytes === undefined
          ? { body: (await response.json()) as unknown, empty: false }
          : await readBoundedJson(response, maxResponseBytes);
      return { status: response.status, ...parsed, ...retry };
    } catch {
      // The caller classifies a missing or invalid envelope using the HTTP status.
      return { status: response.status, body: undefined, empty: false, ...retry };
    }
  } catch {
    return { status: 0, body: undefined, empty: false };
  }
}

async function readBoundedJson(response: Response, limit: number): Promise<JsonBody> {
  const reader = response.body?.getReader();
  if (!reader) return { body: undefined, empty: true };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    for (;;) {
      // Read in order and cancel as soon as the envelope exceeds the limit.
      // oxlint-disable-next-line no-await-in-loop
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) return { body: undefined, empty: false };
      text += decoder.decode(value, { stream: true });
    }
    if (size === 0) return { body: undefined, empty: true };
    const body: unknown = JSON.parse(text + decoder.decode());
    return { body, empty: body === null };
  } finally {
    void reader.cancel().catch((): undefined => undefined);
    reader.releaseLock();
  }
}

/** The Host takes four calls of one session at a time. It refuses the next one with 429 and passes nothing on. */
const MAX_CALLS = 4;
/** Reads leave a place free, so that a message or a stop does not wait for them. */
const MAX_READS = 3;
/** These methods only read. Any other call may change something. */
const READS = /\/(?:list|show|events|lookup|state|image-state|image-read)$/;
/** How often a refused read is repeated. */
const MAX_READ_RETRIES = 5;

type SessionCalls = { active: number; reads: number; waitingWrites: (() => void)[]; waitingReads: (() => void)[] };
/** The calls of each session, from all parts of its chat in this window. */
const sessionCalls = new Map<string, SessionCalls>();

function takePlace(calls: SessionCalls, isRead: boolean): boolean {
  if (calls.active >= MAX_CALLS || (isRead && calls.reads >= MAX_READS)) return false;
  calls.active += 1;
  if (isRead) calls.reads += 1;
  return true;
}

/** Send one call of a session as soon as it has a place among the others. A waiting write goes before all reads. */
async function sendInTurn(
  path: string,
  isRead: boolean,
  lifetime: AbortSignal | undefined,
  send: () => Promise<RelayReply>
): Promise<RelayReply> {
  const calls = sessionCalls.get(path) ?? { active: 0, reads: 0, waitingWrites: [], waitingReads: [] };
  sessionCalls.set(path, calls);
  if (!takePlace(calls, isRead)) {
    await new Promise<void>((start) => (isRead ? calls.waitingReads : calls.waitingWrites).push(start));
  }
  let hasPlace = true;
  const leave = () => {
    if (!hasPlace) return;
    hasPlace = false;
    calls.active -= 1;
    if (isRead) calls.reads -= 1;
    while (calls.waitingWrites.length > 0 && takePlace(calls, false)) calls.waitingWrites.shift()?.();
    while (calls.waitingReads.length > 0 && takePlace(calls, true)) calls.waitingReads.shift()?.();
    if (calls.active === 0) sessionCalls.delete(path);
  };
  // A closed chat gives its places back at once. The Host keeps them until the agent has answered, so a chat that is
  // opened again right away can still be refused.
  lifetime?.addEventListener('abort', leave, { once: true });
  try {
    return await send();
  } finally {
    lifetime?.removeEventListener('abort', leave);
    leave();
  }
}

/**
 * Use the normal desktop credential or WebUI cookie without the generic bridge's logging and replay.
 *
 * All parts of a chat share the Host's limit for calls to the agent, so their calls take turns here. Other windows
 * share it, too. A read that the Host refused for its limit is repeated for as long as `isWanted` says so. A write is
 * never repeated: the user decides whether it still makes sense.
 */
export async function requestRelay(
  path: string,
  body?: string,
  lifetime?: AbortSignal,
  maxResponseBytes?: number,
  isWanted?: () => boolean
): Promise<RelayReply> {
  const send = () => sendRelay(path, body, lifetime, maxResponseBytes);
  // Discovery and byte grants are no calls to the agent.
  const call =
    body !== undefined && path.endsWith('/acp-extensions')
      ? (JSON.parse(body) as Pick<RelayCall, 'method'>)
      : undefined;
  const isRead = body === undefined || (call !== undefined && READS.test(call.method));
  for (let retries = 0; ; retries += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one request at a time
    const reply = await (call ? sendInTurn(path, isRead, lifetime, send) : send());
    const isRefused = reply.kind === 'failure' && reply.failure.status === 429;
    if (!isRefused || !isRead || retries === MAX_READ_RETRIES || !isWanted?.()) return reply;
    const wait = reply.failure.retryAfterMs ?? 1_000;
    // oxlint-disable-next-line no-await-in-loop -- the Host says when
    await new Promise((resolve) => setTimeout(resolve, wait));
    if (!isWanted()) return reply;
  }
}

/** Longer than the Host's own limit of 120 s, so that its answer still arrives. */
const CALL_TIMEOUT_MS = 125_000;

async function sendRelay(
  path: string,
  body: string | undefined,
  lifetime: AbortSignal | undefined,
  maxResponseBytes: number | undefined
): Promise<RelayReply> {
  const headers: Record<string, string> = {};
  let timeoutMs = CALL_TIMEOUT_MS;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    let token = resolveCoreCsrfToken();
    if (typeof token !== 'string') {
      // The wait for the token is part of the call.
      const asked = Date.now();
      token = await token;
      timeoutMs = Math.max(0, timeoutMs - (Date.now() - asked));
    }
    if (token) headers['x-csrf-token'] = token;
  }

  const {
    status,
    body: responseBody,
    empty,
    retryAfterMs,
  } = await requestJson(
    getBaseUrl() + path,
    {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body,
    },
    lifetime,
    timeoutMs,
    maxResponseBytes
  );
  const ok = maxResponseBytes === undefined ? status >= 200 && status <= 299 : status === 200;
  if (ok && isRecord(responseBody) && responseBody.success === true) {
    return { kind: 'success', data: responseBody.data };
  }
  const envelope = isRecord(responseBody) ? responseBody : undefined;
  const rawCode = envelope?.code;
  const reportedCode =
    typeof rawCode === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(rawCode) ? rawCode : undefined;
  const details = envelope?.details;
  const rawRpcCode = isRecord(details) ? details.rpcCode : undefined;
  const rpcCode = typeof rawRpcCode === 'number' && Number.isSafeInteger(rawRpcCode) ? rawRpcCode : undefined;
  const validFailure =
    envelope?.success === false &&
    typeof envelope.error === 'string' &&
    reportedCode !== undefined &&
    (status !== 422 || rawCode !== 'EXT_AGENT_ERROR' || rpcCode !== undefined);
  const code =
    maxResponseBytes === undefined || validFailure ? RELAY_CODES.find((known) => known === rawCode) : undefined;
  return {
    kind: 'failure',
    failure: {
      status,
      code,
      rpcCode: code === 'EXT_AGENT_ERROR' ? rpcCode : undefined,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(maxResponseBytes === undefined
        ? {}
        : {
            reportedCode: validFailure ? reportedCode : undefined,
            emptyBody: empty,
            malformedEnvelope: status !== 0 && !validFailure,
          }),
    },
  };
}

/** Encode a 48-bit Unix epoch with RFC 9562 version and variant bits and 74 random bits. */
export function createRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const view = new DataView(bytes.buffer);
  const now = Date.now();
  view.setUint16(0, Math.floor(now / 2 ** 32));
  view.setUint32(2, now);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
