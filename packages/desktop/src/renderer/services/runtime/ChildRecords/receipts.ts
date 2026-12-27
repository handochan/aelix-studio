import type {
  ChildReceipt,
  ChildRecordsAction,
  ChildRecordsNeed,
  ChildRecordsState,
  ChildRefusalReason,
  ChildWriteKind,
  HostReply,
  RequestTag,
} from './types';
import { childState, isRecord, relayResult } from './wire';

const MAX_RECEIPTS = 64;
const MAX_USED_WAKES = 32;
/** ACP's safe codes for requests it refuses before the native handoff. */
const RPC_SCOPE_DENIED = -33102;
const RPC_INVALID_PARAMS = -32602;
const RPC_NO_METHOD = -32601;

type Failure = Extract<HostReply, { kind: 'failure' }>;

/** What a reply proves about one write. `unknown` never becomes a second send. */
type WriteOutcome =
  | { kind: 'accepted' }
  | { kind: 'refused'; reason: ChildRefusalReason }
  /** Wake only: nothing was admitted, and the same key stays good for a later turn end. */
  | { kind: 'held' }
  | { kind: 'unknown' };

/**
 * What the model has to read after a write settled: `refresh` the snapshot,
 * `rediscover` a binding that was replaced, or nothing.
 */
export type Follow = 'refresh' | 'rediscover' | null;
export type Settled = { state: ChildRecordsState; follow: Follow };

const UNKNOWN: WriteOutcome = { kind: 'unknown' };
const refused = (reason: ChildRefusalReason): WriteOutcome => ({ kind: 'refused', reason });

/** Typed refusals ACP answers before the native handoff. */
const REFUSALS: ReadonlyMap<string, ChildRefusalReason> = new Map([
  ['ended', 'ended'],
  ['stale-epoch', 'stale'],
  ['session-changing', 'changing'],
  ['dedup-capacity', 'busy'],
]);

/** The result of a write, read from its own reply or from the lookup that reports it. */
function resultOutcome(kind: ChildWriteKind, result: unknown): WriteOutcome {
  if (!isRecord(result)) return UNKNOWN;
  if (result.accepted === false) {
    const reason = typeof result.reason === 'string' ? result.reason : '';
    // The wake's turn lock and the receipt capacity are both checked before admission.
    if (kind === 'wake' && (reason === 'busy' || reason === 'dedup-capacity' || reason === 'session-changing')) {
      return { kind: 'held' };
    }
    return refused(REFUSALS.get(reason) ?? 'failed');
  }
  if (kind === 'steer') {
    if (result.outcome === 'queued') return { kind: 'accepted' };
    return result.outcome === 'not_sent' ? refused('notSent') : UNKNOWN;
  }
  // Native's observed state, possibly still `running`: only the child's own terminal record ends it.
  if (kind === 'stop') return childState(result.state) ? { kind: 'accepted' } : UNKNOWN;
  if (result.started === true || result.reason === 'nothing') return { kind: 'accepted' };
  if (result.started === false) return refused('kept');
  return result.stopReason === 'cancelled' ? refused('cancelled') : UNKNOWN;
}

/**
 * A failed POST proves that nothing was written only when the Host or ACP refused it
 * before the native handoff. A lost reply, a timeout and every server error prove nothing.
 */
function failureOutcome({ status, code, rpcCode }: Failure): WriteOutcome {
  switch (code) {
    case 'EXT_STALE_BINDING':
    case 'EXT_NO_LIVE_TASK':
    case 'EXT_UNAVAILABLE':
      return refused('stale');
    case 'EXT_METHOD_DENIED':
      return refused('unavailable');
    case 'EXT_RATE_LIMITED':
      return refused('busy');
    case 'EXT_OUTCOME_UNKNOWN':
      return UNKNOWN;
    case 'EXT_AGENT_ERROR':
      if (rpcCode === RPC_SCOPE_DENIED || rpcCode === RPC_NO_METHOD) return refused('unavailable');
      return rpcCode === RPC_INVALID_PARAMS ? refused('failed') : UNKNOWN;
    default:
      if (status === 429) return refused('busy');
      // Authentication, CSRF, size and shape are checked before the handoff; a bare 409 is not.
      return status >= 400 && status < 500 && status !== 408 && status !== 409 ? refused('failed') : UNKNOWN;
  }
}

