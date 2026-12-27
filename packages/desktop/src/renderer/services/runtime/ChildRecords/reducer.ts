import {
  NO_QUESTIONS_READ,
  onAnswer,
  onAnswered,
  onAnswerSent,
  onQuestion,
  onQuestionRemoved,
  onQuestionsRead,
  onQuestionsRequested,
  parseQuestionFrame,
  placeQuestions,
  requestQuestions,
  resolveOutcomes,
  retireQuestions,
  unconfirmQuestions,
} from './questions';
import {
  armWake,
  fenceWaiting,
  endTurn,
  nameNoticeTurn,
  onDismiss,
  onLookedUp,
  onLookup,
  onSent,
  onWrite,
  onWritten,
  refuseWaiting,
  type Settled,
} from './receipts';
import { applyHint, applyPage, applyProjection, applyRow, createChild } from './records';
import type {
  ChildListPage,
  ChildListRow,
  ChildMethods,
  ChildQuestion,
  ChildRecord,
  ChildRecordsAction,
  ChildRecordsState,
  HostReply,
  RelayFrame,
  RequestTag,
} from './types';
import {
  NO_METHODS,
  S3_METHODS,
  isRecord,
  parseActivity,
  parseDiscovery,
  parseEnvelope,
  parseEventsPage,
  parseListPage,
  parseNoticeWake,
  parseProjection,
  parseRefusal,
  token,
} from './wire';

/** Post-ACK buffer ceilings per subscription (contract: 32 frames, 512 KiB). */
export const MAX_BUFFER_FRAMES = 32;
export const MAX_BUFFER_BYTES = 512 * 1024;
const MAX_RETIRED = 64;
/** Transient failures of one child's read retried before it shows as failed. */
export const MAX_READ_RETRIES = 4;
/** Discoveries that may still find no task after a live frame proved one. */
const MAX_LATE_DISCOVERIES = 5;
const EMPTY_SNAPSHOT: ChildRecordsState['snapshot'] = { rows: [], page: null, side: null, first: 0 };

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
    backoffRetryAfterMs: null,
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
    methods: NO_METHODS,
    wake: null,
    heldWake: null,
    usedWakes: [],
    noticeTurn: null,
    seenTurn: null,
    parentIdle: false,
    receipts: [],
    questions: [],
    removedQuestions: [],
    questionsRead: NO_QUESTIONS_READ,
    children: {},
    retired: [],
    started: {},
    inFlight: {},
    nextRequestId: 1,
    supported: false,
    conflicts: 0,
    probedBinding: null,
    recheck: false,
  };
}

/** A new local attempt: anything issued earlier is discarded when it settles. */
const nextAttempt = (state: ChildRecordsState): ChildRecordsState => ({
  ...state,
  attempt: state.attempt + 1,
  started: {},
  backoffScheduled: false,
  // That includes a check of the binding, so it is due again.
  recheck: state.recheck || state.started.discover !== undefined,
});

/** Whether a reply answers the request currently issued for its key. */
const owns = (state: ChildRecordsState, tag: RequestTag): boolean => state.started[tag.key] === tag.id;

/** A reply arrived, current or not: free its call slot, and its key when it still owns it. */
function finish(state: ChildRecordsState, tag: RequestTag): ChildRecordsState {
  const tracked = tag.id in state.inFlight;
  const owned = owns(state, tag);
  if (!tracked && !owned) return state;
  const { [tag.id]: _call, ...inFlight } = state.inFlight;
  const { [tag.key]: _key, ...started } = state.started;
  return { ...state, inFlight: tracked ? inFlight : state.inFlight, started: owned ? started : state.started };
}

/** Lost replies, timeouts, rate limits and server errors are worth the same request again. */
const isTransient = (reply: Extract<HostReply, { kind: 'failure' }>): boolean =>
  reply.status === 0 || reply.status === 408 || reply.status === 429 || reply.status >= 500;

/** A failed read retries the same read after backoff, until retries run out or the failure is terminal. */
function failedRead(child: ChildRecord, reply: Extract<HostReply, { kind: 'failure' }>): ChildRecord {
  const readFailures = child.readFailures + 1;
  if (!isTransient(reply) || readFailures > MAX_READ_RETRIES) {
    return { ...child, read: 'failed', readFailures, retryScheduled: false };
  }
  return { ...child, read: 'retrying', readFailures, retryScheduled: false, retryAfterMs: reply.retryAfterMs ?? null };
}

