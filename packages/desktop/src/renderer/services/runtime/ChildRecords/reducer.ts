import { applyHint, applyPage, applyProjection, applyRow, createChild } from './records';
import type {
  ChildListPage,
  ChildListRow,
  ChildRecord,
  ChildRecordsAction,
  ChildRecordsState,
  HostReply,
  RelayFrame,
  RequestTag,
} from './types';
import {
  S3_METHODS,
  parseActivity,
  parseDiscovery,
  parseEnvelope,
  parseEventsPage,
  parseListPage,
  parseNoticeWake,
  parseProjection,
  parseRefusal,
} from './wire';

/** Post-ACK buffer ceilings per subscription (contract: 32 frames, 512 KiB). */
export const MAX_BUFFER_FRAMES = 32;
export const MAX_BUFFER_BYTES = 512 * 1024;
const MAX_RETIRED = 64;
const EMPTY_SNAPSHOT: ChildRecordsState['snapshot'] = { rows: [], page: null, side: null };

export function createChildRecordsState(conversationId: string): ChildRecordsState {
  return {
    conversationId,
    phase: 'discovering',
    bindingId: null,
    subscribable: false,
    attempt: 1,
    failures: 0,
    backoffNext: 'discover',
    backoffScheduled: false,
    subscribeSent: false,
    acked: false,
    release: null,
    relaySeq: 0,
    buffer: [],
    bufferBytes: 0,
    snapshot: EMPTY_SNAPSHOT,
    refreshQueued: false,
    epoch: null,
    childApprovals: false,
    wake: null,
    children: {},
    retired: [],
    started: {},
    conflicts: 0,
    probedBinding: null,
  };
}

/** A new local attempt: anything issued earlier is discarded when it settles. */
const nextAttempt = (state: ChildRecordsState): ChildRecordsState => ({
  ...state,
  attempt: state.attempt + 1,
  started: {},
  backoffScheduled: false,
});

const settle = (state: ChildRecordsState, tag: RequestTag): ChildRecordsState => {
  if (!state.started[tag.key]) return state;
  const { [tag.key]: _settled, ...started } = state.started;
  return { ...state, started };
};

/** Keep a superseded generation's children as last confirmed display only. */
function retireChildren(state: ChildRecordsState): ChildRecordsState {
  const ended: ChildRecord[] = [];
  for (const child of Object.values(state.children)) ended.push({ ...child, live: false });
  if (ended.length === 0) return state;
  return { ...state, children: {}, retired: [...state.retired, ...ended].slice(-MAX_RETIRED) };
}

/** Binding replacement or loss: nothing bound to the old binding survives. */
function dropBinding(state: ChildRecordsState): ChildRecordsState {
  return { ...retireChildren(state), epoch: null, wake: null, childApprovals: false };
}

const clearTransport = (state: ChildRecordsState): ChildRecordsState => ({
  ...state,
  acked: false,
  subscribeSent: false,
  buffer: [],
  bufferBytes: 0,
  snapshot: EMPTY_SNAPSHOT,
  refreshQueued: false,
});

/**
 * Transport discontinuity (priority 2): the subscription and in-flight pages are void.
 * Release it when it may still be live, then rediscover after backoff.
 */
function discontinue(state: ChildRecordsState, release: boolean): ChildRecordsState {
  const releasable = release && state.acked && state.bindingId ? state.bindingId : null;
  return {
    ...clearTransport(nextAttempt(state)),
    phase: 'backoff',
    backoffNext: 'discover',
    failures: state.failures + 1,
    release: releasable ?? state.release,
  };
}

/** Rediscover at once (suspected replacement, priority 1). */
const rediscover = (state: ChildRecordsState): ChildRecordsState => ({
  ...clearTransport(nextAttempt(state)),
  phase: 'discovering',
});

/** Snapshot refresh on the valid subscription (activity resync or a child gap). */
function refreshSnapshot(state: ChildRecordsState): ChildRecordsState {
  if (state.phase === 'snapshot' || state.phase === 'backoff') return { ...state, refreshQueued: true };
  if (state.phase !== 'ready') return state;
  return { ...nextAttempt(state), phase: 'snapshot', snapshot: EMPTY_SNAPSHOT, buffer: [], bufferBytes: 0 };
}

/** Retry the snapshot after backoff while keeping the subscription (retention moved). */
const backoffSnapshot = (state: ChildRecordsState): ChildRecordsState => ({
  ...nextAttempt(state),
  phase: 'backoff',
  backoffNext: 'snapshot',
  failures: state.failures + 1,
  snapshot: EMPTY_SNAPSHOT,
});