const outcomeOf = (kind: ChildWriteKind, reply: HostReply): WriteOutcome =>
  reply.kind === 'success' ? resultOutcome(kind, relayResult(reply.data)) : failureOutcome(reply);

/** Whether a failure says the binding this write named is gone. */
const bindingGone = (reply: HostReply): boolean =>
  reply.kind === 'failure' &&
  (reply.code === 'EXT_STALE_BINDING' ||
    reply.code === 'EXT_NO_LIVE_TASK' ||
    reply.code === 'EXT_UNAVAILABLE' ||
    (reply.code === 'EXT_OUTCOME_UNKNOWN' && reply.status === 409));

const receiptOf = (state: ChildRecordsState, requestId: string | undefined): ChildReceipt | undefined =>
  state.receipts.find((receipt) => receipt.requestId === requestId);

const change = (state: ChildRecordsState, requestId: string, next: Partial<ChildReceipt>): ChildRecordsState => ({
  ...state,
  receipts: state.receipts.map((receipt) => (receipt.requestId === requestId ? { ...receipt, ...next } : receipt)),
});

const drop = (state: ChildRecordsState, requestId: string): ChildRecordsState => ({
  ...state,
  receipts: state.receipts.filter((receipt) => receipt.requestId !== requestId),
});

const isSettled = (receipt: ChildReceipt): boolean => receipt.status === 'accepted' || receipt.status === 'refused';

const sameTarget = (left: ChildReceipt, right: ChildReceipt): boolean =>
  left.kind === right.kind && left.child?.id === right.child?.id && left.child?.epoch === right.child?.epoch;

/** Record a write. A settled earlier receipt of the same kind and child gives way; an unknown one stays. */
function record(state: ChildRecordsState, receipt: ChildReceipt): ChildRecordsState {
  const kept = state.receipts.filter((earlier) => !(isSettled(earlier) && sameTarget(earlier, receipt)));
  while (kept.length >= MAX_RECEIPTS) {
    const settled = kept.findIndex(isSettled);
    kept.splice(Math.max(settled, 0), 1);
  }
  return { ...state, receipts: [...kept, receipt] };
}

/** Whether the current binding is in reach: ready, or only refreshing its snapshot. */
const inTouch = ({ phase }: ChildRecordsState): boolean => phase === 'ready' || phase === 'snapshot';

/**
 * Why a child cannot take this write now.
 * - `unavailable`: not offered, or the child has ended or is only a last confirmed record.
 * - `reconnecting`: the current binding is not confirmed. A routine snapshot refresh does not
 *   block: the write waits for it, and is refused if the child is gone afterwards.
 * - `starting`: native takes no line before the child's process is up.
 * - `stopping`: this view already asked it to stop.
 */
export type WriteBlock = 'unavailable' | 'reconnecting' | 'starting' | 'stopping';

export function writeBlock(
  state: ChildRecordsState,
  target: { epoch: string; childId: string },
  kind: 'steer' | 'stop'
): WriteBlock | null {
  const child = state.children[target.childId];
  if (!state.methods[kind] || !child?.live || child.epoch !== target.epoch) return 'unavailable';
  if (child.end !== null || (child.state !== 'starting' && child.state !== 'running')) return 'unavailable';
  if (!inTouch(state) || child.epoch !== state.epoch) return 'reconnecting';
  const stopping = state.receipts.some(
    ({ kind: write, status, child: named }) =>
      write === 'stop' &&
      named?.id === child.id &&
      named.epoch === child.epoch &&
      (status === 'waiting' || status === 'sent' || status === 'accepted')
  );
  if (stopping) return 'stopping';
  return kind === 'steer' && child.state === 'starting' ? 'starting' : null;
}

