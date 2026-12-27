import { describe, expect, it } from 'vitest';
import {
  MAX_CONCURRENT_CALLS,
  callsInFlight,
  canLookUp,
  noticeRunning,
  selectChildRecordsNeeds,
  writeBlock,
  type ChildReceipt,
  type HostReply,
  type RequestTag,
} from '@/renderer/services/runtime/ChildRecords';
import { Harness, discoveryFor, hostReply, seedReady, trace, type Wire } from '../../../fixtures/studio-93-s3';

const EPOCH = 'bb91de8c2a574845aefc7348cd6cf1ea';
const NEW_EPOCH = '21b911dd903b4a0581ac4abe714ecb2f';
const CONVERSATION = 'c-17';
const STEER = '_aelix/session/children/steer';
const STOP = '_aelix/session/children/stop';
const LOOKUP = '_aelix/session/requests/lookup';
const WAKE = '_aelix/session/children/notices';
const KEY = '019aa111-0000-7000-8000-000000000040';
const NEXT_KEY = '019aa111-0000-7000-8000-000000000041';
const ID = '019aa111-0000-7000-8000-0000000000a1';

const row = (id: string, extra: Wire = {}): Wire => ({
  id,
  parentToolCallId: 'call-1',
  profile: 'worker',
  state: 'running',
  end: null,
  seq: 4,
  lowSeq: 1,
  ...extra,
});
const listOf = (children: Wire[], extra: Wire = {}): Wire => ({
  epoch: EPOCH,
  children,
  nextPage: null,
  childApprovals: true,
  notice: null,
  ...extra,
});
/** A subscribed chat with sub-a and sub-b running. */
const ready = (extra: Wire = {}, options: { discovery?: Wire; relaySeq?: number } = {}): Harness =>
  seedReady({ list: listOf([row('sub-a'), row('sub-b')], extra), ...options });

const ok = (result: unknown): HostReply => ({ kind: 'success', data: { result } });
const fail = (status: number, code?: string, rpcCode?: number): HostReply => ({
  kind: 'failure',
  status,
  ...(code ? { code } : {}),
  ...(rpcCode === undefined ? {} : { rpcCode }),
});
/** The reply frame of a trace, as the transport reports it. */
const replyOf = (id: string, index: number): HostReply => hostReply(trace(id).frames[index].wire);
const receipt = (harness: Harness, requestId: string): ChildReceipt => {
  const found = harness.state.receipts.find((candidate) => candidate.requestId === requestId);
  if (!found) throw new Error('no receipt ' + requestId);
  return found;
};
const steer = (harness: Harness, childId = 'sub-a', requestId = ID, epoch = EPOCH): RequestTag | undefined =>
  harness.write(STEER, { epoch, childId, text: 'Fixture steer', requestId });
const stop = (harness: Harness, childId = 'sub-b', requestId = ID, epoch = EPOCH): RequestTag | undefined =>
  harness.write(STOP, { epoch, childId, requestId });
const settle = (harness: Harness, tag: RequestTag | undefined, reply: HostReply): void => {
  if (!tag) throw new Error('nothing was sent');
  harness.dispatch({ type: tag.kind === 'lookup' ? 'lookedUp' : 'written', tag, reply });
};
/** Writes the model wants to send now, of any kind. */
const writesDue = (harness: Harness): unknown[] => harness.needs().filter((need) => need.kind === 'write');
const block = (harness: Harness, kind: 'steer' | 'stop', childId = 'sub-b') =>
  writeBlock(harness.state, { epoch: EPOCH, childId }, kind);
const hint = (harness: Harness, children: Wire[], epoch = EPOCH, extra: Wire = {}): void => {
  harness.dispatch({
    type: 'relay',
    bytes: 128,
    data: {
      conversationId: CONVERSATION,
      bindingId: 'b-21',
      relaySeq: harness.state.relaySeq + 1,
      method: '_aelix/session/children/activity',
      payload: { epoch, children, ...extra },
    },
  });
};
const relist = (harness: Harness, result: Wire): void => {
  harness.dispatch({ type: 'listed', tag: harness.start('list', {})!, reply: ok(result) });
};

