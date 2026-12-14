import { describe, expect, it } from 'vitest';
import {
  ACK_TIMEOUT_MS,
  MAX_CONCURRENT_CALLS,
  MAX_READ_RETRIES,
  STABLE_MS,
  backoffDelay,
  startChildRecords,
  type ChildRecordsClock,
  type ChildRecordsState,
  type ChildRecordsTransport,
  type HostReply,
  type RelayCallBody,
} from '@/renderer/services/runtime/ChildRecords';
import { discoveryFor, hostReply } from '../../../fixtures/studio-93-s3';

const EPOCH = 'bb91de8c2a574845aefc7348cd6cf1ea';
const flush = () => new Promise((resolve) => setImmediate(resolve));

type Pending = {
  kind: 'discover' | 'call';
  body?: RelayCallBody;
  signal: AbortSignal;
  resolve: (reply: HostReply) => void;
};

function fakeHost() {
  const pending: Pending[] = [];
  const sent: { name: string; data: unknown }[] = [];
  const listeners = new Map<string, Set<(data: unknown, frameBytes?: number) => void>>();
  let socketOpen = true;
  const transport: ChildRecordsTransport = {
    discover: (_conversationId, signal) =>
      new Promise((resolve) => pending.push({ kind: 'discover', signal, resolve })),
    call: (_conversationId, body, signal) =>
      new Promise((resolve) => pending.push({ kind: 'call', body, signal, resolve })),
    send: (name, data) => {
      sent.push({ name, data });
      return socketOpen;
    },
    listen: (name, listener) => {
      const set = listeners.get(name) ?? new Set();
      set.add(listener);
      listeners.set(name, set);
      return () => set.delete(listener);
    },
  };
  return {
    transport,
    pending,
    sent,
    listeners,
    closeSocket: () => {
      socketOpen = false;
    },
    emit: (name: string, data?: unknown, frameBytes?: number) =>
      listeners.get(name)?.forEach((listener) => listener(data, frameBytes)),
    /** Answer the oldest open request. */
    async answer(reply: HostReply): Promise<Pending> {
      const next = pending.shift();
      if (!next) throw new Error('no pending request');
      next.resolve(reply);
      await flush();
      return next;
    },
  };
}