/** The user sent a line to a child or asked it to stop. A blocked write leaves no receipt. */
export function onWrite(
  state: ChildRecordsState,
  action: Extract<ChildRecordsAction, { type: 'write' }>
): ChildRecordsState {
  const { kind, requestId, epoch, childId, text } = action;
  if (writeBlock(state, action, kind) !== null || state.bindingId === null) return state;
  if (receiptOf(state, requestId) || (kind === 'steer' && !text?.trim())) return state;
  return record(state, {
    requestId,
    kind,
    bindingId: state.bindingId,
    child: { id: childId, epoch },
    text: kind === 'steer' ? (text ?? null) : null,
    status: 'waiting',
    reason: null,
    lookup: 'idle',
  });
}

const hasWake = (state: ChildRecordsState, ...statuses: ChildReceipt['status'][]): boolean =>
  state.receipts.some(
    ({ kind, status, bindingId }) => kind === 'wake' && statuses.includes(status) && bindingId === state.bindingId
  );

/** Whether the notice turn this view opened still runs: its reply is open, or its output has not ended. */
export const noticeRunning = (state: ChildRecordsState): boolean => state.noticeTurn !== null || hasWake(state, 'sent');

/**
 * Output of a turn nobody announced: with the parent idle it is the notice turn this view opened.
 * Knowing its ID lets the user stop it, also after its HTTP reply timed out.
 */
export function nameNoticeTurn(state: ChildRecordsState, turn: string): ChildRecordsState {
  if (state.noticeTurn !== null || !state.parentIdle || turn === state.seenTurn) return state;
  return hasWake(state, 'sent', 'unknown') ? { ...state, noticeTurn: turn } : state;
}

/**
 * A turn of the parent ended. ACP runs one at a time, so no notice turn is left and the lock
 * that kept a wake waiting is free. A notice turn's own end also proves a wake whose reply was lost.
 */
export function endTurn(state: ChildRecordsState, turn: string | undefined): ChildRecordsState {
  const next: ChildRecordsState = { ...state, heldWake: null, noticeTurn: null, seenTurn: turn ?? state.seenTurn };
  if (turn === undefined || turn !== state.noticeTurn) return next;
  const proven = state.receipts.find(
    ({ kind, status, bindingId }) => kind === 'wake' && status === 'unknown' && bindingId === state.bindingId
  );
  return proven ? drop(next, proven.requestId) : next;
}

/** The parent's wake key, unless it is held or used, or the parent is busy. */
function dueWake(state: ChildRecordsState): string | null {
  const { wake } = state;
  if (!state.methods.notices || !state.parentIdle || wake === null || noticeRunning(state)) return null;
  return wake === state.heldWake || state.usedWakes.includes(wake) ? null : wake;
}

/** Writes come before reads for a free call slot. Each one is offered once: starting it changes its status. */
export function receiptNeeds(
  state: ChildRecordsState,
  tagOf: (kind: RequestTag['kind'], key: string) => RequestTag,
  budget: number
): ChildRecordsNeed[] {
  const needs: ChildRecordsNeed[] = [];
  const ready = state.phase === 'ready';
  for (const receipt of state.receipts) {
    if (needs.length >= budget) return needs;
    if (receipt.bindingId !== state.bindingId) continue;
    const { requestId, kind, child, text } = receipt;
    if (receipt.lookup === 'due') {
      const tag = { ...tagOf('lookup', 'lookup:' + requestId), requestId };
      needs.push({ kind: 'lookup', tag, payload: { requestId } });
    }
    if (receipt.status !== 'waiting' || !ready || !child || child.epoch !== state.epoch) continue;
    const tag = { ...tagOf('write', 'write:' + requestId), epoch: child.epoch, childId: child.id, requestId };
    const line = kind === 'steer' ? { text: text ?? '', mode: 'steer' } : {};
    needs.push({
      kind: 'write',
      tag,
      write: kind,
      payload: { epoch: child.epoch, childId: child.id, ...line, requestId },
    });
  }
  const key = ready && needs.length < budget ? dueWake(state) : null;
  if (key !== null) {
    const tag = { ...tagOf('write', 'write:' + key), requestId: key };
    needs.push({ kind: 'write', tag, write: 'wake', payload: { requestId: key } });
  }
  return needs;
}