describe('S3 steer and stop', () => {
  it.each([
    ['steer-selected-child', '31', 'sub-a', 'accepted'],
    ['stop-selected-child', '33', 'sub-b', 'accepted'],
    ['native-not-sent', '35', 'sub-a', 'refused'],
  ])('%s: sends exactly the traced request to one child', (id, exchange, childId, status) => {
    const harness = ready().replay(trace(id));
    expect(harness.unsolicited).toEqual([]);
    expect(harness.exchanges.get(exchange)).toMatchObject({ kind: 'write', bindingId: 'b-21', childId });
    expect(harness.state.receipts).toEqual([expect.objectContaining({ child: { id: childId, epoch: EPOCH }, status })]);
  });

  it('leaves the end of a stopped child to its own terminal record', () => {
    const harness = ready().replay(trace('stop-selected-child'));
    expect(harness.state.children['sub-b']).toMatchObject({ state: 'running', end: null });
    expect(block(harness, 'stop')).toBe('stopping');
    expect(block(harness, 'steer')).toBe('stopping');
    expect(block(harness, 'stop', 'sub-a')).toBeNull();
    hint(harness, [{ id: 'sub-b', state: 'stopped', end: 'stopped', seq: 9 }]);
    expect(block(harness, 'stop')).toBe('unavailable');
  });

  it('never sends a request ID twice (duplicate-and-lookup)', () => {
    const harness = ready().replay(trace('duplicate-and-lookup'));
    // 37 repeats the write; 38 looks up a write whose reply already arrived.
    expect(harness.unsolicited).toEqual(['37', '38']);
    expect(harness.state.receipts).toHaveLength(1);
  });

  it('keeps the same child ID under two parents apart (same-id-two-parents)', () => {
    const source = trace('same-id-two-parents');
    const first = ready();
    const second = seedReady({
      conversationId: 'c-18',
      bindingId: 'b-22',
      list: { ...listOf([row('sub-a')]), epoch: NEW_EPOCH },
    });
    const sentA = steer(first, 'sub-a', '019aa111-0000-7000-8000-000000000086');
    const sentB = second.write(STOP, {
      epoch: NEW_EPOCH,
      childId: 'sub-a',
      requestId: '019aa111-0000-7000-8000-000000000087',
    });
    settle(second, sentB, hostReply(source.frames[8].wire));
    settle(first, sentA, hostReply(source.frames[11].wire));
    expect(first.state.receipts).toEqual([
      expect.objectContaining({ kind: 'steer', bindingId: 'b-21', status: 'accepted' }),
    ]);
    expect(second.state.receipts).toEqual([
      expect.objectContaining({ kind: 'stop', bindingId: 'b-22', status: 'accepted' }),
    ]);
    // The other parent's epoch is not a child of this one.
    expect(stop(first, 'sub-a', KEY, NEW_EPOCH)).toBeUndefined();
  });

  it('takes no line for a child whose process is not up yet, but can stop it', () => {
    const harness = seedReady({ list: listOf([row('sub-b', { state: 'starting', seq: 1 })]) });
    expect([block(harness, 'steer'), block(harness, 'stop')]).toEqual(['starting', null]);
    expect(steer(harness, 'sub-b')).toBeUndefined();
  });

  it('offers nothing for a child of another epoch, or one the runtime no longer lists', () => {
    const harness = ready();
    expect(writeBlock(harness.state, { epoch: NEW_EPOCH, childId: 'sub-a' }, 'stop')).toBe('unavailable');
    expect(stop(harness, 'sub-a', ID, NEW_EPOCH)).toBeUndefined();
    expect(harness.state.receipts).toEqual([]);
    hint(harness, [], EPOCH, { resync: true });
    relist(harness, listOf([row('sub-a')]));
    expect(harness.state.children['sub-b']).toMatchObject({ state: 'running', end: null, live: false });
    expect([block(harness, 'steer'), block(harness, 'stop')]).toEqual(['unavailable', 'unavailable']);
  });

  it('sends no blank line', () => {
    const harness = ready();
    harness.dispatch({ type: 'write', kind: 'steer', requestId: ID, epoch: EPOCH, childId: 'sub-a', text: ' \n' });
    expect(harness.state.receipts).toEqual([]);
  });
});

describe('S3 write refusals and uncertain outcomes', () => {
  /** The trace answers a stop; the same reply settles the model's own. */
  it.each([
    ['other-parent', 3, 'unavailable'],
    ['unknown-child', 3, 'unavailable'],
    ['stale-epoch', 3, 'stale'],
    ['stale-binding', 1, 'stale'],
    ['method-outside-runtime', 1, 'unavailable'],
    ['method-withdrawn-at-dispatch', 3, 'unavailable'],
    ['ended', 3, 'ended'],
    ['session-changing', 3, 'changing'],
    ['dedup-capacity', 3, 'busy'],
    ['request-id-conflict', 3, 'failed'],
  ])('%s is a definite refusal: nothing was written', (id, index, reason) => {
    const harness = ready();
    settle(harness, stop(harness), replyOf(id, index));
    expect(receipt(harness, ID)).toMatchObject({ status: 'refused', reason });
    expect(writesDue(harness)).toEqual([]);
  });

  it.each([
    ['a lost reply', fail(0)],
    ['a request timeout', fail(408)],
    ['a server error', fail(500, 'INTERNAL_ERROR')],
    ['a gateway timeout', fail(504, 'EXT_OUTCOME_UNKNOWN')],
    ['a binding replaced after the handoff', fail(409, 'EXT_OUTCOME_UNKNOWN')],
    ['an unnamed conflict', fail(409)],
    ['an unnamed agent error', fail(422, 'EXT_AGENT_ERROR', -32603)],
    ['delivery unknown', fail(422, 'EXT_AGENT_ERROR', -33100)],
    ['a result that is not one', ok({ outcome: 'delivered' })],
    ['an empty result', ok(null)],
  ])('%s proves nothing, so the write is unknown and never sent again', (_name, reply) => {
    const harness = ready();
    settle(harness, steer(harness), reply);
    expect(receipt(harness, ID)).toMatchObject({ status: 'unknown', reason: null });
    harness.settleTimers();
    expect(writesDue(harness)).toEqual([]);
  });

  it.each([
    ['no state', {}],
    ['a state native does not have', { state: 'vanished' }],
  ])('does not take a stop result with %s for an answer', (_name, result) => {
    const harness = ready();
    settle(harness, stop(harness), ok(result));
    expect(receipt(harness, ID).status).toBe('unknown');
  });

  it('settles a write once: a repeated reply changes nothing', () => {
    const harness = ready();
    const tag = steer(harness);
    settle(harness, tag, ok({ outcome: 'queued' }));
    const settled = receipt(harness, ID);
    settle(harness, tag, fail(0));
    expect(receipt(harness, ID)).toEqual(settled);
  });

  it.each([
    ['an expired session', fail(401, 'AUTH_REQUIRED'), 'failed'],
    ['a missing CSRF token', fail(403, 'CSRF_INVALID'), 'failed'],
    ['a body over the limit', fail(413, 'EXT_TOO_LARGE'), 'failed'],
    ['a rate limit', fail(429, 'EXT_RATE_LIMITED'), 'busy'],
  ])('%s is refused before the handoff', (_name, reply, reason) => {
    const harness = ready();
    settle(harness, stop(harness), reply);
    expect(receipt(harness, ID)).toMatchObject({ status: 'refused', reason });
    // The user can ask again; that is a new request. Nothing else is read into a rate limit.
    expect(block(harness, 'stop')).toBeNull();
    expect(harness.needs()).toEqual([]);
  });

  it('removes a withdrawn operation at once and keeps the other one', () => {
    const harness = ready();
    settle(harness, stop(harness), replyOf('method-outside-runtime', 1));
    expect(block(harness, 'stop')).toBe('unavailable');
    expect(block(harness, 'steer')).toBeNull();
  });

  it('refreshes the snapshot after a refusal, and nothing of it reaches the new child (reload-reuses-child-before-dispatch)', () => {
    const source = trace('reload-reuses-child-before-dispatch');
    const harness = ready().replay(source);
    expect(harness.unsolicited).toEqual([]);
    const child = harness.state.children['sub-a'];
    expect(child).toMatchObject({ epoch: source.expect.newEpoch, state: 'starting' });
    expect(harness.state.receipts).toEqual([
      expect.objectContaining({ child: { id: 'sub-a', epoch: EPOCH }, status: 'refused', reason: 'stale' }),
    ]);
    expect(writeBlock(harness.state, { epoch: NEW_EPOCH, childId: 'sub-a' }, 'stop')).toBeNull();
  });

  it('can be asked again after a refusal while a command ran, once the list is in', () => {
    const harness = ready();
    settle(harness, stop(harness), ok({ accepted: false, reason: 'session-changing' }));
    // ACP serves the list also while the command runs, and asks for another one when it is over.
    relist(harness, listOf([row('sub-a'), row('sub-b')]));
    expect(block(harness, 'stop')).toBeNull();
    const again = '019aa111-0000-7000-8000-0000000000a2';
    settle(harness, stop(harness, 'sub-b', again), ok({ state: 'running' }));
    expect(harness.state.receipts).toEqual([expect.objectContaining({ requestId: again, status: 'accepted' })]);
  });

  it('keeps the reason of such a refusal when only the connection is lost afterwards', () => {
    const harness = ready();
    settle(harness, stop(harness), ok({ accepted: false, reason: 'session-changing' }));
    harness.dispatch({ type: 'transportLost' });
    expect(receipt(harness, ID)).toMatchObject({ status: 'refused', reason: 'changing' });
  });

  it('rediscovers when the write says its binding is gone', () => {
    const harness = ready();
    settle(harness, stop(harness), replyOf('stale-binding', 1));
    expect(harness.state).toMatchObject({ phase: 'backoff', backoffNext: 'discover' });
  });
});

