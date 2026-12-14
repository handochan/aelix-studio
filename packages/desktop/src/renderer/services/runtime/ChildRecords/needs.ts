import { nextAfterSeq } from './records';
import type { ChildRecord, ChildRecordsNeed, ChildRecordsState, RequestTag } from './types';

/** Concurrent relay calls per binding (contract limit). */
export const MAX_CONCURRENT_CALLS = 4;

const tagOf = (state: ChildRecordsState, kind: RequestTag['kind'], key: string): RequestTag => ({
  key,
  kind,
  attempt: state.attempt,
  bindingId: state.bindingId,
  epoch: state.epoch,
});

/** Whether the child has records to read now. */
export const wantsRead = (child: ChildRecord): boolean =>
  child.live && child.read === 'open' && (child.recovering || child.knownSeq > child.cursor);

/**
 * What the transport should do next, highest priority first. Each need disappears
 * once its starting action (`requestStarted`, `subscribeSent`, `released`,
 * `backoffScheduled`) is dispatched, so a driver can loop until none is left.
 */
export function selectChildRecordsNeeds(state: ChildRecordsState): ChildRecordsNeed[] {
  const needs: ChildRecordsNeed[] = [];
  if (state.release) needs.push({ kind: 'release', bindingId: state.release });
  switch (state.phase) {
    case 'discovering':
      if (!state.started.discover) needs.push({ kind: 'discover', tag: tagOf(state, 'discover', 'discover') });
      return needs;
    case 'subscribing':
      if (!state.subscribeSent && state.bindingId && !state.release) {
        needs.push({ kind: 'subscribe', bindingId: state.bindingId, attempt: state.attempt });
      }
      return needs;
    case 'snapshot': {
      if (state.started.list) return needs;
      const { page, side } = state.snapshot;
      const tag = { ...tagOf(state, 'list', 'list'), ...(page ? { page } : {}) };
      needs.push({ kind: 'list', tag, payload: page && side ? { epoch: side.epoch, page } : {} });
      return needs;
    }
    case 'backoff':
      if (!state.backoffScheduled) needs.push({ kind: 'backoff', attempt: state.attempt, failures: state.failures });
      return needs;
    case 'ready': {
      let budget = MAX_CONCURRENT_CALLS - Object.keys(state.started).length;
      for (const child of Object.values(state.children)) {
        if (budget <= 0) break;
        const key = 'events:' + child.id;
        if (state.started[key] || !wantsRead(child)) continue;
        const afterSeq = nextAfterSeq(child);
        const tag: RequestTag = {
          ...tagOf(state, 'events', key),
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