function goDormant(state: ChildRecordsState, bindingId: string | null): ChildRecordsState {
  return { ...clearTransport(dropBinding(state)), phase: 'unsupported', bindingId, subscribable: false };
}

const withChild = (state: ChildRecordsState, child: ChildRecord, conflict = false): ChildRecordsState => ({
  ...state,
  children: { ...state.children, [child.id]: child },
  conflicts: state.conflicts + (conflict ? 1 : 0),
});

/** Apply one relay notification in order, on a ready snapshot. */
function applyLiveFrame(state: ChildRecordsState, frame: RelayFrame): ChildRecordsState {
  if (frame.method === S3_METHODS.notice) {
    return { ...state, wake: parseNoticeWake(frame.payload) ?? state.wake };
  }
  if (frame.method !== S3_METHODS.activity) return state;
  const activity = parseActivity(frame.payload);
  // Unknown vocabulary, a compact resync or another epoch invalidate the snapshot.
  if (!activity || 'resync' in activity || activity.epoch !== state.epoch) return refreshSnapshot(state);
  let next = state;
  for (const hint of activity.children) {
    const child = next.children[hint.id];
    if (!child || !child.live) {
      next = refreshSnapshot(next);
      continue;
    }
    const applied = applyHint(child, hint);
    next = withChild(next, applied.child, applied.conflict);
  }
  return next;
}

function completeSnapshot(
  state: ChildRecordsState,
  rows: ChildListRow[],
  side: NonNullable<ChildRecordsState['snapshot']['side']>
): ChildRecordsState {
  let next: ChildRecordsState = side.epoch === state.epoch ? state : retireChildren(state);
  const children: Record<string, ChildRecord> = {};
  let conflicts = 0;
  for (const row of rows) {
    const existing = next.children[row.id];
    if (!existing) {
      children[row.id] = createChild(row, side.epoch);
      continue;
    }
    const applied = applyRow(existing, row);
    conflicts += applied.conflict ? 1 : 0;
    children[row.id] = applied.child;
  }
  // A child the runtime no longer lists (ended and evicted) keeps its last confirmed records.
  for (const child of Object.values(next.children)) {
    children[child.id] ??= { ...child, live: false, read: 'unavailable' };
  }
  next = {
    ...next,
    phase: 'ready',
    epoch: side.epoch,
    childApprovals: side.childApprovals,
    wake: side.notice,
    children,
    conflicts: next.conflicts + conflicts,
    snapshot: EMPTY_SNAPSHOT,
    buffer: [],
    bufferBytes: 0,
  };
  const queued = next.refreshQueued;
  next = { ...next, refreshQueued: false };
  // Fold newer notifications buffered since the ACK, in relay order.
  for (const frame of state.buffer) {
    if (next.phase !== 'ready') break;
    next = applyLiveFrame(next, frame);
  }
  return queued ? refreshSnapshot(next) : next;
}

const sameSide = (left: ChildRecordsState['snapshot']['side'], right: ChildListPage): boolean =>
  left !== null &&
  left.epoch === right.epoch &&
  left.childApprovals === right.childApprovals &&
  left.notice === right.notice;

const isStaleBinding = (reply: HostReply): boolean =>
  reply.kind === 'failure' && (reply.code === 'EXT_STALE_BINDING' || reply.code === 'EXT_NO_LIVE_TASK');

function onDiscovered(state: ChildRecordsState, tag: RequestTag, reply: HostReply): ChildRecordsState {
  if (tag.kind !== 'discover' || tag.attempt !== state.attempt || state.phase !== 'discovering') return state;
  const settled = settle(state, tag);
  if (reply.kind === 'failure') {
    // Transient failures retry; a missing task, denial or auth failure waits for a new binding.
    const transient = reply.status === 0 || reply.status >= 500 || reply.status === 429;
    return transient ? discontinue(settled, false) : goDormant(settled, null);
  }
  const discovery = parseDiscovery(reply.data);
  if (!discovery) return goDormant(settled, null);
  const replaced = settled.bindingId !== null && settled.bindingId !== discovery.bindingId;
  const base = replaced ? dropBinding(settled) : settled;
  if (!discovery.list || !discovery.events) return goDormant(base, discovery.bindingId);
  return {
    ...clearTransport(base),
    bindingId: discovery.bindingId,
    subscribable: discovery.activity,
    phase: discovery.activity ? 'subscribing' : 'snapshot',
  };
}