describe('S3 lookup', () => {
  const unknown = (): Harness => {
    const harness = ready();
    settle(harness, steer(harness), fail(0));
    return harness;
  };

  it('asks only when the user does, and sends nothing else (unknown-steer-lookup-only)', () => {
    const harness = ready().replay(trace('unknown-steer-lookup-only'));
    expect(harness.unsolicited).toEqual([]);
    expect(harness.state.receipts).toEqual([
      expect.objectContaining({ kind: 'steer', status: 'unknown', lookup: 'unconfirmed' }),
    ]);
    expect(harness.actions.filter((action) => action.type === 'written')).toHaveLength(
      trace('unknown-steer-lookup-only').expect.nativeCalls as number
    );
    expect(writesDue(harness)).toEqual([]);
  });

  it('is not sent by itself after a lost reply; only the snapshot is read again', () => {
    expect(unknown().needs()).toEqual([expect.objectContaining({ kind: 'list', payload: {} })]);
  });

  it.each([
    ['a queued line', { status: 'completed', result: { outcome: 'queued' } }, 'accepted', null],
    ['a line native did not send', { status: 'completed', result: { outcome: 'not_sent' } }, 'refused', 'notSent'],
    ['a safe RPC code', { status: 'completed', rpcCode: -33102 }, 'refused', 'unavailable'],
  ])('settles the original receipt from %s', (_name, result, status, reason) => {
    const harness = unknown();
    settle(harness, harness.write(LOOKUP, { requestId: ID }), ok(result));
    expect(receipt(harness, ID)).toMatchObject({ status, reason, lookup: 'idle' });
  });

  it.each([
    ['pending', ok({ status: 'pending' }), 'pending'],
    ['unknown', ok({ status: 'unknown' }), 'unconfirmed'],
    ['unavailable', ok({ status: 'unavailable', reason: 'result-too-large' }), 'unconfirmed'],
    ['completed with an unknown code', ok({ status: 'completed', rpcCode: -33100 }), 'unconfirmed'],
    ['a failed read', fail(503), 'failed'],
  ])('leaves the write unknown when the lookup says %s', (_name, reply, lookup) => {
    const harness = unknown();
    settle(harness, harness.write(LOOKUP, { requestId: ID }), reply);
    expect(receipt(harness, ID)).toMatchObject({ status: 'unknown', lookup });
    expect(writesDue(harness)).toEqual([]);
  });

  it('sends one lookup at a time, and settles from it once', () => {
    const harness = unknown();
    const tag = harness.write(LOOKUP, { requestId: ID });
    expect(harness.write(LOOKUP, { requestId: ID })).toBeUndefined();
    settle(harness, tag, ok({ status: 'completed', result: { outcome: 'queued' } }));
    const settled = receipt(harness, ID);
    expect(settled.status).toBe('accepted');
    settle(harness, tag, ok({ status: 'unknown' }));
    expect(receipt(harness, ID)).toEqual(settled);
  });

  it('cannot ask a new binding about a write of the old one', () => {
    const harness = unknown();
    harness.dispatch({ type: 'transportLost' });
    harness.dispatch({ type: 'discovered', tag: harness.start('discover')!, reply: hostReply(discoveryFor('b-22')) });
    expect(canLookUp(harness.state, receipt(harness, ID))).toBe(false);
    expect(harness.write(LOOKUP, { requestId: ID })).toBeUndefined();
  });

  it('is offered only when discovery advertises it', () => {
    const discovery = discoveryFor();
    const data = (discovery.body as { data: { requests: string[] } }).data;
    data.requests = data.requests.filter((name) => name !== LOOKUP);
    const harness = ready({}, { discovery });
    settle(harness, steer(harness), fail(0));
    expect(canLookUp(harness.state, receipt(harness, ID))).toBe(false);
  });

  it('answers for an old epoch without touching the child that reuses the ID (same-binding-epoch-receipts)', () => {
    const source = trace('same-binding-epoch-receipts');
    const harness = ready({ notice: { requestId: source.given.initialWake as string } }).replay(source, { until: 22 });
    const lookup = harness.write(LOOKUP, { requestId: '019aa111-0000-7000-8000-000000000151' });
    settle(harness, lookup, hostReply(source.frames[26].wire));
    expect(harness.state.epoch).toBe(NEW_EPOCH);
    expect(harness.state.children['sub-a']).toMatchObject({ epoch: NEW_EPOCH, state: 'starting', end: null });
    expect(harness.state.receipts.map(({ child, status }) => [child?.epoch, status])).toEqual([
      [EPOCH, 'accepted'],
      [EPOCH, 'unknown'],
    ]);
    // The rest of the trace repeats old keys against the new epoch, and wakes with the old key: none is sent.
    harness.dispatch({ type: 'parent', idle: true });
    harness.replay(source, { from: 27, until: 38 });
    expect(harness.unsolicited.slice(-3)).toEqual(['155', '156', '157']);
  });
});

