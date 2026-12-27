import { createRequestId } from '../RunningInput/transport';
import { selectChildRecordsNeeds } from './needs';
import { createChildRecordsState, reduceChildRecords } from './reducer';
import type { ChildRecordsAction, ChildRecordsNeed, ChildRecordsState, HostReply, RequestTag } from './types';
import { S3_EVENTS, S3_METHODS } from './wire';

export type RelayCallBody = { bindingId: string; method: string; payload: Record<string, unknown> };

/** Everything the driver needs from the host. */
export type ChildRecordsTransport = {
  /** Protected discovery GET; never rejects. */
  discover: (conversationId: string, signal: AbortSignal) => Promise<HostReply>;
  /** One relay POST; never rejects. A write passes no signal: leaving the chat does not take it back. */
  call: (conversationId: string, body: RelayCallBody, signal?: AbortSignal) => Promise<HostReply>;
  /** The conversation's pending confirmations; never rejects. */
  confirmations: (conversationId: string, signal: AbortSignal) => Promise<HostReply>;
  /** Answer one pending instance; never rejects. */
  confirm: (conversationId: string, callId: string, body: { msg_id: string; data: string }) => Promise<HostReply>;
  /** Send one realtime frame; `false` when the socket is not open. */
  send: (name: string, data: unknown) => boolean;
  /**
   * Listen to one realtime event name. For relay frames a transport that sees the
   * raw WebSocket text passes its UTF-8 size as `frameBytes`.
   */
  listen: (name: string, listener: (data: unknown, frameBytes?: number) => void) => () => void;
};

export type ChildRecordsClock = {
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  random: () => number;
};

/** Realtime events outside the S3 subscription that the model also consumes. */
export const STREAM_EVENTS = {
  reconnected: 'realtime.reconnected',
  message: 'message.stream',
  questionRemoved: 'confirmation.remove',
} as const;
export const ACK_TIMEOUT_MS = 10_000;
/** The Host's limit for one uncompressed HTTP body. */
const MAX_BODY_BYTES = 64 * 1024;
/** A complete snapshot this long without recovery resets the backoff. */
export const STABLE_MS = 30_000;

/**
 * Jittered recovery delay for failure `n` (from 1): uniform between half of
 * min(30 s, 2^(n-1) s) and that ceiling.
 */
export const backoffDelay = (failures: number, random: () => number): number => {
  const ceiling = Math.min(30_000, 1000 * 2 ** Math.max(0, failures - 1));
  return ceiling / 2 + random() * (ceiling / 2);
};

/** The action each kind of request reports its reply with. */
const REPLIES = {
  discover: 'discovered',
  list: 'listed',
  events: 'eventsRead',
  write: 'written',
  lookup: 'lookedUp',
  questions: 'questionsRead',
  answer: 'answered',
} as const satisfies Record<RequestTag['kind'], ChildRecordsAction['type']>;

const defaultClock: ChildRecordsClock = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  random: Math.random,
};

/** Fallback size of a frame whose raw text the transport cannot see: its data re-serialized. */
const utf8Bytes = (value: unknown): number => {
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? '').length;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
};

const failed: HostReply = { kind: 'failure', status: 0 };

/** A line that never left, and why; or the ID of its receipt. */
export type SteerResult = { requestId: string } | { problem: 'unavailable' | 'invalid' | 'tooLarge' };

/** What the chat may ask of the model. Nothing here waits: the answer is the next state. */
export type ChildRecordsCommands = {
  /** Open or close one child's records; only open children are read. */
  expand: (epoch: string, childId: string, open: boolean) => void;
  /** Read a failed or incomplete child again. */
  retryRead: (epoch: string, childId: string) => void;
  /** Send one line to a running child. It is sent at most once. */
  steer: (epoch: string, childId: string, text: string) => SteerResult;
  /** Ask one child to stop. It is sent at most once. */
  stop: (epoch: string, childId: string) => void;
  /** Ask what became of an uncertain write. */
  lookUp: (requestId: string) => void;
  dismiss: (requestId: string) => void;
  /** Answer an open question with one of its options. */
  answer: (questionId: string, optionId: string) => void;
  /** Read which questions are still open. */
  checkQuestions: () => void;
  /** Add the waiting results now instead of at the next turn end. */
  wakeNow: () => void;
};

