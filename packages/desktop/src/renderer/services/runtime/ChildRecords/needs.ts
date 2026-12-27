import { questionNeeds } from './questions';
import { receiptNeeds } from './receipts';
import { nextAfterSeq } from './records';
import type { ChildRecord, ChildRecordsNeed, ChildRecordsState, RequestTag } from './types';

/** Concurrent relay calls per binding (contract limit), counted across attempts. */
export const MAX_CONCURRENT_CALLS = 4;

/** Whether the user opened the child, or one of its closed questions still needs its outcome, and it has records to read now. */
export const wantsRead = (child: ChildRecord): boolean =>
  child.live &&
  (child.expanded || child.probing) &&
  child.read === 'open' &&
  (child.recovering || child.knownSeq > child.cursor);

/** Relay calls of the current binding still waiting for a reply, whatever their attempt. */
export const callsInFlight = (state: ChildRecordsState): number =>
  Object.values(state.inFlight).filter((bindingId) => bindingId === state.bindingId).length;

/**
 * What the transport should do next, highest priority first: the user's answers and
 * writes come before reads. Each need disappears once its starting action
 * (`requestStarted`, `subscribeSent`, `released`, `backoffScheduled`,
 * `readBackoffScheduled`, `questionsBackoffScheduled`) is dispatched, so a driver can
 * loop until none is left.
 */
export function selectChildRecordsNeeds(state: ChildRecordsState): ChildRecordsNeed[] {
  const needs: ChildRecordsNeed[] = [];
  // Every request need gets its own ID, so several can be issued from one selection.
  let nextId = state.nextRequestId;
  const tagOf = (kind: RequestTag['kind'], key: string): RequestTag => ({
    id: nextId++,
    key,
    kind,
    attempt: state.attempt,
    bindingId: state.bindingId,
    epoch: state.epoch,
  });
  if (state.release) needs.push({ kind: 'release', bindingId: state.release });
  // A dead binding cannot be subscribed to, so only one that was is checked.
  const inUse = state.phase === 'snapshot' || state.phase === 'ready';
  if (inUse && state.recheck && !state.started.discover) {
    needs.push({ kind: 'discover', tag: tagOf('discover', 'discover') });
  }
  for (const child of Object.values(state.children)) {
    if (child.live && child.read === 'retrying' && !child.retryScheduled) {
      needs.push({
        kind: 'readBackoff',
        epoch: child.epoch,
        childId: child.id,
        failures: child.readFailures,
        retryAfterMs: child.retryAfterMs,
      });
    }
  }
  needs.push(...questionNeeds(state, tagOf));
  let budget = MAX_CONCURRENT_CALLS - callsInFlight(state);
  const writes = receiptNeeds(state, tagOf, budget);
  needs.push(...writes);
  budget -= writes.length;
  switch (state.phase) {
    case 'discovering':
      if (!state.started.discover) needs.push({ kind: 'discover', tag: tagOf('discover', 'discover') });
      return needs;
    case 'subscribing':
      if (!state.subscribeSent && state.bindingId && !state.release) {
        needs.push({ kind: 'subscribe', bindingId: state.bindingId, attempt: state.attempt });
      }
      return needs;
    case 'snapshot': {
      if (state.started.list || budget <= 0) return needs;
      const { page, side } = state.snapshot;
      const tag = { ...tagOf('list', 'list'), ...(page ? { page } : {}) };
      needs.push({ kind: 'list', tag, payload: page && side ? { epoch: side.epoch, page } : {} });
      return needs;
    }
    case 'backoff':
      if (!state.backoffScheduled) {
        const { attempt, failures, backoffRetryAfterMs: retryAfterMs } = state;
        needs.push({ kind: 'backoff', attempt, failures, retryAfterMs });
      }
      return needs;
    case 'ready': {
      for (const child of Object.values(state.children)) {
        if (budget <= 0) break;
        const key = 'events:' + child.id;
        if (state.started[key] || !wantsRead(child)) continue;
        const afterSeq = nextAfterSeq(child);
        const tag: RequestTag = {
          ...tagOf('events', key),
          epoch: child.epoch,
          childId: child.id,
          ...(afterSeq === undefined ? {} : { afterSeq }),
        };
        needs.push({
          kind: 'events',
          tag,
          payload: { epoch: child.epoch, childId: child.id, ...(afterSeq === undefined ? {} : { afterSeq }) },
        });
        budget -= 1;
      }
      return needs;
    }
    default:
      return needs;
  }
}