describe('S3 write admission', () => {
  it('offers no individual write that discovery does not advertise (write-fence-unproven)', () => {
    const source = trace('write-fence-unproven');
    const harness = new Harness(CONVERSATION).replay(source, { until: 9 });
    harness.dispatch({ type: 'subscribeSent', attempt: harness.state.attempt, sent: true });
    harness.dispatch({ type: 'ack', data: { conversationId: CONVERSATION, bindingId: 'b-21', relaySeq: 0 } });
    harness.replay(source, { from: 10 });
    expect(harness.state.children['sub-a']).toMatchObject({ state: 'running', live: true });
    expect([block(harness, 'steer', 'sub-a'), block(harness, 'stop', 'sub-a')]).toEqual(['unavailable', 'unavailable']);
    expect(harness.unsolicited).toEqual(['210', '211', '212']);
  });

  it('offers stop alone when only stop is advertised (write-fence-stop-only)', () => {
    const harness = ready({}, { discovery: trace('write-fence-stop-only').frames[9].wire });
    expect([block(harness, 'steer'), block(harness, 'stop')]).toEqual(['unavailable', null]);
  });

  it('adds an operation only with a new binding (expansion-requires-fresh-open)', () => {
    const source = trace('expansion-requires-fresh-open');
    const harness = ready({}, { discovery: source.frames[1].wire });
    const rediscover = (wire: Wire): void => {
      harness.dispatch({ type: 'transportLost' });
      harness.dispatch({ type: 'discovered', tag: harness.start('discover')!, reply: hostReply(wire) });
    };
    rediscover(discoveryFor('b-21'));
    expect(harness.state.methods).toMatchObject({ steer: false, stop: false });
    rediscover(source.frames[7].wire);
    expect(harness.state).toMatchObject({ bindingId: source.expect.newBinding, methods: { steer: true, stop: true } });
  });

  it('sends nothing while the binding is not confirmed', () => {
    const harness = ready();
    harness.dispatch({ type: 'transportLost' });
    expect(block(harness, 'stop')).toBe('reconnecting');
    expect(stop(harness)).toBeUndefined();
    expect(harness.state.receipts).toEqual([]);
  });

  const busyReads = (): { harness: Harness; reads: RequestTag[] } => {
    const ids = ['c1', 'c2', 'c3', 'c4'];
    const harness = seedReady({ list: listOf([...ids, 'sub-b'].map((id) => row(id))) });
    for (const id of ids) harness.expand(id);
    const reads = ids.map((childId) => harness.start('events', { epoch: EPOCH, childId })!);
    return { harness, reads };
  };
  const emptyPage = ok({ epoch: EPOCH, events: [], nextSeq: 5, lowSeq: 1, gap: false, hasMore: false });

  it('waits for a free call slot, then goes before any read', () => {
    const { harness, reads } = busyReads();
    harness.expand('sub-b');
    expect(callsInFlight(harness.state)).toBe(MAX_CONCURRENT_CALLS);
    expect(stop(harness)).toBeUndefined();
    expect(receipt(harness, ID).status).toBe('waiting');
    harness.dispatch({ type: 'eventsRead', tag: reads[0], reply: emptyPage });
    // One slot is free, and sub-b's own read waits for the next.
    expect(harness.needs()).toEqual([expect.objectContaining({ kind: 'write', write: 'stop' })]);
  });

  it('refuses a write that never left when the connection is lost', () => {
    const { harness, reads } = busyReads();
    stop(harness);
    harness.dispatch({ type: 'transportLost' });
    expect(receipt(harness, ID)).toMatchObject({ status: 'refused', reason: 'interrupted' });
    for (const tag of reads) harness.dispatch({ type: 'eventsRead', tag, reply: emptyPage });
    harness.settleTimers();
    expect(writesDue(harness)).toEqual([]);
  });

  it('refuses a write that waits for a snapshot which cannot be read', () => {
    const harness = ready();
    hint(harness, [], EPOCH, { resync: true });
    stop(harness);
    harness.dispatch({ type: 'listed', tag: harness.start('list', {})!, reply: fail(503) });
    expect(receipt(harness, ID)).toMatchObject({ status: 'refused', reason: 'interrupted' });
  });

  it('reads the snapshot once more when another refusal arrives while it is being read', () => {
    const harness = ready();
    const first = stop(harness, 'sub-a', ID);
    const second = stop(harness, 'sub-b', KEY);
    settle(harness, first, ok({ accepted: false, reason: 'ended' }));
    const early = harness.start('list', {})!;
    settle(harness, second, ok({ accepted: false, reason: 'ended' }));
    const result = listOf([row('sub-a', { state: 'done', end: 'completed', seq: 6 }), row('sub-b')]);
    harness.dispatch({ type: 'listed', tag: early, reply: ok(result) });
    expect(harness.needs()).toEqual([expect.objectContaining({ kind: 'list', payload: {} })]);
  });

  it('lets a write wait for a routine snapshot refresh', () => {
    const harness = ready();
    hint(harness, [], EPOCH, { resync: true });
    expect(harness.state.phase).toBe('snapshot');
    expect(stop(harness)).toBeUndefined();
    relist(harness, listOf([row('sub-a'), row('sub-b')]));
    expect(writesDue(harness)).toEqual([expect.objectContaining({ write: 'stop' })]);
  });

  it.each([
    ['its child ended', listOf([row('sub-b', { state: 'done', end: 'completed', seq: 6 })]), 'ended'],
    ['the epoch was replaced', { ...listOf([row('sub-b')]), epoch: NEW_EPOCH }, 'stale'],
    ['the child is gone', listOf([]), 'stale'],
  ])('refuses that waiting write when %s in the meantime', (_name, snapshot, reason) => {
    const harness = ready();
    hint(harness, [], EPOCH, { resync: true });
    stop(harness);
    relist(harness, snapshot);
    expect(receipt(harness, ID)).toMatchObject({ status: 'refused', reason });
    expect(writesDue(harness)).toEqual([]);
  });

  it.each([
    ['another binding', { bindingId: 'b-20' }],
    ['another epoch', { child: { id: 'sub-b', epoch: NEW_EPOCH } }],
  ])('never offers a waiting write of %s, however it got there', (_name, foreign) => {
    const { harness, reads } = busyReads();
    stop(harness);
    harness.dispatch({ type: 'eventsRead', tag: reads[0], reply: emptyPage });
    expect(writesDue(harness)).toHaveLength(1);
    const receipts = harness.state.receipts.map((waiting) => ({ ...waiting, ...foreign }));
    const due = selectChildRecordsNeeds({ ...harness.state, receipts });
    expect(due.filter((need) => need.kind === 'write')).toEqual([]);
  });

  it('settles a late reply of a replaced binding on its own receipt only', () => {
    const harness = ready();
    const tag = stop(harness, 'sub-a');
    harness.dispatch({ type: 'transportLost' });
    harness.replay(trace('new-worker-saved-history'), { from: 6, until: 15 });
    settle(harness, tag, ok({ state: 'stopped' }));
    expect(receipt(harness, ID)).toMatchObject({ status: 'accepted', bindingId: 'b-21' });
    expect(harness.state.children['sub-a']).toMatchObject({ epoch: NEW_EPOCH, state: 'starting' });
    expect(writeBlock(harness.state, { epoch: NEW_EPOCH, childId: 'sub-a' }, 'stop')).toBeNull();
  });

  it('does not doubt the new binding because of a late refusal of the old one', () => {
    const harness = ready();
    const tag = stop(harness, 'sub-a');
    harness.dispatch({ type: 'transportLost' });
    harness.replay(trace('new-worker-saved-history'), { from: 6, until: 15 });
    settle(harness, tag, fail(409, 'EXT_STALE_BINDING'));
    expect(receipt(harness, ID)).toMatchObject({ status: 'refused', reason: 'stale' });
    expect(harness.state).toMatchObject({ phase: 'ready', bindingId: 'b-22' });
  });

  it('forgets a settled receipt when dismissed, but not one on its way', () => {
    const harness = ready();
    const tag = steer(harness);
    harness.dispatch({ type: 'dismissReceipt', requestId: ID });
    expect(receipt(harness, ID).status).toBe('sent');
    settle(harness, tag, ok({ outcome: 'queued' }));
    harness.dispatch({ type: 'dismissReceipt', requestId: ID });
    expect(harness.state.receipts).toEqual([]);
  });
});

