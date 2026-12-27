import { describe, expect, it } from 'vitest';
import {
  callsInFlight,
  childCardId,
  createChildRecordsState,
  MAX_BUFFER_BYTES,
  MAX_BUFFER_FRAMES,
  MAX_CONCURRENT_CALLS,
  MAX_READ_RETRIES,
  selectChildRecordsNeeds,
  type ChildRecordsState,
  type HostReply,
} from '@/renderer/services/runtime/ChildRecords';
import { applyPage } from '@/renderer/services/runtime/ChildRecords/records';
import { parseEventsPage } from '@/renderer/services/runtime/ChildRecords/wire';
import {
  FIXTURE_SOURCE,
  Harness,
  discoveryFor,
  fixtureSha256,
  hostReply,
  seedReady,
  studioFrames,
  trace,
  type Wire,
} from '../../../fixtures/studio-93-s3';

const EPOCH = 'bb91de8c2a574845aefc7348cd6cf1ea';
const NEW_EPOCH = '21b911dd903b4a0581ac4abe714ecb2f';
const WAKE = '019aa111-0000-7000-8000-000000000040';

const wire = (id: string, index: number): Wire => trace(id).frames[index].wire;
const resultOf = (frame: Wire): Record<string, unknown> =>
  (frame.body as { data: { result: Record<string, unknown> } }).data.result;
const eventsOf = (id: string, index: number): Wire[] => resultOf(wire(id, index)).events as Wire[];
const seqs = (state: ChildRecordsState, id: string): number[] => state.children[id].events.map((event) => event.seq);

/** Discovery, subscription and the two `immutable-list-pages` pages: sub-a (call-1) and sub-b (no parent call). */
function listedTwoChildren(): Harness {
  const harness = new Harness('c-17');
  const discover = harness.start('discover')!;
  harness.dispatch({ type: 'discovered', tag: discover, reply: hostReply(discoveryFor()) });
  harness.dispatch({ type: 'subscribeSent', attempt: harness.state.attempt, sent: true });
  harness.dispatch({ type: 'ack', data: { conversationId: 'c-17', bindingId: 'b-21', relaySeq: 0 } });
  return harness.replay(trace('immutable-list-pages'));
}

/** `listedTwoChildren` plus every page of `events-two-children` (cursors sub-a 4, sub-b 6). */
const recordedTwoChildren = (): Harness => listedTwoChildren().replay(trace('events-two-children'));

let relaySeq = 0;
/** A synthetic activity hint on binding b-21, continuing the relay counter of `harness`. */
function hint(harness: Harness, children: Wire[], epoch = EPOCH): void {
  relaySeq = harness.state.relaySeq + 1;
  harness.dispatch({
    type: 'relay',
    bytes: 128,
    data: {
      conversationId: 'c-17',
      bindingId: 'b-21',
      relaySeq,
      method: '_aelix/session/children/activity',
      payload: { epoch, children },
    },
  });
}

describe('pinned S3 examples', () => {
  it('are the byte-exact copy of ACP 2fca8d21', () => {
    expect(FIXTURE_SOURCE.acpCommit.startsWith('2fca8d21')).toBe(true);
    expect(fixtureSha256()).toBe(FIXTURE_SOURCE.sha256);
  });
});

describe('S3 discovery', () => {
  it.each(['h2-full', 'no-job-service', 'write-fence-unproven', 'write-fence-stop-only', 'h2-with-image-grants'])(
    '%s advertises child reads, so the model subscribes',
    (id) => {
      const harness = new Harness('c-17').replay(trace(id), { until: 9 });
      expect(harness.state.phase).toBe('subscribing');
      expect(harness.needs()).toEqual([{ kind: 'subscribe', bindingId: 'b-21', attempt: harness.state.attempt }]);
    }
  );

  it.each([
    'relay-absent',
    'h1-request-only',
    'h2-legacy-acp',
    'missing-effective-echo',
    'delegation-off-jobs-only',
    'old-native-no-children',
    'mismatched-open-nonce',
  ])('%s keeps the ordinary parent card without requests', (id) => {
    const harness = new Harness('c-17').replay(trace(id));
    expect(harness.state.phase).toBe('unsupported');
    expect(harness.needs()).toEqual([]);
  });

  it('ignores projections without a binding while unsupported, and probes a new binding once', () => {
    const harness = new Harness('c-17').replay(trace('h1-request-only'));
    const card = structuredClone(wire('late-original-parent', 2).data) as Record<string, unknown>;
    harness.dispatch({ type: 'stream', data: { ...card, bindingId: undefined } });
    expect(harness.state.phase).toBe('unsupported');
    harness.dispatch({ type: 'stream', data: { ...card, bindingId: 'b-30' } });
    expect(harness.state.phase).toBe('discovering');
    const discover = harness.start('discover')!;
    harness.dispatch({ type: 'discovered', tag: discover, reply: hostReply(wire('h1-request-only', 7)) });
    harness.dispatch({ type: 'stream', data: { ...card, bindingId: 'b-30' } });
    expect(harness.state.phase).toBe('unsupported');
  });
});