/** The transport took the write or the lookup. From here on the write is never sent again. */
export function onSent(state: ChildRecordsState, tag: RequestTag): ChildRecordsState {
  const { requestId } = tag;
  if (requestId === undefined) return state;
  if (tag.kind === 'lookup') return change(state, requestId, { lookup: 'checking' });
  if (receiptOf(state, requestId)) return change(state, requestId, { status: 'sent', text: null });
  // A wake has no receipt until it is sent: the key alone is its intent.
  const wake: ChildReceipt = {
    requestId,
    kind: 'wake',
    bindingId: tag.bindingId ?? '',
    child: null,
    text: null,
    status: 'sent',
    reason: null,
    lookup: 'idle',
  };
  return { ...record(state, wake), noticeTurn: null };
}

/** A used key is never sent again, even if an older snapshot still names it. */
const spendWake = (state: ChildRecordsState, key: string): ChildRecordsState => ({
  ...state,
  usedWakes: [...state.usedWakes.filter((used) => used !== key), key].slice(-MAX_USED_WAKES),
  wake: state.wake === key ? null : state.wake,
});

/** Take a wake key from a snapshot or a notice, unless this view already used it. */
export const armWake = (state: ChildRecordsState, key: string | null): string | null =>
  key !== null && state.usedWakes.includes(key) ? null : key;

function settleWake(state: ChildRecordsState, key: string, outcome: WriteOutcome): Settled {
  // Not admitted: no receipt exists, and the key waits for the parent's next turn end.
  if (outcome.kind === 'held' || (outcome.kind === 'refused' && outcome.reason === 'busy')) {
    return { state: { ...drop(state, key), heldWake: key }, follow: null };
  }
  // The turn can outlive a lost reply: keep its name until its own end is seen.
  if (outcome.kind === 'unknown') {
    return { state: change(spendWake(state, key), key, { status: 'unknown' }), follow: 'refresh' };
  }
  const used: ChildRecordsState = { ...spendWake(state, key), noticeTurn: null };
  // Only results that stay behind need words; the rest shows as the notice turn's own output.
  const said = outcome.kind === 'refused' && (outcome.reason === 'kept' || outcome.reason === 'cancelled');
  return {
    state: said ? change(used, key, { status: 'refused', reason: outcome.reason }) : drop(used, key),
    follow: 'refresh',
  };
}

/** Whether the child may not be what this view shows. A full queue or a refused request says nothing about it. */
const looksStale = (outcome: WriteOutcome): boolean =>
  outcome.kind === 'unknown' ||
  (outcome.kind === 'refused' && outcome.reason !== 'busy' && outcome.reason !== 'failed');

/** A write's own reply. It settles that receipt only: a new epoch's child with the same ID is not touched. */
export function onWritten(state: ChildRecordsState, tag: RequestTag, reply: HostReply): Settled {
  const receipt = receiptOf(state, tag.requestId);
  if (!receipt || receipt.status !== 'sent') return { state, follow: null };
  const { kind, requestId } = receipt;
  const outcome = outcomeOf(kind, reply);
  // A binding that is already replaced has nothing left to read or withdraw here.
  const current = receipt.bindingId === state.bindingId;
  const denied = reply.kind === 'failure' && reply.code === 'EXT_METHOD_DENIED';
  const method = kind === 'wake' ? 'notices' : kind;
  // A withdrawn operation disappears at once; a new one needs a new binding.
  const base = current && denied ? { ...state, methods: { ...state.methods, [method]: false } } : state;
  const settled: Settled =
    kind === 'wake'
      ? settleWake(base, requestId, outcome)
      : {
          state: change(base, requestId, {
            status: outcome.kind === 'held' ? 'unknown' : outcome.kind,
            reason: outcome.kind === 'refused' ? outcome.reason : null,
          }),
          follow: looksStale(outcome) ? 'refresh' : null,
        };
  if (!current) return { state: settled.state, follow: null };
  return bindingGone(reply) ? { state: settled.state, follow: 'rediscover' } : settled;
}