describe('S3 parent notice and wake', () => {
  const armed = (extra: Wire = {}): Harness => {
    const harness = ready({ notice: { requestId: KEY }, ...extra });
    harness.dispatch({ type: 'parent', idle: true });
    return harness;
  };
  const wake = (harness: Harness, requestId = KEY): RequestTag | undefined => harness.write(WAKE, { requestId });
  /** The parent runs a turn and finishes it. */
  const turn = (harness: Harness): void => {
    harness.dispatch({ type: 'parent', idle: false });
    harness.dispatch({ type: 'parent', idle: true });
  };
  const notice = (harness: Harness, requestId: string): void => {
    harness.dispatch({
      type: 'relay',
      bytes: 128,
      data: {
        conversationId: CONVERSATION,
        bindingId: 'b-21',
        relaySeq: harness.state.relaySeq + 1,
        method: '_aelix/session/children/notice',
        payload: { event: 'queued', data: {}, requestId },
      },
    });
  };

  it('wakes only an idle parent', () => {
    const harness = ready({ notice: { requestId: KEY } });
    expect(writesDue(harness)).toEqual([]);
    harness.dispatch({ type: 'parent', idle: true });
    expect(harness.needs()).toEqual([
      expect.objectContaining({ kind: 'write', write: 'wake', payload: { requestId: KEY } }),
    ]);
  });

  it('retries a busy key only at the end of the running turn, then follows the new key (busy-then-idle-shared-wake)', () => {
    const source = trace('busy-then-idle-shared-wake');
    const harness = ready({ notice: { requestId: KEY } }, { relaySeq: 6 });
    // This view has not noticed the turn yet, so ACP answers busy.
    harness.dispatch({ type: 'parent', idle: true });
    harness.replay(source, { until: 4 });
    expect(harness.state).toMatchObject({ wake: KEY, heldWake: KEY, receipts: [] });
    expect(harness.needs()).toEqual([]);
    turn(harness);
    harness.replay(source, { from: 6, until: 32 });
    expect(harness.unsolicited).toEqual([]);
    // The second round has its own key; the ordinary prompt in between has already placed its results.
    expect(harness.state).toMatchObject({ wake: NEXT_KEY, usedWakes: [KEY] });
    harness.replay(source, { from: 33 });
    expect(harness.unsolicited).toEqual([]);
    expect(harness.state).toMatchObject({ wake: null, receipts: [], phase: 'ready' });
  });

  it('shares one receipt between two windows with the same key', () => {
    const source = trace('busy-then-idle-shared-wake');
    const other = armed().replay(source, { socket: 'tab-2', from: 9, until: 22 });
    expect(other.exchanges.get('54')).toMatchObject({ kind: 'write', requestId: KEY });
    expect(other.state).toMatchObject({ wake: null, usedWakes: [KEY], receipts: [] });
  });

  it('accepts the parent’s finish frame as the end of the turn', () => {
    const harness = armed();
    settle(harness, wake(harness), ok({ accepted: false, reason: 'busy' }));
    harness.dispatch({ type: 'stream', data: { conversation_id: 'c-18', type: 'finish', turn_id: 'turn-1' } });
    expect(harness.needs()).toEqual([]);
    harness.dispatch({ type: 'stream', data: { conversation_id: CONVERSATION, type: 'finish', turn_id: 'turn-1' } });
    expect(writesDue(harness)).toHaveLength(1);
  });

  it('retries a busy key after a recovery finds the parent idle, and never on a timer', () => {
    const harness = armed();
    settle(harness, wake(harness), ok({ accepted: false, reason: 'busy' }));
    harness.settleTimers();
    expect(harness.needs()).toEqual([]);
    harness.dispatch({ type: 'transportLost' });
    harness.dispatch({ type: 'discovered', tag: harness.start('discover')!, reply: hostReply(discoveryFor()) });
    harness.dispatch({ type: 'subscribeSent', attempt: harness.state.attempt, sent: true });
    harness.dispatch({ type: 'ack', data: { conversationId: CONVERSATION, bindingId: 'b-21', relaySeq: 0 } });
    relist(harness, listOf([], { notice: { requestId: KEY } }));
    expect(writesDue(harness)).toHaveLength(1);
  });

  it('lets the user add the results of a held key now', () => {
    const harness = armed();
    settle(harness, wake(harness), ok({ accepted: false, reason: 'busy' }));
    harness.dispatch({ type: 'wakeNow' });
    expect(writesDue(harness)).toHaveLength(1);
  });

  it.each([
    ['cancel-after-dispatch', 'refused', 'cancelled'],
    ['native-wake-held', 'refused', 'kept'],
    ['native-wake-refused', 'refused', 'kept'],
    ['native-wake-disposed', 'refused', 'kept'],
  ])('%s: retires the key and says what became of the results', (id, status, reason) => {
    const last = trace(id).frames.findLastIndex((frame) => (frame.wire.body as Wire)?.method === LOOKUP);
    const harness = armed().replay(trace(id), last < 0 ? {} : { until: last - 1 });
    expect(harness.unsolicited).toEqual([]);
    expect(harness.state).toMatchObject({ wake: null, usedWakes: [trace(id).expect.retiredWake] });
    expect(receipt(harness, KEY)).toMatchObject({ kind: 'wake', child: null, status, reason });
    turn(harness);
    expect(writesDue(harness)).toEqual([]);
  });

  it.each(['unknown-after-dispatch', 'native-wake-busy', 'native-wake-classic-running'])(
    '%s: an uncertain wake is only looked up',
    (id) => {
      const harness = armed().replay(trace(id));
      expect(harness.unsolicited).toEqual([]);
      expect(receipt(harness, KEY)).toMatchObject({ status: 'unknown', lookup: 'unconfirmed' });
      turn(harness);
      expect(writesDue(harness)).toEqual([]);
    }
  );

  it.each(['arbitrary-wake-key', 'retired-wake-key'])(
    '%s: a stale key is dropped, and the list names the next',
    (id) => {
      const harness = armed().replay(trace(id));
      expect(harness.state).toMatchObject({ wake: null, receipts: [], phase: 'snapshot' });
      relist(harness, listOf([], { notice: { requestId: trace(id).given.currentWake } }));
      expect(harness.needs()).toEqual([
        expect.objectContaining({ payload: { requestId: trace(id).given.currentWake } }),
      ]);
    }
  );

  it('does not reuse a key an older snapshot or notice still names', () => {
    const harness = armed();
    settle(harness, wake(harness), ok({ started: true, placed: 1, reason: null, remaining: 0 }));
    relist(harness, listOf([], { notice: { requestId: KEY } }));
    notice(harness, KEY);
    expect(harness.state.wake).toBeNull();
    notice(harness, NEXT_KEY);
    expect(harness.needs()).toEqual([expect.objectContaining({ payload: { requestId: NEXT_KEY } })]);
  });

  it('opens one notice turn at a time', () => {
    const harness = armed();
    wake(harness);
    notice(harness, NEXT_KEY);
    expect(writesDue(harness)).toEqual([]);
  });

  it('settles a turn that outlived its HTTP reply by lookup (notice-outlives-http)', () => {
    const harness = armed();
    harness.replay(trace('notice-outlives-http'), { until: 3 });
    expect(receipt(harness, KEY).status).toBe('unknown');
    relist(harness, listOf([]));
    harness.replay(trace('notice-outlives-http'), { from: 5 });
    expect(harness.unsolicited).toEqual([]);
    expect(harness.state.receipts).toEqual([]);
  });

  it.each(['requests', 'notifications'])('is not offered when its half in %s is missing', (half) => {
    const discovery = discoveryFor();
    const data = (discovery.body as { data: Record<string, string[]> }).data;
    data[half] = data[half].filter((name) => !/children\/notices?$/.test(name));
    const harness = ready({ notice: { requestId: KEY } }, { discovery });
    harness.dispatch({ type: 'parent', idle: true });
    expect(harness.needs()).toEqual([]);
  });

  it('is not offered without the paired notice (no-job-service)', () => {
    const harness = seedReady({
      discovery: trace('no-job-service').frames[9].wire,
      list: listOf([row('sub-b')], { notice: { requestId: KEY } }),
    });
    harness.dispatch({ type: 'parent', idle: true });
    expect(harness.needs()).toEqual([]);
    expect(block(harness, 'stop')).toBeNull();
  });

  it('forgets the wake of a replaced binding', () => {
    const harness = armed();
    harness.dispatch({ type: 'transportLost' });
    harness.replay(trace('new-worker-saved-history'), { from: 6, until: 7 });
    expect(harness.state).toMatchObject({ bindingId: 'b-22', wake: null });
    harness.replay(trace('new-worker-saved-history'), { from: 8, until: 15 });
    expect(writesDue(harness)).toEqual([]);
  });

  describe('that outlives its HTTP reply', () => {
    /** Output of the notice turn in the trace, or another frame of the parent's stream. */
    const stream = (harness: Harness, change: Wire = {}): void => {
      const output = trace('notice-outlives-http').frames[5].wire.data as Wire;
      harness.dispatch({ type: 'stream', data: { ...output, ...change } });
    };
    /** The wake's reply was lost after 120 s; the turn goes on. */
    const outlived = (): Harness => {
      const harness = armed();
      settle(harness, wake(harness), fail(504, 'EXT_OUTCOME_UNKNOWN'));
      relist(harness, listOf([]));
      return harness;
    };

    it('is known by its output and proven by its end', () => {
      const harness = outlived();
      stream(harness, { turn_id: '' });
      expect(harness.state.noticeTurn).toBeNull();
      stream(harness);
      expect(harness.state.noticeTurn).toBe('turn-notice-139');
      expect(noticeRunning(harness.state)).toBe(true);
      stream(harness, { type: 'finish' });
      expect(noticeRunning(harness.state)).toBe(false);
      expect(harness.state.receipts).toEqual([]);
      stream(harness);
      expect(harness.state.noticeTurn).toBeNull();
    });

    it('is not mistaken for another turn', () => {
      const unasked = armed();
      unasked.dispatch({ type: 'parent', idle: true });
      stream(unasked);
      expect(unasked.state.noticeTurn).toBeNull();
      const named = outlived();
      stream(named);
      stream(named, { turn_id: 'turn-user-140' });
      expect(named.state.noticeTurn).toBe('turn-notice-139');
      const foreign = outlived();
      stream(foreign, { bindingId: 'b-20' });
      expect(foreign.state.noticeTurn).toBeNull();
      const harness = outlived();
      stream(harness, { type: 'start', turn_id: 'turn-user-140' });
      stream(harness, { turn_id: 'turn-user-140' });
      expect(harness.state.noticeTurn).toBeNull();
      stream(harness, { type: 'finish', turn_id: 'turn-user-140' });
      stream(harness, { type: 'acp_tool_call', turn_id: 'turn-user-140' });
      expect(harness.state.noticeTurn).toBeNull();
      // Another turn's end says nothing about the wake itself.
      expect(receipt(harness, KEY).status).toBe('unknown');
      harness.dispatch({ type: 'parent', idle: false });
      stream(harness);
      expect(harness.state.noticeTurn).toBeNull();
    });

    it('is over once a later turn has ended or this view may have missed its end', () => {
      const ended = outlived();
      stream(ended);
      stream(ended, { type: 'finish', turn_id: 'turn-user-140' });
      expect(noticeRunning(ended.state)).toBe(false);
      const missed = outlived();
      stream(missed);
      missed.dispatch({ type: 'transportLost' });
      missed.dispatch({ type: 'discovered', tag: missed.start('discover')!, reply: hostReply(discoveryFor()) });
      missed.dispatch({ type: 'subscribeSent', attempt: missed.state.attempt, sent: true });
      missed.dispatch({ type: 'ack', data: { conversationId: CONVERSATION, bindingId: 'b-21', relaySeq: 0 } });
      expect(noticeRunning(missed.state)).toBe(false);
    });

    it('lets the next key wait for its end', () => {
      const known = outlived();
      stream(known);
      notice(known, NEXT_KEY);
      expect(writesDue(known)).toEqual([]);
      stream(known, { type: 'finish' });
      expect(writesDue(known)).toHaveLength(1);
      // Before any output, only ACP can say that the turn still runs.
      const silent = outlived();
      notice(silent, NEXT_KEY);
      settle(silent, wake(silent, NEXT_KEY), ok({ accepted: false, reason: 'busy' }));
      stream(silent);
      expect(writesDue(silent)).toEqual([]);
      stream(silent, { type: 'finish' });
      expect(writesDue(silent)).toHaveLength(1);
    });
  });
});