/** Keep a superseded generation's children as last confirmed display only. */
function retireChildren(state: ChildRecordsState): ChildRecordsState {
  const ended: ChildRecord[] = [];
  for (const child of Object.values(state.children)) ended.push({ ...child, live: false });
  if (ended.length === 0) return state;
  return { ...state, children: {}, retired: [...state.retired, ...ended].slice(-MAX_RETIRED) };
}

/** Binding replacement or loss: nothing bound to the old binding survives. */
function dropBinding(state: ChildRecordsState): ChildRecordsState {
  return {
    ...retireChildren(state),
    epoch: null,
    wake: null,
    heldWake: null,
    noticeTurn: null,
    childApprovals: false,
    methods: NO_METHODS,
  };
}

/**
 * This view may have missed frames. A write that is still waiting must not reach whatever
 * comes next, and no question can be answered until it is listed again.
 */
function loseTouch(state: ChildRecordsState): ChildRecordsState {
  const next = unconfirmQuestions(refuseWaiting(state));
  return state.bindingId === null ? next : requestQuestions(next);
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
function discontinue(state: ChildRecordsState, release: boolean, retryAfterMs?: number): ChildRecordsState {
  const releasable = release && state.acked && state.bindingId ? state.bindingId : null;
  return {
    ...clearTransport(nextAttempt(loseTouch(state))),
    phase: 'backoff',
    backoffNext: 'discover',
    backoffRetryAfterMs: retryAfterMs ?? null,
    failures: state.failures + 1,
    release: releasable ?? state.release,
    recheck: false,
  };
}

/** Rediscover at once (suspected replacement, priority 1). */
const rediscover = (state: ChildRecordsState): ChildRecordsState => ({
  ...clearTransport(nextAttempt(loseTouch(state))),
  phase: 'discovering',
  recheck: false,
});

/** Snapshot refresh on the valid subscription (activity resync or a child gap). */
function refreshSnapshot(state: ChildRecordsState): ChildRecordsState {
  if (state.phase === 'snapshot' || state.phase === 'backoff') return { ...state, refreshQueued: true };
  if (state.phase !== 'ready') return state;
  return { ...nextAttempt(state), phase: 'snapshot', snapshot: EMPTY_SNAPSHOT, buffer: [], bufferBytes: 0 };
}

/** Retry the snapshot after backoff while keeping the subscription (retention moved). */
const backoffSnapshot = (state: ChildRecordsState, retryAfterMs?: number): ChildRecordsState => ({
  ...nextAttempt(refuseWaiting(state)),
  phase: 'backoff',
  backoffNext: 'snapshot',
  backoffRetryAfterMs: retryAfterMs ?? null,
  failures: state.failures + 1,
  snapshot: EMPTY_SNAPSHOT,
});

function goDormant(state: ChildRecordsState, bindingId: string | null): ChildRecordsState {
  return {
    ...clearTransport(dropBinding(state)),
    phase: 'unsupported',
    bindingId,
    subscribable: false,
    supported: false,
    recheck: false,
  };
}

/** Read what a settled write or lookup leaves open. */
function followUp({ state, follow }: Settled): ChildRecordsState {
  if (follow === 'refresh') return refreshSnapshot(state);
  const bound = state.phase === 'ready' || state.phase === 'snapshot';
  return follow === 'rediscover' && bound ? discontinue(state, false) : state;
}

/** Change the child of `epoch`, current or last confirmed; anything else is left alone. */
function updateChild(
  state: ChildRecordsState,
  epoch: string,
  childId: string,
  change: (child: ChildRecord) => ChildRecord
): ChildRecordsState {
  const current = state.children[childId];
  if (current?.epoch === epoch) {
    const next = change(current);
    return next === current ? state : { ...state, children: { ...state.children, [childId]: next } };
  }
  const index = state.retired.findLastIndex((child) => child.id === childId && child.epoch === epoch);
  if (index < 0) return state;
  const next = change(state.retired[index]);
  if (next === state.retired[index]) return state;
  const retired = [...state.retired];
  retired[index] = next;
  return { ...state, retired };
}

const withChild = (state: ChildRecordsState, child: ChildRecord, conflict = false): ChildRecordsState => ({
  ...state,
  children: { ...state.children, [child.id]: child },
  conflicts: state.conflicts + (conflict ? 1 : 0),
});

/** Apply one relay notification in order, on a ready snapshot. */
function applyLiveFrame(state: ChildRecordsState, frame: RelayFrame): ChildRecordsState {
  if (frame.method === S3_METHODS.notice) {
    return { ...state, wake: armWake(state, parseNoticeWake(frame.payload) ?? null) ?? state.wake };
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
  side: NonNullable<ChildRecordsState['snapshot']['side']>,
  first: number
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
    wake: armWake(next, side.notice),
    children,
    conflicts: next.conflicts + conflicts,
    snapshot: EMPTY_SNAPSHOT,
    buffer: [],
    bufferBytes: 0,
  };
  const elsewhere = (question: ChildQuestion): boolean =>
    question.child !== null && question.child.epoch !== side.epoch;
  // A question asked before this snapshot was requested belongs to an epoch it has replaced.
  next = placeQuestions(retireQuestions(next, (question) => elsewhere(question) && question.seen <= first));
  next = fenceWaiting(next);
  // One asked after it may belong to an epoch this snapshot does not know yet.
  const newer = next.questions.some((question) => question.status !== 'settled' && elsewhere(question));
  const queued = next.refreshQueued || newer;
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

const both = (left: ChildMethods, right: ChildMethods): ChildMethods => ({
  steer: left.steer && right.steer,
  stop: left.stop && right.stop,
  notices: left.notices && right.notices,
  lookup: left.lookup && right.lookup,
});

const isStaleBinding = (reply: HostReply): boolean =>
  reply.kind === 'failure' && (reply.code === 'EXT_STALE_BINDING' || reply.code === 'EXT_NO_LIVE_TASK');

function onDiscovered(state: ChildRecordsState, tag: RequestTag, reply: HostReply): ChildRecordsState {
  const current = tag.kind === 'discover' && owns(state, tag) && tag.attempt === state.attempt;
  const answered = finish(state, tag);
  if (!current) return answered;
  // A binding that is in use stays as it is while it is checked, and afterwards if it is still the live one.
  const inUse = state.phase !== 'discovering';
  if (inUse && reply.kind === 'success' && parseDiscovery(reply.data)?.bindingId === state.bindingId) return answered;
  const settled = inUse ? { ...rediscover(answered), recheck: answered.recheck } : answered;
  if (reply.kind === 'failure') {
    if (isTransient(reply)) return discontinue(settled, false, reply.retryAfterMs);
    // The runtime came up after this request was sent, so ask again.
    if (settled.recheck) return rediscover(settled);
    if (reply.code === 'EXT_NO_LIVE_TASK') {
      // A live frame already proved a binding: this answer is only late.
      const proven = settled.probedBinding !== null && settled.probedBinding !== settled.bindingId;
      if (proven && settled.failures < MAX_LATE_DISCOVERIES) return discontinue(settled, false);
      // No task, no pending question.
      return goDormant(
        retireQuestions(settled, () => true),
        null
      );
    }
    // A denial or auth failure waits for a new binding.
    return goDormant(settled, null);
  }
  const discovery = parseDiscovery(reply.data);
  if (!discovery) return goDormant(settled, null);
  const { bindingId } = discovery;
  const replaced = settled.bindingId !== null && settled.bindingId !== bindingId;
  const base = retireQuestions(
    replaced ? dropBinding(settled) : settled,
    (question) => question.bindingId !== bindingId
  );
  if (!discovery.list || !discovery.events) return goDormant(base, bindingId);
  return requestQuestions({
    ...clearTransport(base),
    bindingId,
    subscribable: discovery.activity,
    supported: true,
    recheck: false,
    // The same binding can only lose operations; a new one needs a fresh open.
    methods: base.supported && base.bindingId === bindingId ? both(base.methods, discovery.methods) : discovery.methods,
    phase: discovery.activity ? 'subscribing' : 'snapshot',
  });
}

function onListed(state: ChildRecordsState, tag: RequestTag, reply: HostReply): ChildRecordsState {
  const current =
    tag.kind === 'list' &&
    owns(state, tag) &&
    tag.attempt === state.attempt &&
    tag.bindingId === state.bindingId &&
    state.phase === 'snapshot';
  const settled = finish(state, tag);
  if (!current) return settled;
  if (reply.kind === 'failure') {
    return isStaleBinding(reply) ? discontinue(settled, false) : backoffSnapshot(settled, reply.retryAfterMs);
  }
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
  // The first page fixes the snapshot, so its request says what the snapshot can know.
  const first = continuation ? settled.snapshot.first : tag.id;
  if (page.nextPage) return { ...settled, snapshot: { rows, page: page.nextPage, side, first } };
  return completeSnapshot(settled, rows, side, first);
}

function onEventsRead(state: ChildRecordsState, tag: RequestTag, reply: HostReply): ChildRecordsState {
  const current =
    tag.kind === 'events' &&
    owns(state, tag) &&
    tag.attempt === state.attempt &&
    tag.bindingId === state.bindingId &&
    tag.epoch === state.epoch &&
    state.phase === 'ready';
  // Every reply frees its call slot; only the key's current request may change the child.
  const settled = finish(state, tag);
  const known = tag.childId === undefined ? undefined : state.children[tag.childId];
  if (!current || !known || known.epoch !== tag.epoch || !known.live) return settled;
  if (reply.kind === 'failure') {
    if (isStaleBinding(reply)) return discontinue(settled, false);
    // Foreign, unknown or tombstoned IDs get no live records.
    if (reply.code === 'EXT_AGENT_ERROR' && reply.rpcCode === -33102) {
      return withChild(settled, { ...known, read: 'unavailable', live: false });
    }
    return withChild(settled, failedRead(known, reply));
  }
  const child: ChildRecord = { ...known, readFailures: 0, retryAfterMs: null };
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
  const read = { ...withChild(settled, applied.child), conflicts: settled.conflicts + applied.conflicts };
  const next = resolveOutcomes(read, child.id, true);
  switch (applied.outcome) {
    case 'gap':
      return refreshSnapshot(next);
    case 'retention':
      return backoffSnapshot(next);
    case 'invalid':
      return withChild(next, { ...next.children[child.id], read: 'ended' });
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
    return {
      ...state,
      acked: true,
      relaySeq,
      phase: 'snapshot',
      snapshot: EMPTY_SNAPSHOT,
      buffer: [],
      bufferBytes: 0,
      // The turn that kept the last wake waiting, or the notice turn, may have ended unseen.
      heldWake: null,
      noticeTurn: null,
    };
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

/** Another binding on a live frame means the task was replaced (or first appeared); probe it once. */
function probeBinding(state: ChildRecordsState, bound: string | undefined): ChildRecordsState {
  if (bound === undefined || bound === state.bindingId || bound === state.probedBinding) return state;
  switch (state.phase) {
    // The discovery in flight may have been answered before that task existed.
    case 'discovering':
      return { ...state, recheck: true, probedBinding: bound };
    case 'unsupported':
      return { ...rediscover(state), probedBinding: bound };
    // A list of the old binding may still arrive, and would show its children as current.
    case 'snapshot':
    case 'ready':
      return { ...discontinue(state, true), probedBinding: bound };
    default:
      return state;
  }
}

/** Host turn output, the only frames that can name a notice turn. */
const TURN_OUTPUT: ReadonlySet<unknown> = new Set(['content', 'thinking', 'acp_tool_call', 'acp_permission']);

function onStream(state: ChildRecordsState, data: unknown): ChildRecordsState {
  if (!isRecord(data) || data.conversation_id !== state.conversationId) return state;
  const turn = token(data.turn_id);
  if (data.type === 'finish' || data.type === 'error') return endTurn(state, turn);
  const bound = token(data.bindingId);
  let next = probeBinding(state, bound);
  // Only the parent's own prompts announce their start.
  if (turn && data.type === 'start') next = { ...next, seenTurn: turn };
  else if (turn && bound === next.bindingId && TURN_OUTPUT.has(data.type)) next = nameNoticeTurn(next, turn);
  if (data.type !== 'acp_permission') return onProjection(next, data);
  const asked = parseQuestionFrame(data);
  if (!asked) return next;
  next = onQuestion(next, asked, next.nextRequestId);
  const { child } = asked;
  // A child or epoch this view does not know yet: the snapshot has to catch up first.
  const known = !child || next.children[child.id]?.epoch === child.epoch;
  return known || next.phase !== 'ready' ? next : refreshSnapshot(next);
}

function onProjection(state: ChildRecordsState, data: unknown): ChildRecordsState {
  const projection = parseProjection(data);
  if (!projection || state.phase !== 'ready' || projection.epoch !== state.epoch) return state;
  const child = state.children[projection.id];
  if (!child || !child.live) return child ? state : refreshSnapshot(state);
  const applied = applyProjection(child, projection);
  return withChild(state, applied.child, applied.conflict);
}

export function reduceChildRecords(state: ChildRecordsState, action: ChildRecordsAction): ChildRecordsState {
  switch (action.type) {
    case 'requestStarted': {
      const { tag } = action;
      if (tag.attempt !== state.attempt) return state;
      // Relay calls count toward the binding's cap until they are answered; the other routes do not.
      const relayed = tag.kind !== 'discover' && tag.kind !== 'questions' && tag.kind !== 'answer';
      const next: ChildRecordsState = {
        ...state,
        started: { ...state.started, [tag.key]: tag.id },
        inFlight: relayed && tag.bindingId !== null ? { ...state.inFlight, [tag.id]: tag.bindingId } : state.inFlight,
        nextRequestId: Math.max(state.nextRequestId, tag.id + 1),
      };
      if (tag.kind === 'discover') return { ...next, recheck: false };
      if (tag.kind === 'write' || tag.kind === 'lookup') return onSent(next, tag);
      if (tag.kind === 'answer') return onAnswerSent(next, tag.questionId);
      return tag.kind === 'questions' ? onQuestionsRequested(next, tag.id) : next;
    }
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
    case 'stream':
      return onStream(state, action.data);
    case 'questionRemoved':
      return onQuestionRemoved(state, action.data);
    case 'questionsRead': {
      const next = onQuestionsRead(finish(state, action.tag), action.tag, action.reply);
      const foreign = next.questions.find(
        (question) => question.status !== 'settled' && question.bindingId !== next.bindingId
      );
      return probeBinding(next, foreign?.bindingId);
    }
    case 'questionsBackoffScheduled':
      return { ...state, questionsRead: { ...state.questionsRead, retryScheduled: true } };
    case 'questionsRetry':
      return state.questionsRead.retryScheduled
        ? { ...state, questionsRead: { ...state.questionsRead, retryScheduled: false, due: true } }
        : state;
    case 'checkQuestions':
      return requestQuestions(state);
    case 'answer':
      return onAnswer(state, action.questionId, action.optionId);
    case 'answered':
      return onAnswered(finish(state, action.tag), action.tag.questionId, action.reply);
    case 'write':
      return onWrite(state, action);
    case 'written':
      return followUp(onWritten(finish(state, action.tag), action.tag, action.reply));
    case 'lookup':
      return onLookup(state, action.requestId);
    case 'lookedUp':
      return followUp(onLookedUp(finish(state, action.tag), action.tag, action.reply));
    case 'dismissReceipt':
      return onDismiss(state, action.requestId);
    case 'parent':
      if (action.idle === state.parentIdle) return state;
      // Going idle is the end of the turn that kept a wake waiting.
      return { ...state, parentIdle: action.idle, heldWake: action.idle ? null : state.heldWake };
    case 'wakeNow':
      return state.heldWake === null ? state : { ...state, heldWake: null };
    case 'runtimeReady':
      if (state.phase === 'unsupported') return state.bindingId === null ? rediscover(state) : state;
      // No frame says that a restart replaced the binding, so it has to be asked for.
      return state.recheck ? state : { ...state, recheck: true };
    case 'expand':
      return updateChild(state, action.epoch, action.childId, (child) => {
        // Opening a failed child again is a retry.
        const reopen = action.open && child.live && child.read === 'failed';
        if (child.expanded === action.open && !reopen) return child;
        return { ...child, expanded: action.open, ...(reopen ? { read: 'open', readFailures: 0 } : {}) };
      });
    case 'retryRead':
      return updateChild(state, action.epoch, action.childId, (child) =>
        child.live && (child.read === 'failed' || child.read === 'ended')
          ? { ...child, read: 'open', readFailures: 0, retryScheduled: false }
          : child
      );
    case 'readBackoffScheduled':
      return updateChild(state, action.epoch, action.childId, (child) =>
        child.read === 'retrying' ? { ...child, retryScheduled: true } : child
      );
    case 'readRetry':
      return updateChild(state, action.epoch, action.childId, (child) =>
        child.read === 'retrying' && child.readFailures === action.failures
          ? { ...child, read: 'open', retryScheduled: false }
          : child
      );
    default:
      return state;
  }
}
