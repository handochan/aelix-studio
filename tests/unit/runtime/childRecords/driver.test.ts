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
  signal?: AbortSignal;
  resolve: (reply: HostReply) => void;
};
type Answer = { callId: string; body: { msg_id: string; data: string }; resolve: (reply: HostReply) => void };

function fakeHost() {
  const pending: Pending[] = [];
  /** Confirmations reads and answers use their own routes, so they never sit in `pending`. */
  const questions: { signal: AbortSignal; resolve: (reply: HostReply) => void }[] = [];
  const answers: Answer[] = [];
  const sent: { name: string; data: unknown }[] = [];
  const listeners = new Map<string, Set<(data: unknown, frameBytes?: number) => void>>();
  let socketOpen = true;
  const transport: ChildRecordsTransport = {
    discover: (_conversationId, signal) =>
      new Promise((resolve) => pending.push({ kind: 'discover', signal, resolve })),
    call: (_conversationId, body, signal) =>
      new Promise((resolve) => pending.push({ kind: 'call', body, signal, resolve })),
    confirmations: (_conversationId, signal) => new Promise((resolve) => questions.push({ signal, resolve })),
    confirm: (_conversationId, callId, body) => new Promise((resolve) => answers.push({ callId, body, resolve })),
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
    questions,
    answers,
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

  const question = {
    conversation_id: 'c-17',
    bindingId: 'b-21',
    msg_id: 'p-1',
    turn_id: '',
    type: 'acp_permission',
    data: {
      tool_call: {
        tool_call_id: 'sub-a:t9',
        title: 'bash',
        kind: 'execute',
        raw_input: { command: 'true' },
        _meta: { parentToolCallId: 'call-1', 'aelix/child': { id: 'sub-a', epoch: EPOCH, profile: 'worker' } },
      },
      options: [
        { option_id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { option_id: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    },
  };

  it('posts one answer for the question, however often it is clicked', async () => {
    const { host, driver } = await ready(['sub-a']);
    host.emit('message.stream', question);
    driver.answer('p-1', 'allow-once');
    driver.answer('p-1', 'reject-once');
    expect(host.answers).toEqual([
      expect.objectContaining({ callId: 'sub-a:t9', body: { msg_id: 'p-1', data: 'allow-once' } }),
    ]);
    host.answers[0].resolve({ kind: 'success', data: undefined });
    await flush();
    driver.answer('p-1', 'allow-once');
    expect(host.answers).toHaveLength(1);
    expect(driver.getState().questions[0]).toMatchObject({ result: 'answered', choice: 'allow-once' });
  });

  it('closes a question the Host takes back', async () => {
    const { host, driver } = await ready(['sub-a']);
    host.emit('message.stream', question);
    host.emit('confirmation.remove', { conversation_id: 'c-17', bindingId: 'b-21', id: 'p-1' });
    driver.answer('p-1', 'allow-once');
    expect(host.answers).toEqual([]);
    expect(driver.getState().questions[0].status).toBe('settled');
  });

  it('retries a failed confirmations read with backoff', async () => {
    const { host, time } = await ready([]);
    host.questions[0].resolve({ kind: 'failure', status: 429, retryAfterMs: 5000 });
    await flush();
    expect(host.questions).toHaveLength(1);
    time.advance(4999);
    expect(host.questions).toHaveLength(1);
    time.advance(1);
    expect(host.questions).toHaveLength(2);
  });

  it('posts one steer, and does not take it back when the chat is left', async () => {
    const { host, driver } = await ready(['sub-a']);
    const sent = driver.steer(EPOCH, 'sub-a', 'Check the table only');
    expect(sent).toEqual({ requestId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7/) });
    const requestId = 'requestId' in sent ? sent.requestId : '';
    expect(host.pending.map((request) => request.body)).toEqual([
      {
        bindingId: 'b-21',
        method: '_aelix/session/children/steer',
        payload: { epoch: EPOCH, childId: 'sub-a', text: 'Check the table only', mode: 'steer', requestId },
      },
    ]);
    const [write] = host.pending;
    driver.dispose();
    expect(write.signal).toBeUndefined();
  });

  it.each([
    ['a blank line', '  ', 'invalid'],
    ['a NUL', 'a\0b', 'invalid'],
    ['half a character', 'a\ud800', 'invalid'],
    ['a line over 64 KiB once encoded', '별'.repeat(22_000), 'tooLarge'],
  ])('sends nothing for %s', async (_name, text, problem) => {
    const { host, driver } = await ready(['sub-a']);
    expect(driver.steer(EPOCH, 'sub-a', text)).toEqual({ problem });
    expect(host.pending).toEqual([]);
  });

  it('says so when the child cannot take a line', async () => {
    const { host, driver } = await ready(['sub-a']);
    expect(driver.steer(EPOCH, 'sub-z', 'hello')).toEqual({ problem: 'unavailable' });
    host.emit('realtime.reconnected');
    expect(driver.steer(EPOCH, 'sub-a', 'hello')).toEqual({ problem: 'unavailable' });
    expect(host.pending).toEqual([]);
  });

  it('looks an uncertain stop up when asked, without stopping again', async () => {
    const { host, driver } = await ready(['sub-a']);
    driver.stop(EPOCH, 'sub-a');
    const stop = await host.answer({ kind: 'failure', status: 0 });
    // The snapshot is read again; the stop is not sent again.
    await host.answer(list(['sub-a']));
    expect(host.pending).toEqual([]);
    driver.lookUp(String(stop.body?.payload.requestId));
    expect(host.pending.map((request) => request.body)).toEqual([
      {
        bindingId: 'b-21',
        method: '_aelix/session/requests/lookup',
        payload: { requestId: stop.body?.payload.requestId },
      },
    ]);
    await host.answer(ok({ status: 'completed', result: { state: 'stopped' } }));
    expect(driver.getState().receipts).toEqual([expect.objectContaining({ kind: 'stop', status: 'accepted' })]);
  });

  it('wakes the parent once it is idle', async () => {
    const { host, driver } = await ready([]);
    const key = '019aa111-0000-7000-8000-000000000040';
    host.emit('conversation.acpExtension', {
      ...ack(1),
      method: '_aelix/session/children/notice',
      payload: { event: 'queued', data: {}, requestId: key },
    });
    expect(host.pending).toEqual([]);
    driver.observeParent(true);
    expect(host.pending.map((request) => request.body)).toEqual([
      { bindingId: 'b-21', method: '_aelix/session/children/notices', payload: { requestId: key } },
    ]);
  });

  it('discovers again once the chat’s runtime is up', async () => {
    const { host, driver } = start();
    await host.answer({ kind: 'failure', status: 409, code: 'EXT_NO_LIVE_TASK' });
    expect(host.pending).toEqual([]);
    driver.runtimeReady();
    expect(host.pending.map((request) => request.kind)).toEqual(['discover']);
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
    expect(read.signal?.aborted).toBe(true);
    expect(time.timers.size).toBe(0);
    const seen = changes.length;
    await host.answer(ok({ epoch: EPOCH, events: [], nextSeq: 3, lowSeq: 1, gap: false, hasMore: false }));
    expect(changes).toHaveLength(seen);
  });
});