describe('S3 discovery of a runtime that comes up late', () => {
  const dormant = (): Harness => {
    const harness = new Harness(CONVERSATION);
    harness.dispatch({ type: 'discovered', tag: harness.start('discover')!, reply: fail(409, 'EXT_NO_LIVE_TASK') });
    return harness;
  };
  const start = { conversation_id: CONVERSATION, bindingId: 'b-21', msg_id: 'm-1', turn_id: 'turn-1', type: 'start' };

  it('asks again once the chat’s runtime is up', () => {
    const harness = dormant();
    expect(harness.needs()).toEqual([]);
    harness.dispatch({ type: 'runtimeReady' });
    expect(harness.needs()).toEqual([expect.objectContaining({ kind: 'discover' })]);
  });

  it('asks again when the runtime came up while the discovery was out', () => {
    const harness = new Harness(CONVERSATION);
    const tag = harness.start('discover')!;
    harness.dispatch({ type: 'runtimeReady' });
    harness.dispatch({ type: 'discovered', tag, reply: fail(409, 'EXT_NO_LIVE_TASK') });
    expect(harness.needs()).toEqual([expect.objectContaining({ kind: 'discover' })]);
  });

  it('asks again on any frame of a binding it does not know', () => {
    const harness = dormant();
    harness.dispatch({ type: 'stream', data: { ...start, bindingId: undefined } });
    expect(harness.needs()).toEqual([]);
    harness.dispatch({ type: 'stream', data: start });
    expect(harness.needs()).toEqual([expect.objectContaining({ kind: 'discover' })]);
  });

  it('keeps asking with backoff while a live frame contradicts "no live task", then stops', () => {
    const harness = dormant();
    harness.dispatch({ type: 'stream', data: start });
    let asked = 0;
    while (asked < 20 && harness.state.phase !== 'unsupported') {
      harness.dispatch({ type: 'discovered', tag: harness.start('discover')!, reply: fail(409, 'EXT_NO_LIVE_TASK') });
      asked += 1;
      if (harness.state.phase === 'backoff') harness.settleTimers();
    }
    expect(asked).toBe(6);
    harness.dispatch({ type: 'stream', data: start });
    expect(harness.needs()).toEqual([]);
  });
});

