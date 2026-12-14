import { selectChildRecordsNeeds } from './needs';
import { createChildRecordsState, reduceChildRecords } from './reducer';
import type { ChildRecordsAction, ChildRecordsNeed, ChildRecordsState, HostReply } from './types';
import { S3_EVENTS, S3_METHODS } from './wire';

export type RelayCallBody = { bindingId: string; method: string; payload: Record<string, unknown> };

/** Everything the driver needs from the host; reads only (slice 1). */
export type ChildRecordsTransport = {
  /** Protected discovery GET; never rejects. */
  discover: (conversationId: string, signal: AbortSignal) => Promise<HostReply>;
  /** One relay POST; never rejects. */
  call: (conversationId: string, body: RelayCallBody, signal: AbortSignal) => Promise<HostReply>;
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
export const STREAM_EVENTS = { reconnected: 'realtime.reconnected', message: 'message.stream' } as const;
export const ACK_TIMEOUT_MS = 10_000;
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

export type ChildRecordsDriver = {
  getState: () => ChildRecordsState;
  /** Open or close one child's records; only open children are read. */
  expand: (epoch: string, childId: string, open: boolean) => void;
  /** Read a failed or incomplete child again. */
  retryRead: (epoch: string, childId: string) => void;
  dispose: () => void;
};

/**
 * Run the read side of one conversation's S3 children: discovery, subscription,
 * snapshot and per-child reads, recovering as the reducer decides.
 */
export function startChildRecords(options: {
  conversationId: string;
  transport: ChildRecordsTransport;
  onChange: (state: ChildRecordsState) => void;
  clock?: ChildRecordsClock;
}): ChildRecordsDriver {
  const { conversationId, transport, onChange } = options;
  const clock = options.clock ?? defaultClock;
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

  function request(need: Extract<ChildRecordsNeed, { kind: 'discover' | 'list' | 'events' }>): void {
    const { tag } = need;
    dispatch({ type: 'requestStarted', tag });
    if (need.kind === 'discover') {
      void transport
        .discover(conversationId, lifetime.signal)
        .catch(() => failed)
        .then((reply) => dispatch({ type: 'discovered', tag, reply }));
      return;
    }
    const method = need.kind === 'list' ? S3_METHODS.list : S3_METHODS.events;
    const body = { bindingId: tag.bindingId ?? '', method, payload: need.payload };
    void transport
      .call(conversationId, body, lifetime.signal)
      .catch(() => failed)
      .then((reply) =>
        dispatch(need.kind === 'list' ? { type: 'listed', tag, reply } : { type: 'eventsRead', tag, reply })
      );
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
    transport.listen(STREAM_EVENTS.message, (data) => dispatch({ type: 'projection', data })),
  ];
  pump();

  return {
    getState: () => state,
    expand: (epoch, childId, open) => dispatch({ type: 'expand', epoch, childId, open }),
    retryRead: (epoch, childId) => dispatch({ type: 'retryRead', epoch, childId }),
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