/** Whether the original runtime can still say what became of this write. */
export const canLookUp = (state: ChildRecordsState, receipt: ChildReceipt): boolean =>
  receipt.status === 'unknown' && receipt.bindingId === state.bindingId && state.methods.lookup;

export function onLookup(state: ChildRecordsState, requestId: string): ChildRecordsState {
  const receipt = receiptOf(state, requestId);
  if (!receipt || !canLookUp(state, receipt)) return state;
  return receipt.lookup === 'due' || receipt.lookup === 'checking'
    ? state
    : change(state, requestId, { lookup: 'due' });
}

/** The lookup's answer. It can only settle the original receipt; it never sends or applies anything. */
export function onLookedUp(state: ChildRecordsState, tag: RequestTag, reply: HostReply): Settled {
  const receipt = receiptOf(state, tag.requestId);
  if (!receipt || receipt.lookup !== 'checking') return { state, follow: null };
  const { requestId, kind } = receipt;
  const say = (lookup: ChildReceipt['lookup']): ChildRecordsState => change(state, requestId, { lookup });
  if (reply.kind === 'failure') {
    const current = receipt.bindingId === state.bindingId;
    return bindingGone(reply)
      ? { state: say('unconfirmed'), follow: current ? 'rediscover' : null }
      : { state: say('failed'), follow: null };
  }
  const found = relayResult(reply.data);
  if (!isRecord(found)) return { state: say('failed'), follow: null };
  if (found.status === 'pending') return { state: say('pending'), follow: null };
  if (found.status !== 'completed') return { state: say('unconfirmed'), follow: null };
  const outcome =
    typeof found.rpcCode === 'number'
      ? failureOutcome({ kind: 'failure', status: 422, code: 'EXT_AGENT_ERROR', rpcCode: found.rpcCode })
      : resultOutcome(kind, found.result);
  if (outcome.kind === 'unknown' || outcome.kind === 'held') return { state: say('unconfirmed'), follow: null };
  if (kind === 'wake') return settleWake(change(state, requestId, { lookup: 'idle' }), requestId, outcome);
  const reason = outcome.kind === 'refused' ? outcome.reason : null;
  return { state: change(state, requestId, { status: outcome.kind, reason, lookup: 'idle' }), follow: null };
}

/** Hide a receipt the user has read. A write that is still on its way keeps its receipt. */
export function onDismiss(state: ChildRecordsState, requestId: string): ChildRecordsState {
  const receipt = receiptOf(state, requestId);
  return receipt && receipt.status !== 'waiting' && receipt.status !== 'sent' ? drop(state, requestId) : state;
}

/**
 * Refuse the writes that were never sent and that `refusal` gives a reason for. ACP says
 * `changing` before it is known what the change does to the child, so that reason can still
 * be replaced.
 */
function refuseUnsent(
  state: ChildRecordsState,
  refusal: (receipt: ChildReceipt) => ChildRefusalReason | null
): ChildRecordsState {
  let changed = false;
  const receipts = state.receipts.map((receipt): ChildReceipt => {
    const undecided = receipt.status === 'waiting' || receipt.reason === 'changing';
    const reason = undecided ? refusal(receipt) : null;
    if (reason === null) return receipt;
    changed = true;
    return { ...receipt, status: 'refused', reason, text: null };
  });
  return changed ? { ...state, receipts } : state;
}

/** The connection or binding is lost: a write that was never sent must not reach whatever comes next. */
export const refuseWaiting = (state: ChildRecordsState): ChildRecordsState =>
  refuseUnsent(state, ({ status }) => (status === 'waiting' ? 'interrupted' : null));

/** A fresh snapshot: a write waits on, or can be tried again, only for the same running child of the same epoch. */
export const fenceWaiting = (state: ChildRecordsState): ChildRecordsState =>
  refuseUnsent(state, ({ child: named }) => {
    const child = named ? state.children[named.id] : undefined;
    if (!child?.live || child.epoch !== named?.epoch) return 'stale';
    return child.end === null ? null : 'ended';
  });