export type ChildRecordsDriver = ChildRecordsCommands & {
  getState: () => ChildRecordsState;
  /** The parent conversation went idle or started a turn; only an idle one is woken. */
  observeParent: (idle: boolean) => void;
  /** The conversation's runtime is up, maybe another one than before: what the last discovery said may be out of date. */
  runtimeReady: () => void;
  dispose: () => void;
};

/**
 * Run one conversation's S3 children: discovery, subscription, snapshot and per-child
 * reads, the user's answers and writes, and the parent's wake. The reducer decides what
 * is sent; a write or an answer leaves once.
 */
export function startChildRecords(options: {
  conversationId: string;
  transport: ChildRecordsTransport;
  onChange: (state: ChildRecordsState) => void;
  clock?: ChildRecordsClock;
  /** UUIDv7 for a new write. */
  createId?: () => string;
}): ChildRecordsDriver {
  const { conversationId, transport, onChange } = options;
  const clock = options.clock ?? defaultClock;
  const createId = options.createId ?? createRequestId;
  const lifetime = new AbortController();
  const timers = new Set<unknown>();
  let state = createChildRecordsState(conversationId);
  let pumping = false;
  let disposed = false;

  const later = (ms: number, callback: () => void): void => {
    const handle = clock.setTimeout(() => {
      timers.delete(handle);
      if (!disposed) callback();
    }, ms);
    timers.add(handle);
  };

  function watch(previous: ChildRecordsState): void {
    const attempt = state.attempt;
    const subscribed = state.phase === 'subscribing' && state.subscribeSent;
    if (subscribed && !(previous.phase === 'subscribing' && previous.subscribeSent && previous.attempt === attempt)) {
      later(ACK_TIMEOUT_MS, () => dispatch({ type: 'ackTimeout', attempt }));
    }
    const settled = state.phase === 'ready' && (previous.phase !== 'ready' || previous.attempt !== attempt);
    if (settled && state.failures > 0) later(STABLE_MS, () => dispatch({ type: 'stable', attempt }));
  }

  function dispatch(action: ChildRecordsAction): void {
    if (disposed) return;
    const previous = state;
    state = reduceChildRecords(state, action);
    if (state !== previous) {
      watch(previous);
      onChange(state);
    }
    pump();
  }

  /** Send one request and feed its reply back under the tag it was issued with. */
  function send(need: Extract<ChildRecordsNeed, { tag: RequestTag }>): Promise<HostReply> {
    const { signal } = lifetime;
    const bindingId = need.tag.bindingId ?? '';
    switch (need.kind) {
      case 'discover':
        return transport.discover(conversationId, signal);
      case 'questions':
        return transport.confirmations(conversationId, signal);
      case 'answer':
        return transport.confirm(conversationId, need.callId, need.body);
      case 'write':
        return transport.call(conversationId, { bindingId, method: S3_METHODS[need.write], payload: need.payload });
      default: {
        const { kind, payload } = need;
        return transport.call(conversationId, { bindingId, method: S3_METHODS[kind], payload }, signal);
      }
    }
  }

  function request(need: Extract<ChildRecordsNeed, { tag: RequestTag }>): void {
    const { tag } = need;
    // Marked as sent first: whatever happens to the reply, this request is not issued again.
    dispatch({ type: 'requestStarted', tag });
    void send(need)
      .catch(() => failed)
      .then((reply) => dispatch({ type: REPLIES[need.kind], tag, reply }));
  }

  function run(need: ChildRecordsNeed): void {
    switch (need.kind) {
      case 'release':
        transport.send(S3_EVENTS.unsubscribe, { conversationId, bindingId: need.bindingId });
        dispatch({ type: 'released' });
        return;
      case 'subscribe': {
        const sent = transport.send(S3_EVENTS.subscribe, { conversationId, bindingId: need.bindingId });
        dispatch({ type: 'subscribeSent', attempt: need.attempt, sent });
        return;
      }
      case 'backoff': {
        const { attempt } = need;
        dispatch({ type: 'backoffScheduled', attempt });
        // A rate-limited attempt waits at least as long as the Host asked.
        const delay = Math.max(backoffDelay(need.failures, clock.random), need.retryAfterMs ?? 0);
        later(delay, () => dispatch({ type: 'retry', attempt }));
        return;
      }
      case 'readBackoff': {
        const { epoch, childId, failures } = need;
        dispatch({ type: 'readBackoffScheduled', epoch, childId });
        // A rate-limited read waits at least as long as the Host asked.
        const delay = Math.max(backoffDelay(failures, clock.random), need.retryAfterMs ?? 0);
        later(delay, () => dispatch({ type: 'readRetry', epoch, childId, failures }));
        return;
      }
      case 'questionsBackoff': {
        dispatch({ type: 'questionsBackoffScheduled' });
        const delay = Math.max(backoffDelay(need.failures, clock.random), need.retryAfterMs ?? 0);
        later(delay, () => dispatch({ type: 'questionsRetry' }));
        return;
      }
      default:
        request(need);
    }
  }

  function pump(): void {
    if (pumping || disposed) return;
    pumping = true;
    try {
      // Every need is consumed synchronously by its starting action; the bound is a safety net.
      for (let step = 0; step < 64; step += 1) {
        const need = selectChildRecordsNeeds(state)[0];
        if (!need) break;
        run(need);
      }
    } finally {
      pumping = false;
    }
  }

  const unlisten = [
    transport.listen(S3_EVENTS.ack, (data) => dispatch({ type: 'ack', data })),
    transport.listen(S3_EVENTS.frame, (data, frameBytes) =>
      dispatch({ type: 'relay', data, bytes: frameBytes ?? utf8Bytes(data) })
    ),
    transport.listen(S3_EVENTS.error, (data) => dispatch({ type: 'relayError', data })),
    transport.listen(STREAM_EVENTS.reconnected, () => dispatch({ type: 'transportLost' })),
    transport.listen(STREAM_EVENTS.message, (data) => dispatch({ type: 'stream', data })),
    transport.listen(STREAM_EVENTS.questionRemoved, (data) => dispatch({ type: 'questionRemoved', data })),
  ];
  pump();

  function steer(epoch: string, childId: string, text: string): SteerResult {
    // Native refuses a blank line, a NUL and half a character; the Host a body over its limit.
    if (!text.trim() || text.includes('\0') || /\p{Surrogate}/u.test(text)) return { problem: 'invalid' };
    const requestId = createId();
    const payload = { epoch, childId, text, mode: 'steer', requestId };
    const body = { bindingId: state.bindingId ?? '', method: S3_METHODS.steer, payload };
    if (utf8Bytes(body) > MAX_BODY_BYTES) return { problem: 'tooLarge' };
    dispatch({ type: 'write', kind: 'steer', requestId, epoch, childId, text });
    const taken = state.receipts.some((receipt) => receipt.requestId === requestId);
    return taken ? { requestId } : { problem: 'unavailable' };
  }

  return {
    getState: () => state,
    expand: (epoch, childId, open) => dispatch({ type: 'expand', epoch, childId, open }),
    retryRead: (epoch, childId) => dispatch({ type: 'retryRead', epoch, childId }),
    steer,
    stop: (epoch, childId) => dispatch({ type: 'write', kind: 'stop', requestId: createId(), epoch, childId }),
    lookUp: (requestId) => dispatch({ type: 'lookup', requestId }),
    dismiss: (requestId) => dispatch({ type: 'dismissReceipt', requestId }),
    answer: (questionId, optionId) => dispatch({ type: 'answer', questionId, optionId }),
    checkQuestions: () => dispatch({ type: 'checkQuestions' }),
    wakeNow: () => dispatch({ type: 'wakeNow' }),
    observeParent: (idle) => dispatch({ type: 'parent', idle }),
    runtimeReady: () => dispatch({ type: 'runtimeReady' }),
    dispose: () => {
      if (disposed) return;
      // Navigation releases this socket's subscription.
      if ((state.acked || state.subscribeSent) && state.bindingId) {
        transport.send(S3_EVENTS.unsubscribe, { conversationId, bindingId: state.bindingId });
      }
      disposed = true;
      lifetime.abort();
      for (const stop of unlisten) stop();
      for (const handle of timers) clock.clearTimeout(handle);
      timers.clear();
    },
  };
}