describe('S3 child records', () => {
  it('binds each child to its launching card or to ACP aelix-child card (register-two-children)', () => {
    const { state } = listedTwoChildren();
    const expected = trace('register-two-children').expect.parentCards as Record<string, string>;
    expect(Object.fromEntries(Object.values(state.children).map((child) => [child.id, child.cardId]))).toEqual(
      expected
    );
  });

  it('projects the same cards from the live parent frames', () => {
    const harness = listedTwoChildren();
    harness.replay(trace('register-two-children'));
    expect(harness.state.conflicts).toBe(0);
    expect(childCardId('sub-b', null)).toBe('aelix-child:sub-b');
    expect(harness.state.children['sub-b'].cardId).toBe('aelix-child:sub-b');
  });

  it('pages both children and requests exactly the fixture cursors (events-two-children)', () => {
    const harness = recordedTwoChildren();
    expect(harness.unsolicited).toEqual([]);
    const cursors = Object.fromEntries(Object.values(harness.state.children).map((child) => [child.id, child.cursor]));
    expect(cursors).toEqual(trace('events-two-children').expect.cursors);
  });

  it('keeps every record once, in seq order, for each child', () => {
    const { state } = recordedTwoChildren();
    expect(seqs(state, 'sub-a')).toEqual([1, 2, 3, 4]);
    expect(seqs(state, 'sub-b')).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('records the nested tool call under its child (sub-b:t9)', () => {
    const { state } = recordedTwoChildren();
    const tools = state.children['sub-b'].events.filter(
      (event) => event.kind === 'toolStart' || event.kind === 'toolEnd'
    );
    expect(tools.map((event) => ('callId' in event ? 'sub-b:' + event.callId : ''))).toEqual(['sub-b:t9', 'sub-b:t9']);
    expect(trace('events-two-children').expect.toolCallId).toBe('sub-b:t9');
  });

  it('asks for the list continuation with the snapshot epoch and token (immutable-list-pages)', () => {
    const harness = listedTwoChildren();
    expect(harness.unsolicited).toEqual([]);
    expect(Object.keys(harness.state.children)).toEqual(trace('immutable-list-pages').expect.ids);
  });

  it('restarts at the first page when a continuation changes the snapshot side fields', () => {
    const harness = new Harness('c-17');
    const discover = harness.start('discover')!;
    harness.dispatch({ type: 'discovered', tag: discover, reply: hostReply(discoveryFor()) });
    harness.dispatch({ type: 'subscribeSent', attempt: harness.state.attempt, sent: true });
    harness.dispatch({ type: 'ack', data: { conversationId: 'c-17', bindingId: 'b-21', relaySeq: 0 } });
    const pages = trace('immutable-list-pages');
    harness.replay(pages, { until: 5 });
    const continuation = harness.start('list', { epoch: EPOCH, page: 'page-a1' })!;
    const changed = structuredClone(wire('immutable-list-pages', 9));
    resultOf(changed).childApprovals = false;
    harness.dispatch({ type: 'listed', tag: continuation, reply: hostReply(changed) });
    expect(harness.state.phase).toBe('snapshot');
    expect(selectChildRecordsNeeds(harness.state)).toContainEqual(
      expect.objectContaining({ kind: 'list', payload: {} })
    );
  });

  it.each(['expired-page', 'foreign-snapshot-token'])('%s: a stale-page refusal restarts at the first page', (id) => {
    const harness = new Harness('c-17');
    const discover = harness.start('discover')!;
    harness.dispatch({ type: 'discovered', tag: discover, reply: hostReply(discoveryFor()) });
    harness.dispatch({ type: 'subscribeSent', attempt: harness.state.attempt, sent: true });
    harness.dispatch({ type: 'ack', data: { conversationId: 'c-17', bindingId: 'b-21', relaySeq: 0 } });
    harness.replay(trace('immutable-list-pages'), { until: 5 });
    harness.replay(trace(id));
    expect(harness.unsolicited).toEqual([]);
    expect(harness.state.children).toEqual({});
    expect(harness.needs()).toEqual([expect.objectContaining({ kind: 'list', payload: {} })]);
  });

  it('reads the additional event kinds and advances to the last actual event (additional-event-kinds)', () => {
    const harness = recordedTwoChildren();
    hint(harness, [{ id: 'sub-b', state: 'running', end: null, seq: 10 }]);
    harness.replay(trace('additional-event-kinds'));
    const child = harness.state.children['sub-b'];
    expect(harness.unsolicited).toEqual([]);
    expect(child.cursor).toBe(trace('additional-event-kinds').expect.currentCursor);
    expect(child.events.slice(-4).map((event) => event.kind)).toEqual(['stuck', 'wrapUp', 'wrapUp', 'approval']);
  });

  it('reads on past the record that clears a stuck mark', () => {
    const harness = recordedTwoChildren();
    hint(harness, [{ id: 'sub-b', state: 'running', end: null, seq: 9 }]);
    const marked = (seq: number, stuck: string | null): Wire => ({
      event: 'stuck',
      data: { id: 'sub-b', seq, epoch: EPOCH, stuck },
    });
    const later = { event: 'text', data: { id: 'sub-b', seq: 9, epoch: EPOCH, text: 'moved on' } };
    const events = [marked(7, 'repeat'), marked(8, null), later];
    const tag = harness.start('events', { epoch: EPOCH, childId: 'sub-b', afterSeq: 6 })!;
    const result = { epoch: EPOCH, events, nextSeq: 10, lowSeq: 1, gap: false, hasMore: false };
    harness.dispatch({ type: 'eventsRead', tag, reply: { kind: 'success', data: { result } } });
    expect(harness.state.children['sub-b']).toMatchObject({ cursor: 9, read: 'open' });
    expect(harness.state.children['sub-b'].events.slice(-3)).toEqual([
      { kind: 'stuck', seq: 7, stuck: 'repeat' },
      { kind: 'stuck', seq: 8, stuck: null },
      { kind: 'text', seq: 9, text: 'moved on' },
    ]);
  });

  it('bounds record text by code point without splitting a surrogate pair', () => {
    const text = 'a' + '🙂'.repeat(600);
    const event = { event: 'text', data: { id: 'sub-b', seq: 1, epoch: EPOCH, text } };
    const result = { epoch: EPOCH, events: [event], nextSeq: 2, lowSeq: 1, gap: false, hasMore: false };
    const [record] = parseEventsPage({ result }, 'sub-b')!.events;
    expect(record).toEqual({ kind: 'text', seq: 1, text: 'a' + '🙂'.repeat(511) });
  });

  it('follows the latest wrap-up mark without a state frame', () => {
    const harness = recordedTwoChildren();
    hint(harness, [{ id: 'sub-b', state: 'running', end: null, seq: 10 }]);
    harness.replay(trace('additional-event-kinds'), { until: 5 });
    const page = structuredClone(wire('additional-event-kinds', 5));
    (resultOf(page).events as Wire[]).splice(2, 2);
    const fresh = recordedTwoChildren();
    hint(fresh, [{ id: 'sub-b', state: 'running', end: null, seq: 8 }]);
    const tag = fresh.start('events', { epoch: EPOCH, childId: 'sub-b', afterSeq: 6 })!;
    fresh.dispatch({ type: 'eventsRead', tag, reply: hostReply(page) });
    expect(fresh.state.children['sub-b'].wrappingUp).toBe(true);
    expect(harness.state.children['sub-b'].wrappingUp).toBe(false);
  });
});

describe('S3 relay sequence and ACK', () => {
  it('buffers frames after the ACK and folds them over the first complete snapshot (ack-coalesce-single-delivery)', () => {
    const harness = new Harness('c-17');
    const discover = harness.start('discover')!;
    harness.dispatch({ type: 'discovered', tag: discover, reply: hostReply(discoveryFor()) });
    harness.replay(trace('ack-coalesce-single-delivery'));
    expect(harness.unsolicited).toEqual(['conversation.subscribeAcpExtensions']);
    expect(harness.state.buffer.map((frame) => frame.relaySeq)).toEqual([1, 2]);
    harness.replay(trace('immutable-list-pages'));
    expect(harness.state.children['sub-a']).toMatchObject({ state: 'done', end: 'completed', knownSeq: 5 });
  });

  it('does not let an older hint regress a newer row', () => {
    const harness = new Harness('c-17');
    const discover = harness.start('discover')!;
    harness.dispatch({ type: 'discovered', tag: discover, reply: hostReply(discoveryFor()) });
    harness.replay(trace('ack-coalesce-single-delivery')).replay(trace('immutable-list-pages'));
    expect(harness.state.children['sub-b']).toMatchObject({ state: 'running', identitySeq: 6, knownSeq: 6 });
  });

  it('takes the wake key from the queued notice folded after the snapshot', () => {
    const harness = new Harness('c-17');
    const discover = harness.start('discover')!;
    harness.dispatch({ type: 'discovered', tag: discover, reply: hostReply(discoveryFor()) });
    harness.replay(trace('ack-coalesce-single-delivery')).replay(trace('immutable-list-pages'));
    expect(harness.state.wake).toBe(WAKE);
  });

  it('discards a frame after a missing relaySeq and resyncs once (relay-sequence-gap)', () => {
    const rows = [
      { id: 'sub-b', parentToolCallId: 'call-1', profile: 'worker', state: 'running', end: null, seq: 1, lowSeq: 1 },
    ];
    const harness = seedReady({
      relaySeq: 7,
      list: { epoch: EPOCH, children: rows, nextPage: null, childApprovals: true, notice: null },
    });
    harness.replay(trace('relay-sequence-gap'));
    expect(harness.unsolicited).toEqual([]);
    expect(harness.state.children['sub-b'].knownSeq).toBe(2);
    expect(harness.actions.filter((action) => action.type === 'discovered')).toHaveLength(2);
  });

  it('releases the gapped subscription before subscribing again', () => {
    const rows = [
      { id: 'sub-b', parentToolCallId: 'call-1', profile: 'worker', state: 'running', end: null, seq: 1, lowSeq: 1 },
    ];
    const harness = seedReady({
      relaySeq: 7,
      list: { epoch: EPOCH, children: rows, nextPage: null, childApprovals: true, notice: null },
    });
    harness.replay(trace('relay-sequence-gap'), { until: 0 });
    expect(harness.needs()[0]).toEqual({ kind: 'release', bindingId: 'b-21' });
  });

  it('resubscribes only the invalidated socket after EXT_RESYNC_REQUIRED (overload-slow-socket)', () => {
    const empty = { epoch: EPOCH, children: [], nextPage: null, childApprovals: true, notice: null };
    const slow = seedReady({ relaySeq: 3, list: empty }).replay(trace('overload-slow-socket'), { socket: 'tab-1' });
    const healthy = seedReady({ relaySeq: 3, list: empty }).replay(trace('overload-slow-socket'), { socket: 'tab-2' });
    expect([slow.state.failures, healthy.state.failures]).toEqual([1, 0]);
    expect([slow.state.relaySeq, healthy.state.relaySeq]).toEqual([5, 5]);
  });

  it('discards the attempt before admitting a 33rd buffered frame (post-ack-buffer-full)', () => {
    const harness = new Harness('c-17');
    const discover = harness.start('discover')!;
    harness.dispatch({ type: 'discovered', tag: discover, reply: hostReply(discoveryFor()) });
    harness.dispatch({ type: 'subscribeSent', attempt: harness.state.attempt, sent: true });
    harness.dispatch({ type: 'ack', data: { conversationId: 'c-17', bindingId: 'b-21', relaySeq: 0 } });
    const staleList = harness.start('list', {})!;
    const overflow = wire('post-ack-buffer-full', 1).data as Record<string, unknown>;
    for (let seq = 1; seq <= MAX_BUFFER_FRAMES; seq += 1) {
      harness.dispatch({ type: 'relay', data: { ...overflow, relaySeq: seq }, bytes: 256 });
    }
    expect(harness.state.buffer).toHaveLength(32);
    harness.replay(trace('post-ack-buffer-full'));
    harness.dispatch({ type: 'listed', tag: staleList, reply: hostReply(wire('immutable-list-pages', 5)) });
    expect(harness.unsolicited).toEqual([]);
    expect(harness.state).toMatchObject({ phase: 'ready', relaySeq: 33, buffer: [] });
    expect(Object.keys(harness.state.children)).toEqual(['sub-b']);
  });

  it('discards the attempt before buffered frames pass 512 KiB, even under 32 frames', () => {
    const harness = new Harness('c-17');
    const discover = harness.start('discover')!;
    harness.dispatch({ type: 'discovered', tag: discover, reply: hostReply(discoveryFor()) });
    harness.dispatch({ type: 'subscribeSent', attempt: harness.state.attempt, sent: true });
    harness.dispatch({ type: 'ack', data: { conversationId: 'c-17', bindingId: 'b-21', relaySeq: 0 } });
    harness.start('list', {});
    const frame = wire('post-ack-buffer-full', 1).data as Record<string, unknown>;
    const half = MAX_BUFFER_BYTES / 2;
    harness.dispatch({ type: 'relay', data: { ...frame, relaySeq: 1 }, bytes: half });
    harness.dispatch({ type: 'relay', data: { ...frame, relaySeq: 2 }, bytes: half });
    expect(harness.state).toMatchObject({ phase: 'snapshot', bufferBytes: MAX_BUFFER_BYTES });
    harness.dispatch({ type: 'relay', data: { ...frame, relaySeq: 3 }, bytes: 1 });
    expect(harness.state).toMatchObject({ phase: 'backoff', release: 'b-21', buffer: [], bufferBytes: 0 });
  });

  it('refreshes the snapshot on a compact resync without resubscribing (terminal-batch-overflow)', () => {
    const rows = [
      { id: 'sub-a', parentToolCallId: 'call-1', profile: 'worker', state: 'running', end: null, seq: 3, lowSeq: 1 },
    ];
    const harness = seedReady({
      relaySeq: 3,
      list: { epoch: EPOCH, children: rows, nextPage: null, childApprovals: true, notice: null },
    });
    const before = harness.actions.length;
    harness.replay(trace('terminal-batch-overflow'));
    const later = harness.actions.slice(before);
    expect(later.filter((action) => action.type === 'subscribeSent')).toHaveLength(0);
    expect(later.filter((action) => action.type === 'listed')).toHaveLength(1);
    expect(harness.state.children['sub-a']).toMatchObject({ state: 'done', end: 'completed' });
  });

  it('advances the relay counter for an advertised notification it does not read (opaque-advertised-notification)', () => {
    const empty = { epoch: EPOCH, children: [], nextPage: null, childApprovals: true, notice: null };
    const harness = seedReady({ list: empty });
    harness.receive(trace('opaque-advertised-notification').frames[3]);
    expect(harness.state).toMatchObject({ relaySeq: 1, phase: 'ready', failures: 0 });
  });

  it('does not replay a notice another socket received while released (release-and-resubscribe)', () => {
    const harness = new Harness('c-17').replay(trace('release-and-resubscribe'));
    expect(harness.state.wake).toBe(trace('release-and-resubscribe').expect.currentWake);
    expect(harness.actions.filter((action) => action.type === 'relay')).toHaveLength(0);
  });

  it('treats an ACK above the applied counter as missed frames', () => {
    const empty = { epoch: EPOCH, children: [], nextPage: null, childApprovals: true, notice: null };
    const harness = seedReady({ relaySeq: 2, list: empty });
    harness.dispatch({ type: 'ack', data: { conversationId: 'c-17', bindingId: 'b-21', relaySeq: 2 } });
    expect(harness.state.phase).toBe('ready');
    harness.dispatch({ type: 'ack', data: { conversationId: 'c-17', bindingId: 'b-21', relaySeq: 4 } });
    expect(harness.state.phase).toBe('backoff');
  });
});

describe('S3 reconnect and replay', () => {
  /** sub-b with records 1-4 shown and cursor 4, as `same-epoch-replay` assumes. */
  function shownThroughFour(): Harness {
    const events = [...eventsOf('events-two-children', 17), eventsOf('events-two-children', 23)[0]];
    const rows = [
      { id: 'sub-b', parentToolCallId: null, profile: 'worker', state: 'running', end: null, seq: 4, lowSeq: 1 },
    ];
    const harness = seedReady({
      relaySeq: 11,
      list: { epoch: EPOCH, children: rows, nextPage: null, childApprovals: true, notice: null },
      events: { 'sub-b': events },
    });
    harness.dispatch({ type: 'transportLost' });
    return harness;
  }

  it('starts from the saved cursor of the rendered records', () => {
    const harness = shownThroughFour();
    const rendered = trace('same-epoch-replay').given.renderedKeys as [string, string, number][];
    expect(seqs(harness.state, 'sub-b')).toEqual(rendered.map(([, , seq]) => seq));
  });

  /**
   * `same-epoch-replay` with the reply to read 94 lost on the way to Studio: exchange 95
   * is the same read again (same `afterSeq`), issued after the read backoff.
   */
  function retriedAfterLostReply(): Harness {
    const source = trace('same-epoch-replay');
    const harness = shownThroughFour().replay(source, { until: 12 });
    harness.answer('94', { kind: 'failure', status: 0 });
    expect(harness.state.children['sub-b']).toMatchObject({ read: 'retrying', cursor: 4 });
    return harness.replay(source, { from: 18 });
  }

  it('appends only the missing records after a same-epoch reconnect (same-epoch-replay)', () => {
    const harness = retriedAfterLostReply();
    const appended = (trace('same-epoch-replay').expect.appendKeys as [string, string, number][]).map(
      ([, , seq]) => seq
    );
    expect(seqs(harness.state, 'sub-b')).toEqual([1, 2, 3, 4, ...appended]);
    expect(harness.state.children['sub-b'].cursor).toBe(trace('same-epoch-replay').expect.currentCursor);
  });

  it('sends exchange 95 itself: the same read after a lost reply (same-epoch-replay)', () => {
    const harness = retriedAfterLostReply();
    expect(harness.unsolicited).toEqual([]);
    expect(harness.exchanges.get('95')).toMatchObject({ childId: 'sub-b', afterSeq: 4 });
    const ends = harness.state.children['sub-b'].events.filter((event) => event.kind === 'toolEnd');
    expect(ends).toHaveLength(trace('same-epoch-replay').expect.renderedToolEnds as number);
    expect(harness.state.children['sub-b']).toMatchObject({ read: 'open', readFailures: 0 });
  });

  it('drops a late reply of the lost read once its retry owns the read', () => {
    const source = trace('same-epoch-replay');
    const harness = shownThroughFour().replay(source, { until: 12 });
    harness.answer('94', { kind: 'failure', status: 0 });
    harness.replay(source, { from: 18, until: 18 });
    const before = harness.state;
    harness.receive(source.frames[17]);
    expect(harness.state).toBe(before);
    harness.replay(source, { from: 19 });
    expect(seqs(harness.state, 'sub-b')).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(harness.state.conflicts).toBe(0);
  });

  it('keeps the first frame when a duplicate seq carries other content', () => {
    const late = structuredClone(trace('same-epoch-replay').frames[17].wire);
    ((resultOf(late).events as Wire[])[1].data as Record<string, unknown>).status = 'error';
    const child = retriedAfterLostReply().state.children['sub-b'];
    const reply = hostReply(late);
    const page = parseEventsPage(reply.kind === 'success' ? reply.data : undefined, 'sub-b')!;
    const applied = applyPage(child, page, 4);
    expect(applied.conflicts).toBe(1);
    expect(applied.child.events.find((event) => event.kind === 'toolEnd')).toMatchObject({ seq: 6, status: 'ok' });
  });

  it('folds the hint buffered before the list reply after the snapshot', () => {
    const harness = shownThroughFour().replay(trace('same-epoch-replay'), { until: 9 });
    expect(harness.state.children['sub-b'].knownSeq).toBe(6);
    expect(harness.state.relaySeq).toBe(13);
  });

  /** sub-b delivered through seq 1, with seq 259 announced: `ring-gap`'s starting point. */
  function deliveredThroughOne(): Harness {
    const first = {
      event: 'state',
      data: {
        id: 'sub-b',
        seq: 1,
        epoch: EPOCH,
        state: 'starting',
        profile: 'worker',
        sessionId: null,
        jobId: null,
        parentToolCallId: 'call-1',
        background: false,
        wrappingUp: false,
      },
    };
    const rows = [
      { id: 'sub-b', parentToolCallId: 'call-1', profile: 'worker', state: 'starting', end: null, seq: 1, lowSeq: 1 },
    ];
    const harness = seedReady({
      list: { epoch: EPOCH, children: rows, nextPage: null, childApprovals: true, notice: null },
      events: { 'sub-b': [first] },
    });
    hint(harness, [{ id: 'sub-b', state: 'running', end: null, seq: 259 }]);
    return harness;
  }

  it('discards a gap page, refreshes the list and reads from lowSeq-1 (ring-gap)', () => {
    const harness = deliveredThroughOne().replay(trace('ring-gap'));
    expect(harness.unsolicited).toEqual([]);
    const expected = trace('ring-gap').expect;
    expect(harness.state.children['sub-b'].gaps).toEqual([
      { from: expected.missingFrom, through: expected.missingThrough },
    ]);
  });

  it('commits one missing marker and the delivered cursor together (ring-gap)', () => {
    const harness = deliveredThroughOne().replay(trace('ring-gap'));
    const child = harness.state.children['sub-b'];
    const [low, high] = trace('ring-gap').expect.displayedSuffix as [number, number];
    expect(child.cursor).toBe(trace('ring-gap').expect.nextAfterSeq);
    expect(child.events.map((event) => event.seq).filter((seq) => seq >= low)).toHaveLength(high - low + 1);
  });

  it('shows nothing from the provisional gap page', () => {
    const harness = deliveredThroughOne().replay(trace('ring-gap'), { until: 5 });
    expect(seqs(harness.state, 'sub-b')).toEqual([1]);
    expect(harness.needs()).toEqual([expect.objectContaining({ kind: 'list', payload: {} })]);
  });

  it('replaces the staged interval and retries after backoff when retention moves again', () => {
    const harness = deliveredThroughOne().replay(trace('ring-gap'), { until: 5 });
    harness.replay(trace('retention-moves-during-recovery'));
    const child = harness.state.children['sub-b'];
    expect(harness.unsolicited).toEqual([]);
    expect([child.cursor, child.gaps.length]).toEqual([
      trace('retention-moves-during-recovery').expect.deliveredCursor,
      0,
    ]);
    expect(harness.state).toMatchObject({ phase: 'backoff', backoffNext: 'snapshot' });
  });

  it.each(['typed-refusal-during-recovery', 'no-progress-page'])(
    '%s ends the attempt with the last confirmed records and no immediate retry',
    (id) => {
      const harness = recordedTwoChildren();
      hint(harness, [{ id: 'sub-b', state: 'running', end: null, seq: 10 }]);
      harness.replay(trace(id));
      expect(harness.state.children['sub-b']).toMatchObject({ cursor: 6, read: 'ended', live: true });
      expect(harness.needs().filter((need) => need.kind === 'events')).toEqual([]);
    }
  );

  it('reopens an ended read when a newer seq is announced', () => {
    const harness = recordedTwoChildren();
    hint(harness, [{ id: 'sub-b', state: 'running', end: null, seq: 10 }]);
    harness.replay(trace('typed-refusal-during-recovery'));
    hint(harness, [{ id: 'sub-b', state: 'running', end: null, seq: 11 }]);
    expect(harness.needs()).toContainEqual(
      expect.objectContaining({ kind: 'events', payload: { epoch: EPOCH, childId: 'sub-b', afterSeq: 6 } })
    );
  });

  /** b-21 with sub-b delivered through 5 and the seq-6 read in flight, then the worker is replaced. */
  function replacedWorker(): Harness {
    const harness = listedTwoChildren().replay(trace('events-two-children'), { until: 23 });
    harness.replay(trace('new-worker-saved-history'), { until: 0 });
    harness.dispatch({ type: 'transportLost' });
    return harness.replay(trace('new-worker-saved-history'), { from: 1 });
  }

  it('binds the new epoch child and discards the old binding state (new-worker-saved-history)', () => {
    const { state } = replacedWorker();
    const [epoch, id] = trace('new-worker-saved-history').expect.currentChild as [string, string];
    expect(state).toMatchObject({ bindingId: 'b-22', epoch, wake: null });
    expect(Object.values(state.children).map((child) => [child.epoch, child.id, child.cardId])).toEqual([
      [epoch, id, 'call-1'],
    ]);
  });

  it('keeps the old records as last confirmed and never applies the delayed old page', () => {
    const { state } = replacedWorker();
    const old = state.retired.find((child) => child.id === 'sub-b')!;
    expect(old).toMatchObject({ epoch: EPOCH, live: false, cursor: 5 });
    expect(old.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('never reads the old epoch after replacement', () => {
    const harness = replacedWorker();
    const reads = harness.needs().filter((need) => need.kind === 'events');
    expect(reads.every((need) => need.kind === 'events' && need.payload.epoch === NEW_EPOCH)).toBe(true);
    expect(trace('new-worker-saved-history').expect.oldEpochEventReads).toBe(0);
  });

  it('discards a late read of an older attempt in the same epoch and binding', () => {
    const rows = [
      { id: 'sub-b', parentToolCallId: null, profile: 'worker', state: 'running', end: null, seq: 6, lowSeq: 1 },
    ];
    const listed = {
      kind: 'success' as const,
      data: { result: { epoch: EPOCH, children: rows, nextPage: null, childApprovals: true, notice: null } },
    };
    const harness = seedReady({ list: listed.data.result });
    const late = harness.start('events', { epoch: EPOCH, childId: 'sub-b' })!;
    harness.dispatch({
      type: 'relay',
      bytes: 64,
      data: {
        conversationId: 'c-17',
        bindingId: 'b-21',
        relaySeq: 1,
        method: '_aelix/session/children/activity',
        payload: { epoch: EPOCH, resync: true },
      },
    });
    harness.dispatch({ type: 'listed', tag: harness.start('list', {})!, reply: listed });
    harness.dispatch({ type: 'eventsRead', tag: late, reply: hostReply(wire('events-two-children', 17)) });
    expect(harness.state.children['sub-b']).toMatchObject({ cursor: 0, events: [] });
    expect(harness.needs()).toContainEqual(
      expect.objectContaining({ kind: 'events', payload: { epoch: EPOCH, childId: 'sub-b' } })
    );
  });

  it('discards a delayed old-epoch page for a child ID the new epoch reuses', () => {
    const harness = recordedTwoChildren();
    hint(harness, [{ id: 'sub-b', state: 'running', end: null, seq: 10 }]);
    const late = harness.start('events', { epoch: EPOCH, childId: 'sub-b', afterSeq: 6 })!;
    harness.dispatch({ type: 'transportLost' });
    harness.settleTimers();
    harness.dispatch({ type: 'discovered', tag: harness.start('discover')!, reply: hostReply(discoveryFor('b-22')) });
    harness.dispatch({ type: 'subscribeSent', attempt: harness.state.attempt, sent: true });
    harness.dispatch({ type: 'ack', data: { conversationId: 'c-17', bindingId: 'b-22', relaySeq: 0 } });
    const reused = [
      { id: 'sub-b', parentToolCallId: 'call-1', profile: 'worker', state: 'starting', end: null, seq: 1, lowSeq: 1 },
    ];
    const result = { epoch: NEW_EPOCH, children: reused, nextPage: null, childApprovals: true, notice: null };
    harness.dispatch({ type: 'listed', tag: harness.start('list', {})!, reply: { kind: 'success', data: { result } } });
    const old = {
      epoch: EPOCH,
      events: [{ event: 'text', data: { id: 'sub-b', seq: 7, epoch: EPOCH, text: 'late' } }],
      nextSeq: 8,
      lowSeq: 1,
      gap: false,
      hasMore: false,
    };
    harness.dispatch({ type: 'eventsRead', tag: late, reply: { kind: 'success', data: { result: old } } });
    expect(harness.state.children['sub-b']).toMatchObject({ epoch: NEW_EPOCH, cursor: 0, events: [] });
  });

  it('drops a page sent under the replaced binding (late-http-page)', () => {
    const harness = listedTwoChildren().replay(trace('events-two-children'), { until: 23 });
    harness.replay(trace('late-http-page'), { until: 0 });
    harness.dispatch({ type: 'transportLost' });
    harness.replay(trace('new-worker-saved-history'), { from: 6, until: 15 });
    harness.replay(trace('late-http-page'), { from: 1 });
    expect(harness.state.epoch).toBe(trace('late-http-page').expect.currentEpoch);
    expect(harness.state.retired.find((child) => child.id === 'sub-b')!.cursor).toBe(5);
  });
});

/** `ids` listed under call-1 with records through `seq` known and none read yet. */
const listed = (ids: string[], seq = 4): Harness =>
  seedReady({
    list: {
      epoch: EPOCH,
      children: ids.map((id) => ({
        id,
        parentToolCallId: 'call-1',
        profile: 'worker',
        state: 'running',
        end: null,
        seq,
        lowSeq: 1,
      })),
      nextPage: null,
      childApprovals: true,
      notice: null,
    },
  });
/** The children a read is due for now. */
const reads = (harness: Harness): string[] =>
  harness.needs().flatMap((need) => (need.kind === 'events' ? [need.payload.childId] : []));
/** Issue the model's own read of `childId` (none read yet). */
const readOf = (harness: Harness, childId: string) => harness.start('events', { epoch: EPOCH, childId })!;
const fail = (status: number, extra: Partial<Extract<HostReply, { kind: 'failure' }>> = {}): HostReply => ({
  kind: 'failure',
  status,
  ...extra,
});

describe('S3 read pacing and retries', () => {
  it('reads only the children whose records are open', () => {
    const harness = listed(['sub-a', 'sub-b', 'sub-c']);
    expect(reads(harness)).toEqual([]);
    harness.expand('sub-b');
    expect(reads(harness)).toEqual(['sub-b']);
    harness.expand('sub-b', false);
    expect(reads(harness)).toEqual([]);
  });

  it('does not read an ended child nobody opened, even when a newer seq is announced', () => {
    const harness = listed(['sub-a']);
    hint(harness, [{ id: 'sub-a', state: 'done', end: 'completed', seq: 9 }]);
    expect(harness.state.children['sub-a']).toMatchObject({ state: 'done', knownSeq: 9 });
    expect(reads(harness)).toEqual([]);
  });

  it.each([
    ['a lost reply', fail(0)],
    ['a timeout', fail(408)],
    ['a rate limit', fail(429, { code: 'EXT_RATE_LIMITED' })],
    ['a server error', fail(503)],
  ])('retries the same read after %s, after backoff', (_name, reply) => {
    const harness = listed(['sub-a']);
    harness.expand('sub-a');
    harness.dispatch({ type: 'eventsRead', tag: readOf(harness, 'sub-a'), reply });
    expect(harness.state.children['sub-a']).toMatchObject({ read: 'retrying', readFailures: 1, cursor: 0 });
    expect(reads(harness)).toEqual([]);
    expect(harness.needs()).toContainEqual({
      kind: 'readBackoff',
      epoch: EPOCH,
      childId: 'sub-a',
      failures: 1,
      retryAfterMs: null,
    });
    harness.dispatch({ type: 'readBackoffScheduled', epoch: EPOCH, childId: 'sub-a' });
    expect(harness.needs().some((need) => need.kind === 'readBackoff')).toBe(false);
    harness.dispatch({ type: 'readRetry', epoch: EPOCH, childId: 'sub-a', failures: 1 });
    expect(harness.needs()).toContainEqual(
      expect.objectContaining({ kind: 'events', payload: { epoch: EPOCH, childId: 'sub-a' } })
    );
  });

  it('carries the Retry-After of a rate-limited discovery or list into the attempt backoff', () => {
    const harness = new Harness('c-17');
    const limited = fail(429, { code: 'EXT_RATE_LIMITED', retryAfterMs: 2000 });
    harness.dispatch({ type: 'discovered', tag: harness.start('discover')!, reply: limited });
    expect(harness.needs()).toEqual([{ kind: 'backoff', attempt: 2, failures: 1, retryAfterMs: 2000 }]);
    const resynced = listed([]);
    resynced.dispatch({
      type: 'relay',
      bytes: 64,
      data: {
        conversationId: 'c-17',
        bindingId: 'b-21',
        relaySeq: 1,
        method: '_aelix/session/children/activity',
        payload: { epoch: EPOCH, resync: true },
      },
    });
    resynced.dispatch({ type: 'listed', tag: resynced.start('list', {})!, reply: limited });
    expect(resynced.needs()).toContainEqual(expect.objectContaining({ kind: 'backoff', retryAfterMs: 2000 }));
  });

  it('carries the Retry-After of a rate-limited read into its backoff', () => {
    const harness = listed(['sub-a']);
    harness.expand('sub-a');
    const reply = fail(429, { code: 'EXT_RATE_LIMITED', retryAfterMs: 1000 });
    harness.dispatch({ type: 'eventsRead', tag: readOf(harness, 'sub-a'), reply });
    expect(harness.needs()).toContainEqual(expect.objectContaining({ kind: 'readBackoff', retryAfterMs: 1000 }));
  });

  it('shows a recoverable failure once the retries run out, and reads again when asked', () => {
    const harness = listed(['sub-a']);
    harness.expand('sub-a');
    for (let failure = 1; failure <= MAX_READ_RETRIES + 1; failure += 1) {
      harness.settleTimers();
      harness.dispatch({ type: 'eventsRead', tag: readOf(harness, 'sub-a'), reply: fail(502) });
    }
    expect(harness.state.children['sub-a']).toMatchObject({ read: 'failed', readFailures: MAX_READ_RETRIES + 1 });
    harness.settleTimers();
    expect(harness.needs()).toEqual([]);
    harness.dispatch({ type: 'retryRead', epoch: EPOCH, childId: 'sub-a' });
    expect(harness.state.children['sub-a']).toMatchObject({ read: 'open', readFailures: 0 });
    expect(reads(harness)).toEqual(['sub-a']);
  });

  it('fails at once on a terminal refusal, and reopening the records retries', () => {
    const harness = listed(['sub-a']);
    harness.expand('sub-a');
    harness.dispatch({ type: 'eventsRead', tag: readOf(harness, 'sub-a'), reply: fail(400, { code: 'EXT_INVALID' }) });
    expect(harness.state.children['sub-a']).toMatchObject({ read: 'failed', readFailures: 1 });
    expect(harness.needs()).toEqual([]);
    harness.expand('sub-a', false);
    harness.expand('sub-a');
    expect(reads(harness)).toEqual(['sub-a']);
  });

  it('resets the failure count once a page arrives', () => {
    const harness = listed(['sub-a'], 1);
    harness.expand('sub-a');
    harness.dispatch({ type: 'eventsRead', tag: readOf(harness, 'sub-a'), reply: fail(0) });
    harness.settleTimers();
    const page = {
      epoch: EPOCH,
      events: [eventsOf('events-two-children', 5)[0]],
      nextSeq: 2,
      lowSeq: 1,
      gap: false,
      hasMore: false,
    };
    const tag = readOf(harness, 'sub-a');
    harness.dispatch({ type: 'eventsRead', tag, reply: { kind: 'success', data: { result: page } } });
    expect(harness.state.children['sub-a']).toMatchObject({ read: 'open', readFailures: 0, cursor: 1 });
  });

  it('lets a retry timer reopen only the retrying read it was set for', () => {
    const harness = listed(['sub-a']);
    harness.expand('sub-a');
    harness.dispatch({ type: 'eventsRead', tag: readOf(harness, 'sub-a'), reply: fail(0) });
    harness.settleTimers();
    harness.dispatch({ type: 'eventsRead', tag: readOf(harness, 'sub-a'), reply: fail(0) });
    const second = harness.state;
    expect(second.children['sub-a']).toMatchObject({ read: 'retrying', readFailures: 2 });
    harness.dispatch({ type: 'readRetry', epoch: EPOCH, childId: 'sub-a', failures: 1 });
    expect(harness.state).toBe(second);
    const refused = listed(['sub-a']);
    refused.expand('sub-a');
    refused.dispatch({ type: 'eventsRead', tag: readOf(refused, 'sub-a'), reply: fail(400, { code: 'EXT_INVALID' }) });
    const failed = refused.state;
    refused.dispatch({ type: 'readRetry', epoch: EPOCH, childId: 'sub-a', failures: 1 });
    expect(refused.state).toBe(failed);
  });

  it(`keeps at most ${MAX_CONCURRENT_CALLS} calls in flight per binding across attempts`, () => {
    const ids = ['c1', 'c2', 'c3', 'c4', 'c5'];
    const harness = listed(ids);
    for (const id of ids) harness.expand(id);
    expect(reads(harness)).toEqual(['c1', 'c2', 'c3', 'c4']);
    const tags = ['c1', 'c2', 'c3', 'c4'].map((id) => readOf(harness, id));
    expect(callsInFlight(harness.state)).toBe(MAX_CONCURRENT_CALLS);
    hint(harness, [{ id: 'c1', state: 'paused', end: null, seq: 9 }]);
    expect(harness.state.phase).toBe('snapshot');
    expect(harness.needs()).toEqual([]);
    const page = { epoch: EPOCH, events: [], nextSeq: 5, lowSeq: 1, gap: false, hasMore: false };
    const before = harness.state.children;
    harness.dispatch({ type: 'eventsRead', tag: tags[0], reply: { kind: 'success', data: { result: page } } });
    expect(harness.state.children).toBe(before);
    expect(callsInFlight(harness.state)).toBe(MAX_CONCURRENT_CALLS - 1);
    expect(harness.needs().map((need) => need.kind)).toEqual(['list']);
  });
});

const subAUnder = (seq: number) => [
  { id: 'sub-a', parentToolCallId: 'call-1', profile: 'worker', state: 'running', end: null, seq, lowSeq: 1 },
];

describe('S3 scoping and identity', () => {
  it('keeps the same child ID under two parents apart (same-id-two-parents)', () => {
    const first = seedReady({
      list: { epoch: EPOCH, children: subAUnder(2), nextPage: null, childApprovals: true, notice: null },
    });
    const second = seedReady({
      conversationId: 'c-18',
      bindingId: 'b-22',
      list: { epoch: NEW_EPOCH, children: subAUnder(3), nextPage: null, childApprovals: true, notice: null },
    });
    const otherHint = {
      conversationId: 'c-18',
      bindingId: 'b-22',
      relaySeq: 1,
      method: '_aelix/session/children/activity',
      payload: { epoch: NEW_EPOCH, children: [{ id: 'sub-a', state: 'stopped', end: 'stopped', seq: 9 }] },
    };
    for (const harness of [first, second]) harness.dispatch({ type: 'relay', data: otherHint, bytes: 200 });
    expect(first.state.children['sub-a']).toMatchObject({ epoch: EPOCH, state: 'running', knownSeq: 2 });
    expect(second.state.children['sub-a']).toMatchObject({ epoch: NEW_EPOCH, state: 'stopped', knownSeq: 9 });
  });

  it('ignores another conversation projection of the same child ID', () => {
    const row = [
      { id: 'sub-a', parentToolCallId: 'call-1', profile: 'worker', state: 'running', end: null, seq: 2, lowSeq: 1 },
    ];
    const harness = seedReady({
      list: { epoch: EPOCH, children: row, nextPage: null, childApprovals: true, notice: null },
    });
    const card = structuredClone(wire('late-original-parent', 2).data) as Record<string, unknown>;
    harness.dispatch({ type: 'stream', data: { ...card, conversation_id: 'c-18', bindingId: 'b-22' } });
    expect(harness.state.children['sub-a'].knownSeq).toBe(2);
    harness.dispatch({ type: 'stream', data: card });
    expect(harness.state.children['sub-a'].knownSeq).toBe(5);
  });

  it('refreshes the snapshot instead of applying a hint from another epoch', () => {
    const harness = recordedTwoChildren();
    hint(harness, [{ id: 'sub-a', state: 'stopped', end: 'stopped', seq: 9 }], NEW_EPOCH);
    expect(harness.state.phase).toBe('snapshot');
    expect(harness.state.children['sub-a']).toMatchObject({ epoch: EPOCH, state: 'running', knownSeq: 4 });
  });

  it('refreshes the snapshot when a hint carries unknown vocabulary', () => {
    const harness = recordedTwoChildren();
    hint(harness, [{ id: 'sub-a', state: 'paused', end: null, seq: 9 }]);
    expect(harness.state.phase).toBe('snapshot');
    expect(harness.state.children['sub-a'].knownSeq).toBe(4);
  });

  /** sub-b listed at seq 1, then all six records read: its identity comes from the seq-3 state frame. */
  function readFromFrames(): Harness {
    const events = [17, 23, 29].flatMap((index) => eventsOf('events-two-children', index));
    const rows = [
      { id: 'sub-b', parentToolCallId: null, profile: 'worker', state: 'starting', end: null, seq: 1, lowSeq: 1 },
    ];
    return seedReady({
      list: { epoch: EPOCH, children: rows, nextPage: null, childApprovals: true, notice: null },
      events: { 'sub-b': events },
    });
  }

  it('rejects a hint whose identity differs from the frames published through its seq', () => {
    const harness = readFromFrames();
    expect(harness.state.children['sub-b']).toMatchObject({ state: 'running', identitySeq: 3, cursor: 6 });
    hint(harness, [{ id: 'sub-b', state: 'stopped', end: 'stopped', seq: 6 }]);
    expect(harness.state.children['sub-b']).toMatchObject({ state: 'running', identitySeq: 3 });
    expect(harness.state.conflicts).toBe(1);
  });

  it('rejects a list row whose identity differs from the frames published through its seq', () => {
    const harness = readFromFrames();
    hint(harness, [], EPOCH);
    harness.dispatch({
      type: 'relay',
      bytes: 64,
      data: {
        conversationId: 'c-17',
        bindingId: 'b-21',
        relaySeq: 2,
        method: '_aelix/session/children/activity',
        payload: { epoch: EPOCH, resync: true },
      },
    });
    const list = harness.start('list', {})!;
    const row = {
      id: 'sub-b',
      parentToolCallId: null,
      profile: 'worker',
      state: 'done',
      end: 'completed',
      seq: 6,
      lowSeq: 1,
    };
    const result = { epoch: EPOCH, children: [row], nextPage: null, childApprovals: true, notice: null };
    harness.dispatch({ type: 'listed', tag: list, reply: { kind: 'success', data: { result } } });
    expect(harness.state.children['sub-b']).toMatchObject({ state: 'running', end: null });
    expect(harness.state.conflicts).toBe(1);
  });

  it('does not regress a terminal state with a late lower seq', () => {
    const harness = recordedTwoChildren();
    hint(harness, [{ id: 'sub-a', state: 'done', end: 'completed', seq: 5 }]);
    hint(harness, [{ id: 'sub-a', state: 'running', end: null, seq: 4 }]);
    expect(harness.state.children['sub-a']).toMatchObject({ state: 'done', end: 'completed', identitySeq: 5 });
  });

  it('drops the list of a worker whose replacement already sent a frame', () => {
    const harness = recordedTwoChildren();
    hint(harness, [{ id: 'sub-a', state: 'paused', end: null, seq: 5 }]);
    const old = harness.start('list', {})!;
    const frame = structuredClone(wire('late-original-parent', 2).data) as Record<string, unknown>;
    harness.dispatch({ type: 'stream', data: { ...frame, bindingId: 'b-22' } });
    harness.dispatch({ type: 'listed', tag: old, reply: hostReply(wire('immutable-list-pages', 1)) });
    expect(harness.state).toMatchObject({ phase: 'backoff', backoffNext: 'discover' });
    harness.dispatch({ type: 'discovered', tag: harness.start('discover')!, reply: hostReply(discoveryFor('b-22')) });
    expect(harness.state).toMatchObject({ phase: 'subscribing', bindingId: 'b-22', children: {} });
  });

  it('ignores a relay frame of an older or another binding', () => {
    const harness = recordedTwoChildren();
    const frame = wire('ack-coalesce-single-delivery', 10).data as Record<string, unknown>;
    harness.dispatch({ type: 'relay', data: { ...frame, bindingId: 'b-20' }, bytes: 200 });
    harness.dispatch({ type: 'relay', data: { ...frame, relaySeq: 0 }, bytes: 200 });
    expect(harness.state).toMatchObject({ relaySeq: 0, phase: 'ready' });
    expect(harness.state.children['sub-a'].state).toBe('running');
  });

  /**
   * These vectors probe the Host with cursors Studio never sends, so their own request
   * stays unsolicited and its reply unapplied; the same reply then answers Studio's own
   * next sub-b read (after seq 6).
   */
  function answerOwnRead(harness: Harness, id: string, seq: number): void {
    harness.replay(trace(id));
    expect(harness.unsolicited).toEqual([String(studioFrames(trace(id))[0].exchange)]);
    expect(harness.state.phase).toBe('ready');
    hint(harness, [{ id: 'sub-b', state: 'running', end: null, seq }]);
    const tag = harness.start('events', { epoch: EPOCH, childId: 'sub-b', afterSeq: 6 })!;
    const reply = studioFrames(trace(id)).find((frame) => frame.from === 'host')!;
    harness.dispatch({ type: 'eventsRead', tag, reply: hostReply(reply.wire) });
  }

  it.each(['negative-cursor', 'future-cursor'])('%s forces a fresh snapshot without retrying the read', (id) => {
    const harness = recordedTwoChildren();
    answerOwnRead(harness, id, trace(id).given.childSeq as number);
    expect(harness.state.phase).toBe('snapshot');
    expect(harness.state.children['sub-b'].read).toBe('ended');
    expect(harness.needs().some((need) => need.kind === 'readBackoff')).toBe(false);
  });

  it('shows no live records for a tombstoned or foreign child ID (evicted-tombstone)', () => {
    const harness = recordedTwoChildren();
    answerOwnRead(harness, 'evicted-tombstone', 9);
    expect(harness.state.children['sub-b']).toMatchObject({ live: false, read: 'unavailable', cursor: 6 });
    hint(harness, [{ id: 'sub-b', state: 'running', end: null, seq: 12 }]);
    expect(harness.needs().filter((need) => need.kind === 'events')).toEqual([]);
  });

  it('starts without state for a conversation it has never seen', () => {
    expect(createChildRecordsState('c-17')).toMatchObject({ phase: 'discovering', children: {}, wake: null });
  });
});
