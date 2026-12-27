import type { HistoryImage, HistoryImages } from './marker';
import { INPUT_METHODS, isRecord, requestRelay, type RelayCall } from '../transport';

/** One relay result (256 KiB) with the Host's envelope. */
const MAX_REPLY_BYTES = 256 * 1024 + 4096;
/** Object URLs nobody shows are released, oldest first, above this size. */
const MAX_IDLE_BYTES = 32 * 1024 * 1024;
/** The Host allows ten relay calls a second for the whole window. Leave room for steering and children. */
const READ_INTERVAL_MS = 150;
const MAX_RETRIES = 5;
const RETRY_MS = 1_000;

type HistoryImageSource = {
  conversationId: string;
  bindingId: string;
  entry: NonNullable<HistoryImages['entry']>;
  image: HistoryImage;
  /** Position among the images of the same message. */
  index: number;
};
type CachedImage = { url: string; bytes: number; users: number };
export type HistoryImageLease = { url: string; release: () => void };

const bindings = new Map<string, { bindingId: string; owner: object }>();
const listeners = new Set<() => void>();
const cache = new Map<string, CachedImage>();
let queue: Promise<unknown> = Promise.resolve();
let nextReadAt = 0;

/**
 * Record the live binding that can read stored images of a conversation, or that the composer
 * client `owner` has none. A closing client cannot take away the binding that a newer one published.
 */
export function publishHistoryBinding(conversationId: string, bindingId: string | undefined, owner: object): void {
  const current = bindings.get(conversationId);
  if (bindingId) bindings.set(conversationId, { bindingId, owner });
  else if (current?.owner === owner) bindings.delete(conversationId);
  if (current?.bindingId !== bindings.get(conversationId)?.bindingId) for (const listener of listeners) listener();
}

export const historyBindingOf = (conversationId: string): string | undefined => bindings.get(conversationId)?.bindingId;

export function subscribeHistoryBindings(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

function decodePart(value: unknown, image: HistoryImage, offset: number): Uint8Array<ArrayBuffer> | undefined {
  if (
    !isRecord(value) ||
    value.status !== 'available' ||
    value.offset !== offset ||
    value.byteLength !== image.bytes ||
    value.mimeType !== image.mimeType ||
    typeof value.data !== 'string'
  )
    return undefined;
  try {
    const part = Uint8Array.from(atob(value.data), (char) => char.charCodeAt(0));
    return part.length > 0 && offset + part.length <= image.bytes ? part : undefined;
  } catch {
    return undefined;
  }
}

async function readImage(source: HistoryImageSource, signal: AbortSignal): Promise<Blob | undefined> {
  const { conversationId, bindingId, entry, image, index } = source;
  const path = '/api/conversations/' + encodeURIComponent(conversationId) + '/acp-extensions';
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  let retries = 0;
  /* eslint-disable no-await-in-loop -- one bounded part at a time, paced for the shared relay budget */
  while (offset < image.bytes) {
    await sleep(Math.max(0, nextReadAt - Date.now()), signal);
    if (signal.aborted || historyBindingOf(conversationId) !== bindingId) return undefined;
    nextReadAt = Date.now() + READ_INTERVAL_MS;
    const call: RelayCall = { bindingId, method: INPUT_METHODS.imageRead, payload: { ...entry, index, offset } };
    const reply = await requestRelay(path, JSON.stringify(call), signal, MAX_REPLY_BYTES);
    const result = reply.kind === 'success' && isRecord(reply.data) ? reply.data.result : undefined;
    const part = decodePart(result, image, offset);
    if (part) {
      parts.push(part);
      offset += part.length;
      continue;
    }
    const wait =
      reply.kind === 'failure'
        ? reply.failure.status === 429
          ? (reply.failure.retryAfterMs ?? RETRY_MS)
          : undefined
        : isRecord(result) && result.status === 'busy'
          ? RETRY_MS
          : undefined;
    if (wait === undefined || retries++ === MAX_RETRIES) return undefined;
    await sleep(wait, signal);
  }
  /* eslint-enable no-await-in-loop */
  return new Blob(parts, { type: image.mimeType });
}

function releaseIdle(): void {
  let total = 0;
  for (const { bytes } of cache.values()) total += bytes;
  for (const [key, { url, bytes, users }] of cache) {
    if (total <= MAX_IDLE_BYTES) return;
    if (users > 0) continue;
    URL.revokeObjectURL(url);
    cache.delete(key);
    total -= bytes;
  }
}

/**
 * Read one stored image through the live session and lend its object URL. Images load one after
 * another. Resolves to undefined when the session cannot give these exact bytes.
 */
export async function borrowHistoryImage(
  source: HistoryImageSource,
  signal: AbortSignal
): Promise<HistoryImageLease | undefined> {
  const key = JSON.stringify([source.conversationId, source.entry.entryId, source.index]);
  if (!cache.has(key)) {
    const reading = queue.then(async () => {
      if (signal.aborted || cache.has(key)) return;
      const blob = await readImage(source, signal);
      if (blob) cache.set(key, { url: URL.createObjectURL(blob), bytes: blob.size, users: 0 });
    });
    queue = reading.catch((): undefined => undefined);
    await queue;
  }
  const found = cache.get(key);
  if (!found || signal.aborted) return undefined;
  found.users++;
  // The most recently shown image is released last.
  cache.delete(key);
  cache.set(key, found);
  releaseIdle();
  let lent = true;
  return {
    url: found.url,
    release: () => {
      if (!lent) return;
      lent = false;
      found.users--;
      releaseIdle();
    },
  };
}