describe('S3 check of a binding that a restart may have replaced', () => {
  /** The runtime is up, which makes the model ask for the live binding. */
  const check = (harness: Harness): RequestTag => {
    harness.dispatch({ type: 'runtimeReady' });
    const tag = harness.start('discover');
    if (!tag) throw new Error('no check due');
    return tag;
  };
  const answer = (harness: Harness, tag: RequestTag, reply: HostReply): void => {
    harness.dispatch({ type: 'discovered', tag, reply });
  };

  it('changes nothing while the same binding is live', () => {
    const harness = ready();
    const before = harness.state;
    const tag = check(harness);
    expect([block(harness, 'stop'), harness.needs()]).toEqual([null, []]);
    answer(harness, tag, hostReply(discoveryFor()));
    expect(harness.state).toEqual({ ...before, nextRequestId: tag.id + 1 });
  });

  it('leaves the children of the old worker behind when another binding is live', () => {
    const harness = ready();
    answer(harness, check(harness), hostReply(discoveryFor('b-22')));
    expect(harness.state).toMatchObject({ phase: 'subscribing', bindingId: 'b-22', children: {} });
    expect(harness.state.retired.map(({ id, live }) => [id, live])).toEqual([
      ['sub-a', false],
      ['sub-b', false],
    ]);
  });

  it.each([
    ['names the old binding', hostReply(discoveryFor())],
    ['finds no task', fail(409, 'EXT_NO_LIVE_TASK')],
  ])('asks again when an answer from before the runtime came up %s', (_name, reply) => {
    const harness = ready();
    const early = check(harness);
    harness.dispatch({ type: 'runtimeReady' });
    answer(harness, early, reply);
    expect(harness.needs()).toEqual([expect.objectContaining({ kind: 'discover' })]);
  });

  it('asks again when a new list of the old worker discards the answer', () => {
    const harness = ready();
    const tag = check(harness);
    hint(harness, [], EPOCH, { resync: true });
    answer(harness, tag, hostReply(discoveryFor('b-22')));
    expect(harness.state.bindingId).toBe('b-21');
    expect(harness.needs()).toContainEqual(expect.objectContaining({ kind: 'discover' }));
  });

  it('takes no write while it cannot tell which binding is live', () => {
    const harness = ready();
    answer(harness, check(harness), fail(503));
    expect(harness.state).toMatchObject({ phase: 'backoff', backoffNext: 'discover', bindingId: 'b-21' });
    expect(block(harness, 'stop')).toBe('reconnecting');
  });

  it('shows no child as running once no runtime is left', () => {
    const harness = ready();
    answer(harness, check(harness), fail(409, 'EXT_NO_LIVE_TASK'));
    expect(harness.state).toMatchObject({ phase: 'unsupported', bindingId: null, children: {} });
  });
});