function fakeClock(random = 0.5) {
  let now = 0;
  let next = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const clock: ChildRecordsClock = {
    setTimeout: (callback, ms) => {
      const handle = next++;
      timers.set(handle, { at: now + ms, callback });
      return handle;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
    random: () => random,
  };
  return {
    clock,
    timers,
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= until)
          .toSorted((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = until;
    },
  };
}

const ok = (result: unknown): HostReply => ({ kind: 'success', data: { result } });
const row = (id: string, seq = 2) => ({
  id,
  parentToolCallId: 'call-1',
  profile: 'worker',
  state: 'running',
  end: null,
  seq,
  lowSeq: 1,
});
const list = (ids: string[]) =>
  ok({ epoch: EPOCH, children: ids.map((id) => row(id)), nextPage: null, childApprovals: true, notice: null });
const ack = (relaySeq = 0) => ({ conversationId: 'c-17', bindingId: 'b-21', relaySeq });

function start(random?: number) {
  const host = fakeHost();
  const time = fakeClock(random);
  const changes: ChildRecordsState[] = [];
  const driver = startChildRecords({
    conversationId: 'c-17',
    transport: host.transport,
    clock: time.clock,
    onChange: (state) => changes.push(state),
  });
  return { host, time, driver, changes };
}

/** Discovery, subscription, ACK and a one-page list of `ids`. */
async function ready(ids: string[] = ['sub-a']) {
  const run = start();
  await run.host.answer(hostReply(discoveryFor()));
  run.host.emit('conversation.acpExtensionsSubscribed', ack());
  await run.host.answer(list(ids));
  return run;
}

describe('S3 child records driver', () => {
  it('connects at once, subscribes after discovery and lists after the ACK', async () => {
    const { host, time } = start();
    expect(host.pending.map((request) => request.kind)).toEqual(['discover']);
    expect(time.timers.size).toBe(0);
    await host.answer(hostReply(discoveryFor()));
    expect(host.sent).toEqual([
      { name: 'conversation.subscribeAcpExtensions', data: { conversationId: 'c-17', bindingId: 'b-21' } },
    ]);
    expect(host.pending).toEqual([]);
    host.emit('conversation.acpExtensionsSubscribed', ack());
    expect(host.pending.map((request) => request.body)).toEqual([
      { bindingId: 'b-21', method: '_aelix/session/children/list', payload: {} },
    ]);
  });

  it('reads a listed child only once its records are opened, from the start', async () => {
    const { host, driver } = await ready(['sub-a', 'sub-b']);
    expect(host.pending).toEqual([]);
    driver.expand(EPOCH, 'sub-b', true);
    expect(host.pending.map((request) => request.body)).toEqual([
      { bindingId: 'b-21', method: '_aelix/session/children/events', payload: { epoch: EPOCH, childId: 'sub-b' } },
    ]);
  });

  const page = (id: string) => ok({ epoch: EPOCH, events: [], nextSeq: 3, lowSeq: 1, gap: false, hasMore: false, id });

  it(`keeps at most ${MAX_CONCURRENT_CALLS} relay calls in flight per binding`, async () => {
    const { host, driver } = await ready(['c1', 'c2', 'c3', 'c4', 'c5', 'c6']);
    for (const id of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']) driver.expand(EPOCH, id, true);
    expect(host.pending).toHaveLength(MAX_CONCURRENT_CALLS);
    await host.answer(page('c1'));
    expect(host.pending).toHaveLength(MAX_CONCURRENT_CALLS);
    expect(host.pending.map((request) => request.body?.payload.childId)).toEqual(['c2', 'c3', 'c4', 'c5']);
  });

  it(`counts the calls of a superseded attempt toward the ${MAX_CONCURRENT_CALLS}-call cap`, async () => {
    const { host, driver } = await ready(['c1', 'c2', 'c3', 'c4']);
    for (const id of ['c1', 'c2', 'c3', 'c4']) driver.expand(EPOCH, id, true);
    expect(host.pending).toHaveLength(MAX_CONCURRENT_CALLS);
    // A compact resync replaces the attempt while the four reads are still open.
    host.emit('conversation.acpExtension', {
      ...ack(1),
      method: '_aelix/session/children/activity',
      payload: { epoch: EPOCH, resync: true },
    });
    expect(driver.getState().phase).toBe('snapshot');
    expect(host.pending).toHaveLength(MAX_CONCURRENT_CALLS);
    await host.answer(page('c1'));
    expect(host.pending.map((request) => request.body?.method)).toEqual([
      ...Array.from({ length: MAX_CONCURRENT_CALLS - 1 }, () => '_aelix/session/children/events'),
      '_aelix/session/children/list',
    ]);
  });

  it('retries a lost read with the same cursor after backoff, then shows the failure', async () => {
    const { host, time, driver } = await ready(['sub-a']);
    driver.expand(EPOCH, 'sub-a', true);
    for (let failure = 1; failure <= MAX_READ_RETRIES; failure += 1) {
      // oxlint-disable-next-line no-await-in-loop
      const lost = await host.answer({ kind: 'failure', status: 0 });
      expect(host.pending).toEqual([]);
      expect(driver.getState().children['sub-a']).toMatchObject({ read: 'retrying', readFailures: failure });
      time.advance(backoffDelay(failure, () => 0.5));
      expect(host.pending.map((request) => request.body)).toEqual([lost.body]);
    }
    await host.answer({ kind: 'failure', status: 503 });
    time.advance(30_000);
    expect(host.pending).toEqual([]);
    expect(driver.getState().children['sub-a'].read).toBe('failed');
    driver.retryRead(EPOCH, 'sub-a');
    expect(host.pending.map((request) => request.body?.payload)).toEqual([{ epoch: EPOCH, childId: 'sub-a' }]);
  });

  it('waits at least the Retry-After of a rate-limited read', async () => {
    const { host, time, driver } = await ready(['sub-a']);
    driver.expand(EPOCH, 'sub-a', true);
    await host.answer({ kind: 'failure', status: 429, code: 'EXT_RATE_LIMITED', retryAfterMs: 5000 });
    time.advance(4999);
    expect(host.pending).toEqual([]);
    time.advance(1);
    expect(host.pending).toHaveLength(1);
  });

  it('bounds the post-ACK buffer by the received frame text when the transport has it', async () => {
    const { host, driver } = start();
    await host.answer(hostReply(discoveryFor()));
    host.emit('conversation.acpExtensionsSubscribed', ack());
    const frame = { ...ack(1), method: '_aelix/session/children/activity', payload: { epoch: EPOCH, children: [] } };
    host.emit('conversation.acpExtension', frame, 300 * 1024);
    expect(driver.getState().bufferBytes).toBe(300 * 1024);
    host.emit('conversation.acpExtension', { ...frame, relaySeq: 2 }, 300 * 1024);
    expect(driver.getState()).toMatchObject({ phase: 'backoff', buffer: [], bufferBytes: 0 });
  });

  it('measures buffered frames in UTF-8 bytes of their JSON without the frame text', async () => {
    const { host, driver } = start();
    await host.answer(hostReply(discoveryFor()));
    host.emit('conversation.acpExtensionsSubscribed', ack());
    const frame = {
      ...ack(1),
      method: '_aelix/session/children/activity',
      payload: { epoch: EPOCH, children: [{ id: '별별', state: 'running', end: null, seq: 1 }] },
    };
    host.emit('conversation.acpExtension', frame);
    expect(driver.getState().bufferBytes).toBe(new TextEncoder().encode(JSON.stringify(frame)).length);
    expect(driver.getState().bufferBytes).toBeGreaterThan(JSON.stringify(frame).length);
  });

  it('retries a failed discovery after a jittered backoff, not at once', async () => {
    const { host, time } = start(0.5);
    await host.answer({ kind: 'failure', status: 503 });
    expect(host.pending).toEqual([]);
    time.advance(backoffDelay(1, () => 0.5) - 1);
    expect(host.pending).toEqual([]);
    time.advance(1);
    expect(host.pending.map((request) => request.kind)).toEqual(['discover']);
  });

  it('waits at least the Retry-After before retrying a rate-limited discovery', async () => {
    const { host, time } = start(0.5);
    await host.answer({ kind: 'failure', status: 429, code: 'EXT_RATE_LIMITED', retryAfterMs: 5000 });
    time.advance(4999);
    expect(host.pending).toEqual([]);
    time.advance(1);
    expect(host.pending.map((request) => request.kind)).toEqual(['discover']);
  });

  it('bounds the delay by min(30 s, 2^n s), sampled between half and the ceiling', () => {
    expect([backoffDelay(1, () => 0), backoffDelay(1, () => 1)]).toEqual([500, 1000]);
    expect([backoffDelay(3, () => 0), backoffDelay(3, () => 1)]).toEqual([2000, 4000]);
    expect([backoffDelay(6, () => 0), backoffDelay(6, () => 1), backoffDelay(40, () => 1)]).toEqual([
      15_000, 30_000, 30_000,
    ]);
  });

  it('resets the backoff after a snapshot stays healthy for 30 s', async () => {
    const { host, time, driver } = start(0);
    await host.answer({ kind: 'failure', status: 503 });
    time.advance(backoffDelay(1, () => 0));
    await host.answer(hostReply(discoveryFor()));
    host.emit('conversation.acpExtensionsSubscribed', ack());
    await host.answer(list([]));
    expect(driver.getState()).toMatchObject({ phase: 'ready', failures: 1 });
    time.advance(STABLE_MS - 1);
    expect(driver.getState().failures).toBe(1);
    time.advance(1);
    expect(driver.getState().failures).toBe(0);
  });

  it('gives up on a missing ACK and subscribes again after backoff', async () => {
    const { host, time, driver } = start(0);
    await host.answer(hostReply(discoveryFor()));
    time.advance(ACK_TIMEOUT_MS - 1);
    expect(driver.getState().phase).toBe('subscribing');
    time.advance(1);
    expect(driver.getState().phase).toBe('backoff');
    time.advance(backoffDelay(1, () => 0));
    await host.answer(hostReply(discoveryFor()));
    expect(host.sent.filter((frame) => frame.name === 'conversation.subscribeAcpExtensions')).toHaveLength(2);
  });

  it('treats a subscribe on a closed socket as a transport failure', async () => {
    const { host, driver } = start();
    host.closeSocket();
    await host.answer(hostReply(discoveryFor()));
    expect(driver.getState()).toMatchObject({ phase: 'backoff', failures: 1 });
  });

  it('releases the subscription before resubscribing after a missed relay frame', async () => {
    const { host, time } = await ready([]);
    host.emit('conversation.acpExtension', {
      ...ack(2),
      method: '_aelix/session/children/activity',
      payload: { epoch: EPOCH, resync: true },
    });
    expect(host.sent.at(-1)).toEqual({
      name: 'conversation.unsubscribeAcpExtensions',
      data: { conversationId: 'c-17', bindingId: 'b-21' },
    });
    time.advance(backoffDelay(1, () => 0.5));
    expect(host.pending.map((request) => request.kind)).toEqual(['discover']);
  });

  it('rediscovers after the realtime socket reconnects', async () => {
    const { host, time, driver } = await ready([]);
    host.emit('realtime.reconnected');
    expect(driver.getState().phase).toBe('backoff');
    time.advance(backoffDelay(1, () => 0.5));
    expect(host.pending.map((request) => request.kind)).toEqual(['discover']);
  });

  it('feeds parent projections from the message stream', async () => {
    const { host, driver } = await ready(['sub-a']);
    host.emit('message.stream', {
      conversation_id: 'c-17',
      bindingId: 'b-21',
      type: 'acp_tool_call',
      data: {
        update: { session_update: 'tool_call_update', tool_call_id: 'call-1' },
        _meta: { 'aelix/child': { id: 'sub-a', epoch: EPOCH, seq: 7, event: 'text' } },
      },
    });
    expect(driver.getState().children['sub-a'].knownSeq).toBe(7);
  });

  it('unsubscribes on dispose, stops listening and ignores late replies', async () => {
    const { host, time, driver, changes } = await ready(['sub-a']);
    driver.expand(EPOCH, 'sub-a', true);
    const read = host.pending[0];
    driver.dispose();
    expect(host.sent.at(-1)).toEqual({
      name: 'conversation.unsubscribeAcpExtensions',
      data: { conversationId: 'c-17', bindingId: 'b-21' },
    });
    expect([...host.listeners.values()].every((set) => set.size === 0)).toBe(true);
    expect(read.signal.aborted).toBe(true);
    expect(time.timers.size).toBe(0);
    const seen = changes.length;
    await host.answer(ok({ epoch: EPOCH, events: [], nextSeq: 3, lowSeq: 1, gap: false, hasMore: false }));
    expect(changes).toHaveLength(seen);
  });
});
