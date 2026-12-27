import { isRecord } from '../transport';
import type { RunningInputMode } from '../types';

const KEY = 'aelix.runningImages.started';
const MAX_ENTRIES = 32;

/** An image submission this window started. It holds no text, path, name or pixel. */
export type StartedImages = Readonly<{
  conversationId: string;
  requestId: string;
  mode: RunningInputMode;
  count: number;
  /** When the write left for the Host. Absent while Studio was still preparing the images. */
  dispatchedAt?: number;
}>;

function parse(value: unknown): StartedImages[] {
  if (!isRecord(value)) return [];
  const { conversationId, requestId, mode, count, dispatchedAt } = value;
  if (
    typeof conversationId !== 'string' ||
    typeof requestId !== 'string' ||
    (mode !== 'steer' && mode !== 'follow-up') ||
    typeof count !== 'number'
  )
    return [];
  return [{ conversationId, requestId, mode, count, ...(typeof dispatchedAt === 'number' ? { dispatchedAt } : {}) }];
}

function read(): StartedImages[] {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? '[]');
    return Array.isArray(value) ? value.flatMap(parse) : [];
  } catch {
    return [];
  }
}

function write(entries: readonly StartedImages[]): void {
  try {
    if (entries.length) sessionStorage.setItem(KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)));
    else sessionStorage.removeItem(KEY);
  } catch {
    // Without storage a reload only loses the note about images that never left this window.
  }
}

/**
 * Submissions in progress in this window, kept across a reload. ACP records everything it
 * receives, so an entry matters only when the page went away before ACP had the images.
 */
export const startedImages = {
  list: (conversationId: string): StartedImages[] => read().filter((entry) => entry.conversationId === conversationId),
  put(entry: StartedImages): void {
    write([...read().filter(({ requestId }) => requestId !== entry.requestId), entry]);
  },
  remove(requestId: string): void {
    const entries = read();
    if (entries.some((entry) => entry.requestId === requestId)) {
      write(entries.filter((entry) => entry.requestId !== requestId));
    }
  },
};