function onListed(state: ChildRecordsState, tag: RequestTag, reply: HostReply): ChildRecordsState {
  const current = tag.kind === 'list' && tag.attempt === state.attempt && tag.bindingId === state.bindingId;
  if (!current || state.phase !== 'snapshot') return state;
  const settled = settle(state, tag);
  if (reply.kind === 'failure') return isStaleBinding(reply) ? discontinue(settled, false) : backoffSnapshot(settled);
  const refusal = parseRefusal(reply.data);
  if (refusal) {
    // An expired or foreign page token restarts at the first page.
    return refusal.refused === 'stale-page' ? { ...settled, snapshot: EMPTY_SNAPSHOT } : backoffSnapshot(settled);
  }
  const page = parseListPage(reply.data);
  if (!page) return backoffSnapshot(settled);
  const continuation = tag.page !== undefined;
  if (continuation && !sameSide(settled.snapshot.side, page)) return { ...settled, snapshot: EMPTY_SNAPSHOT };
  const rows = continuation ? [...settled.snapshot.rows, ...page.children] : page.children;
  if (new Set(rows.map((row) => row.id)).size !== rows.length) return { ...settled, snapshot: EMPTY_SNAPSHOT };
  const side = continuation
    ? settled.snapshot.side!
    : { epoch: page.epoch, childApprovals: page.childApprovals, notice: page.notice };
  if (page.nextPage) return { ...settled, snapshot: { rows, page: page.nextPage, side } };
  return completeSnapshot(settled, rows, side);
}

function onEventsRead(state: ChildRecordsState, tag: RequestTag, reply: HostReply): ChildRecordsState {
  const current =
    tag.kind === 'events' &&
    tag.attempt === state.attempt &&
    tag.bindingId === state.bindingId &&
    tag.epoch === state.epoch &&
    state.phase === 'ready';
  const child = tag.childId === undefined ? undefined : state.children[tag.childId];
  // A late read of this attempt still frees its slot; an older attempt's slots are already gone.
  if (!current || !child || child.epoch !== tag.epoch || !child.live) {
    return tag.attempt === state.attempt ? settle(state, tag) : state;
  }
  const settled = settle(state, tag);
  if (reply.kind === 'failure') {
    if (isStaleBinding(reply)) return discontinue(settled, false);
    // Foreign, unknown or tombstoned IDs get no live records.
    if (reply.code === 'EXT_AGENT_ERROR' && reply.rpcCode === -33102) {
      return withChild(settled, { ...child, read: 'unavailable', live: false });
    }
    return withChild(settled, { ...child, read: 'ended' });
  }
  const refusal = parseRefusal(reply.data);
  if (refusal) {
    const ended = withChild(settled, { ...child, read: 'ended' });
    // Negative/future cursors and a changed epoch force a fresh snapshot; other refusals end the attempt.
    return refusal.refused === 'invalid-cursor' || refusal.refused === 'stale-epoch' ? refreshSnapshot(ended) : ended;
  }
  const page = parseEventsPage(reply.data, child.id);
  if (!page) return withChild(settled, { ...child, read: 'ended' });
  if (page.epoch !== child.epoch) return refreshSnapshot(settled);
  const applied = applyPage(child, page, tag.afterSeq);
  const next = { ...withChild(settled, applied.child), conflicts: settled.conflicts + applied.conflicts };
  switch (applied.outcome) {
    case 'gap':
      return refreshSnapshot(next);
    case 'retention':
      return backoffSnapshot(next);
    case 'invalid':
      return withChild(next, { ...applied.child, read: 'ended' });
    default:
      return next;
  }
}

function onAck(state: ChildRecordsState, data: unknown): ChildRecordsState {
  const envelope = parseEnvelope(data);
  if (!envelope || envelope.conversationId !== state.conversationId || envelope.bindingId !== state.bindingId) {
    return state;
  }
  const relaySeq = envelope.relaySeq;
  if (typeof relaySeq !== 'number' || !Number.isSafeInteger(relaySeq) || relaySeq < 0) return state;
  if (state.phase === 'subscribing' && state.subscribeSent && !state.acked) {
    return { ...state, acked: true, relaySeq, phase: 'snapshot', snapshot: EMPTY_SNAPSHOT, buffer: [], bufferBytes: 0 };
  }
  // A repeated ACK is idempotent; a higher counter means frames were missed.
  return state.acked && relaySeq > state.relaySeq ? discontinue(state, true) : state;
}

