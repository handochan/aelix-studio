import { wsEmitter, wsFrameEmitter, wsSend } from '@/common/adapter/httpBridge';
import { refreshSession } from '@/common/adapter/sessionRefresh';
import { requestRelay } from '../RunningInput/transport';
import type { ChildRecordsTransport } from './driver';
import type { HostReply } from './types';
import { S3_EVENTS } from './wire';

/** One complete extension result (256 KiB) plus the host's HTTP envelope. */
const S3_RESPONSE_BYTES = 256 * 1024 + 4096;
const encoder = new TextEncoder();

/** Pending rows carry whole tool inputs, such as a file to write. */
const CONFIRMATIONS_BYTES = 32 * 1024 * 1024;

const conversationPath = (conversationId: string): string => '/api/conversations/' + encodeURIComponent(conversationId);
const extensionsPath = (conversationId: string): string => conversationPath(conversationId) + '/acp-extensions';
const confirmationsPath = (conversationId: string): string => conversationPath(conversationId) + '/confirmations';

/** Keep only the safe classification of a failed reply; bodies are never logged. */
function toReply(reply: Awaited<ReturnType<typeof requestRelay>>): HostReply {
  if (reply.kind === 'success') return reply;
  const { status, code, rpcCode, retryAfterMs } = reply.failure;
  return {
    kind: 'failure',
    status,
    ...(code ? { code } : {}),
    ...(rpcCode === undefined ? {} : { rpcCode }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}

/**
 * One request. The Host answers an expired WebUI session with 401 before any handler runs,
 * so nothing was sent or consumed, and the same request can follow one session refresh.
 */
async function request(path: string, limit: number, body?: unknown, signal?: AbortSignal): Promise<HostReply> {
  const send = () => requestRelay(path, body === undefined ? undefined : JSON.stringify(body), signal, limit);
  const reply = await send();
  const expired = reply.kind === 'failure' && reply.failure.status === 401;
  return toReply(expired && (await refreshSession()) && !signal?.aborted ? await send() : reply);
}

/**
 * The protected relay and confirmations over the desktop credential or WebUI cookie, and the
 * shared realtime socket. All of it carries private content, so it uses the client that logs
 * neither bodies nor errors.
 */
export function createHostChildRecordsTransport(): ChildRecordsTransport {
  return {
    discover: (conversationId, signal) => request(extensionsPath(conversationId), S3_RESPONSE_BYTES, undefined, signal),
    call: (conversationId, body, signal) => request(extensionsPath(conversationId), S3_RESPONSE_BYTES, body, signal),
    confirmations: (conversationId, signal) =>
      request(confirmationsPath(conversationId), CONFIRMATIONS_BYTES, undefined, signal),
    confirm: async (conversationId, callId, body) =>
      request(
        confirmationsPath(conversationId) + '/' + encodeURIComponent(callId) + '/confirm',
        S3_RESPONSE_BYTES,
        body
      ),
    send: (name, data) => wsSend(name, data),
    // Relay frames are bounded by the UTF-8 size of the text that arrived, envelope included.
    listen: (name, listener) =>
      name === S3_EVENTS.frame
        ? wsFrameEmitter(name).on((data, frame) =>
            listener(data, frame === undefined ? undefined : encoder.encode(frame).length)
          )
        : wsEmitter<unknown>(name).on(listener),
  };
}
