import { ipcBridge } from '@/common';
import { isBackendHttpError } from '@/common/adapter/httpBridge';
import type { TConversationRuntimeSummary } from '@/common/config/storage';

const INTERVAL_MS = 10_000;
/** The longest pause after failures. Native refuses a request that waited for 300 s. */
const MAX_INTERVAL_MS = 120_000;
const READ_TIMEOUT_MS = 10_000;
const MAX_WATCHED = 20;

type ApprovalWatchStore = {
  /** Whether the chat keeps its requests to the windows that show it; undefined while the list does not know it. */
  concerns: (conversationId: string) => boolean | undefined;
  /** Requests that reached this window by a frame of their own. */
  heard: (conversationId: string) => number;
  /** Whether this window already shows the chat as waiting. */
  isWaiting: (conversationId: string) => boolean;
  setWaiting: (conversationId: string, waiting: boolean) => void;
  /** A request came that nobody in this window was told about. */
  announce: (conversationId: string) => void;
};

const readRuntime = async (id: string): Promise<TConversationRuntimeSummary | undefined> => {
  try {
    const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
    return (await ipcBridge.conversation.get.invoke({ id, signal }))?.runtime;
  } catch (error) {
    if (isBackendHttpError(error) && error.status === 404) return undefined;
    throw error;
  }
};

/**
 * Notices approval requests of Aelix chats that are not open in this window (Studio #193).
 * Since aelix.15 the Host sends a request, and its end, only to the windows that show the
 * chat. The others can only read how many are waiting, never what they are about.
 *
 * A chat is watched from the moment it runs or is left here until a read finds no agent
 * behind it, which also covers background children that ask while their parent is idle.
 */
export function createApprovalWatch(store: ApprovalWatchStore) {
  /** How many waiting requests of a chat this window already knows about. */
  const watched = new Map<string, number>();
  /** Chats open here, by the number of their views. They hear their own requests. */
  const open = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let reading = false;
  let failures = 0;

  function schedule(): void {
    if (reading || timer !== undefined || watched.size === 0) return;
    timer = setTimeout(() => void readAll(), Math.min(INTERVAL_MS * 2 ** failures, MAX_INTERVAL_MS));
  }

  /** Whether the Host answered; a chat that the list does not know yet waits for the next round. */
  async function read(id: string): Promise<boolean> {
    const concerned = store.concerns(id);
    if (concerned === false) watched.delete(id);
    if (!concerned) return false;
    const runtime = await readRuntime(id);
    const known = watched.get(id);
    // Opened here, deleted or signed out in the meantime.
    if (known === undefined) return true;
    const waiting = Math.max(0, (runtime?.pending_confirmations ?? 0) - store.heard(id));
    store.setWaiting(id, waiting > 0);
    if (waiting > known) store.announce(id);
    if (runtime?.has_task || runtime?.is_processing) watched.set(id, waiting);
    else watched.delete(id);
    return true;
  }

  /** One read at a time. A failure ends the round, and that chat goes last in the next one. */
  async function readAll(): Promise<void> {
    timer = undefined;
    reading = true;
    let answered = false;
    const round = [...watched.keys()];
    for (const id of round) {
      if (!watched.has(id)) continue;
      try {
        answered = (await read(id)) || answered;
      } catch (error) {
        const known = watched.get(id);
        watched.delete(id);
        if (known !== undefined) watched.set(id, known);
        // The session has expired for good.
        if (isBackendHttpError(error) && error.status === 401) watched.clear();
        if (!answered) failures += 1;
        break;
      }
    }
    if (answered) failures = 0;
    reading = false;
    schedule();
  }

  function add(id: string, known = 0): void {
    if (!running || open.has(id) || watched.has(id) || store.concerns(id) === false) return;
    if (watched.size >= MAX_WATCHED) watched.delete(watched.keys().next().value!);
    watched.set(id, known);
    schedule();
  }

  /** Forget the failures so far, and with them the longer pause. */
  function resume(): void {
    failures = 0;
    clearTimeout(timer);
    timer = undefined;
    schedule();
  }

  return {
    start: (): void => {
      running = true;
    },
    /** Nothing is read from here on, not even for a chat that closes afterwards. */
    stop: (): void => {
      running = false;
      watched.clear();
      resume();
    },
    resume,
    /** The chat runs, or may have a live agent. */
    add: (id: string): void => add(id),
    /** The chat is shown here until the returned function is called. */
    show: (id: string): (() => void) => {
      open.set(id, (open.get(id) ?? 0) + 1);
      watched.delete(id);
      return () => {
        const views = (open.get(id) ?? 1) - 1;
        if (views > 0) open.set(id, views);
        else open.delete(id);
        // What was waiting on screen needs no notification; the first read counts it.
        add(id, store.isWaiting(id) ? Infinity : 0);
      };
    },
    remove: (id: string): void => void watched.delete(id),
  };
}
