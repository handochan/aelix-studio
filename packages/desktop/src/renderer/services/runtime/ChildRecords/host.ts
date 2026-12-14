import { wsEmitter, wsFrameEmitter, wsSend } from '@/common/adapter/httpBridge';
import { requestRelay } from '../RunningInput/transport';
import type { ChildRecordsTransport } from './driver';
import type { HostReply } from './types';
import { S3_EVENTS } from './wire';

/** One complete extension result (256 KiB) plus the host's HTTP envelope. */
const S3_RESPONSE_BYTES = 256 * 1024 + 4096;
const encoder = new TextEncoder();

const extensionsPath = (conversationId: string): string =>
  '/api/conversations/' + encodeURIComponent(conversationId) + '/acp-extensions';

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

/** The protected relay over the desktop credential or WebUI cookie, and the shared realtime socket. */
export function createHostChildRecordsTransport(): ChildRecordsTransport {
  return {
    discover: async (conversationId, signal) =>
      toReply(await requestRelay(extensionsPath(conversationId), undefined, signal, S3_RESPONSE_BYTES)),
    call: async (conversationId, body, signal) =>
      toReply(await requestRelay(extensionsPath(conversationId), JSON.stringify(body), signal, S3_RESPONSE_BYTES)),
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