function onRelay(state: ChildRecordsState, data: unknown, bytes: number): ChildRecordsState {
  const envelope = parseEnvelope(data);
  if (!envelope || envelope.conversationId !== state.conversationId || envelope.bindingId !== state.bindingId) {
    return state;
  }
  if (!state.acked) return state;
  const { relaySeq, method } = envelope;
  if (typeof relaySeq !== 'number' || !Number.isSafeInteger(relaySeq) || typeof method !== 'string') return state;
  if (relaySeq <= state.relaySeq) return state;
  if (relaySeq !== state.relaySeq + 1) return discontinue(state, true);
  const frame: RelayFrame = { relaySeq, method, payload: envelope.payload };
  if (state.phase === 'ready') return applyLiveFrame({ ...state, relaySeq }, frame);
  // Before admitting a frame over either ceiling, discard the attempt.
  if (state.buffer.length + 1 > MAX_BUFFER_FRAMES || state.bufferBytes + bytes > MAX_BUFFER_BYTES) {
    return discontinue(state, true);
  }
  return { ...state, relaySeq, buffer: [...state.buffer, frame], bufferBytes: state.bufferBytes + bytes };
}

function onProjection(state: ChildRecordsState, data: unknown): ChildRecordsState {
  const projection = parseProjection(data);
  if (!projection || projection.conversationId !== state.conversationId) return state;
  const bound = projection.bindingId;
  // Another binding on a live frame means the task was replaced (or first appeared); probe it once.
  if (bound !== undefined && bound !== state.bindingId && bound !== state.probedBinding) {
    if (state.phase === 'unsupported') return { ...rediscover(state), probedBinding: bound };
    if (state.phase === 'ready') return { ...discontinue(state, true), probedBinding: bound };
  }
  if (state.phase !== 'ready' || projection.epoch !== state.epoch) return state;
  const child = state.children[projection.id];
  if (!child || !child.live) return child ? state : refreshSnapshot(state);
  const applied = applyProjection(child, projection);
  return withChild(state, applied.child, applied.conflict);
}

export function reduceChildRecords(state: ChildRecordsState, action: ChildRecordsAction): ChildRecordsState {
  switch (action.type) {
    case 'requestStarted':
      return action.tag.attempt === state.attempt
        ? { ...state, started: { ...state.started, [action.tag.key]: true } }
        : state;
    case 'discovered':
      return onDiscovered(state, action.tag, action.reply);
    case 'listed':
      return onListed(state, action.tag, action.reply);
    case 'eventsRead':
      return onEventsRead(state, action.tag, action.reply);
    case 'subscribeSent':
      if (action.attempt !== state.attempt || state.phase !== 'subscribing') return state;
      return action.sent ? { ...state, subscribeSent: true } : discontinue(state, false);
    case 'released':
      return { ...state, release: null };
    case 'backoffScheduled':
      return action.attempt === state.attempt && state.phase === 'backoff'
        ? { ...state, backoffScheduled: true }
        : state;
    case 'retry':
      if (action.attempt !== state.attempt || state.phase !== 'backoff') return state;
      return state.backoffNext === 'snapshot' && state.acked
        ? { ...state, backoffScheduled: false, phase: 'snapshot', snapshot: EMPTY_SNAPSHOT, refreshQueued: false }
        : { ...clearTransport(state), backoffScheduled: false, phase: 'discovering' };
    case 'ackTimeout':
      return action.attempt === state.attempt && state.phase === 'subscribing' ? discontinue(state, false) : state;
    case 'stable':
      return action.attempt === state.attempt && state.phase === 'ready' ? { ...state, failures: 0 } : state;
    case 'ack':
      return onAck(state, action.data);
    case 'relay':
      return onRelay(state, action.data, action.bytes);
    case 'relayError': {
      const envelope = parseEnvelope(action.data);
      const ours = envelope?.conversationId === state.conversationId && envelope.bindingId === state.bindingId;
      return ours && (state.acked || state.phase === 'subscribing') ? discontinue(state, false) : state;
    }
    case 'transportLost':
      if (state.phase === 'unsupported') return rediscover(state);
      // The old socket's subscriptions died with it; nothing is left to release.
      return state.acked || state.phase === 'subscribing' || state.phase === 'snapshot'
        ? { ...discontinue(state, false), release: null }
        : { ...state, release: null };
    case 'projection':
      return onProjection(state, action.data);
    default:
      return state;
  }
}
