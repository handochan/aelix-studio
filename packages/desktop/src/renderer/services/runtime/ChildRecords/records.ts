import type {
  ChildEnd,
  ChildEvent,
  ChildEventsPage,
  ChildHint,
  ChildIdentity,
  ChildListRow,
  ChildRecord,
  ChildState,
} from './types';
import type { Projection } from './wire';

/** Records kept per child in memory; older ones are dropped and flagged. */
export const MAX_KEPT_EVENTS = 512;

/** ACP's card for a child launched without a parent tool call. */
export const childCardId = (id: string, parentToolCallId: string | null): string =>
  parentToolCallId ?? 'aelix-child:' + id;

export function createChild(row: ChildListRow, epoch: string): ChildRecord {
  return {
    id: row.id,
    epoch,
    cardId: childCardId(row.id, row.parentToolCallId),
    parentToolCallId: row.parentToolCallId,
    profile: row.profile,
    state: row.state,
    end: row.end,
    wrappingUp: false,
    identitySeq: row.seq,
    knownSeq: row.seq,
    lowSeq: row.lowSeq,
    cursor: 0,
    events: [],
    gaps: [],
    recovering: false,
    trimmed: false,
    read: 'open',
    live: true,
    expanded: false,
    probing: false,
    readFailures: 0,
    retryScheduled: false,
    retryAfterMs: null,
  };
}

const sameEvent = (left: ChildEvent, right: ChildEvent): boolean => JSON.stringify(left) === JSON.stringify(right);

function eventAt(child: ChildRecord, seq: number): ChildEvent | undefined {
  for (let index = child.events.length - 1; index >= 0; index -= 1) {
    const event = child.events[index];
    if (event.seq === seq) return event;
    if (event.seq < seq) return undefined;
  }
  return undefined;
}

type Published = { identity: ChildIdentity; seq: number };

/**
 * The identity published by the last `state` frame at or before `seq`, known only
 * when every frame from that state frame through `seq` was observed.
 */
export function identityAt(child: ChildRecord, seq: number): Published | undefined {
  let index = child.events.length - 1;
  while (index >= 0 && child.events[index].seq > seq) index -= 1;
  if (index < 0 || child.events[index].seq !== seq) return undefined;
  for (; index >= 0; index -= 1) {
    const event = child.events[index];
    if (event.kind === 'state') return { identity: event.identity, seq: event.seq };
    if (index === 0 || child.events[index - 1].seq !== event.seq - 1) return undefined;
  }
  return undefined;
}

type Claim = {
  seq: number;
  state: ChildState;
  end: ChildEnd;
  profile?: string | null;
  parentToolCallId?: string | null;
};

const contradicts = (claim: Claim, identity: ChildIdentity): boolean =>
  claim.state !== identity.state ||
  claim.end !== identity.end ||
  (claim.profile !== undefined && claim.profile !== identity.profile) ||
  (claim.parentToolCallId !== undefined && claim.parentToolCallId !== identity.parentToolCallId);

type Applied = { child: ChildRecord; conflict: boolean };

/** Apply a row or hint: it carries the identity published by its seq. */
function applyClaim(child: ChildRecord, claim: Claim): Applied {
  const published = identityAt(child, claim.seq);
  if (published && contradicts(claim, published.identity)) return { child, conflict: true };
  if (claim.seq === child.identitySeq && (claim.state !== child.state || claim.end !== child.end)) {
    return { child, conflict: true };
  }
  const newer = claim.seq > child.identitySeq;
  const announced = claim.seq > child.knownSeq;
  return {
    conflict: false,
    child: {
      ...child,
      ...(newer ? { state: claim.state, end: claim.end, identitySeq: claim.seq } : {}),
      ...(newer && claim.profile !== undefined ? { profile: claim.profile } : {}),
      knownSeq: Math.max(child.knownSeq, claim.seq),
      // A newer announcement reopens reads that ended on an earlier attempt.
      read: announced && child.read === 'ended' ? 'open' : child.read,
    },
  };
}

export function applyRow(child: ChildRecord, row: ChildListRow): Applied {
  if (row.parentToolCallId !== child.parentToolCallId) return { child, conflict: true };
  const applied = applyClaim(child, row);
  return applied.conflict ? applied : { ...applied, child: { ...applied.child, lowSeq: row.lowSeq } };
}

export const applyHint = (child: ChildRecord, hint: ChildHint): Applied => applyClaim(child, hint);

/** A projection names the kind of the frame at its seq; one frame per `(epoch, id, seq)`. */
export function applyProjection(child: ChildRecord, projection: Projection): Applied {
  const retained = eventAt(child, projection.seq);
  if (retained && retained.kind !== projection.kind) return { child, conflict: true };
  if (projection.seq <= child.knownSeq) return { child, conflict: false };
  return {
    conflict: false,
    child: { ...child, knownSeq: projection.seq, read: child.read === 'ended' ? 'open' : child.read },
  };
}

/**
 * - `more`: a further page is due from the new cursor.
 * - `idle`: caught up; reads resume when a newer seq is announced.
 * - `ended`: no progress (empty, nonadvancing or unrecoverable page); last confirmed.
 * - `gap`: the ring moved past the cursor; refresh the list and read from `lowSeq - 1`.
 * - `retention`: the ring moved again during that recovery; refresh after backoff.
 * - `invalid`: the page broke the contract; last confirmed.
 */
export type PageOutcome = 'more' | 'idle' | 'ended' | 'gap' | 'retention' | 'invalid';

/** The read position for the child's next page; `undefined` reads from the start. */
export const nextAfterSeq = (child: ChildRecord): number | undefined =>
  child.recovering ? Math.max(child.lowSeq - 1, child.cursor) : child.cursor > 0 ? child.cursor : undefined;

function settleIdentity(child: ChildRecord): { child: ChildRecord; conflict: boolean } {
  let lastState: Extract<ChildEvent, { kind: 'state' }> | undefined;
  let wrapping: boolean | undefined;
  for (let index = child.events.length - 1; index >= 0 && (!lastState || wrapping === undefined); index -= 1) {
    const event = child.events[index];
    if (event.kind === 'state') {
      lastState ??= event;
      wrapping ??= event.wrappingUp;
    } else if (event.kind === 'wrapUp') {
      wrapping ??= event.requested;
    }
  }
  const next = wrapping === undefined ? child : { ...child, wrappingUp: wrapping };
  if (lastState && lastState.seq >= next.identitySeq) {
    const { state, end, profile } = lastState.identity;
    return { child: { ...next, state, end, profile, identitySeq: lastState.seq }, conflict: false };
  }
  // A row or hint set the newer identity: once its seq is fully observed, the frames decide.
  const published = identityAt(next, next.identitySeq);
  if (published && (published.identity.state !== next.state || published.identity.end !== next.end)) {
    const { state, end, profile } = published.identity;
    return { child: { ...next, state, end, profile }, conflict: true };
  }
  return { child: next, conflict: false };
}

/** Apply one events page read after `afterSeq` (`undefined`: from the start). */
export function applyPage(
  child: ChildRecord,
  page: ChildEventsPage,
  afterSeq: number | undefined
): { child: ChildRecord; outcome: PageOutcome; conflicts: number } {
  const knownSeq = Math.max(child.knownSeq, page.nextSeq - 1);
  if (page.gap) {
    // The provisional gap page is discarded; only the ring bounds are kept.
    return {
      child: { ...child, recovering: true, lowSeq: page.lowSeq, knownSeq },
      outcome: child.recovering ? 'retention' : 'gap',
      conflicts: 0,
    };
  }
  const first = page.events[0];
  if (first && afterSeq !== undefined && first.seq !== afterSeq + 1) return { child, outcome: 'invalid', conflicts: 0 };
  let conflicts = 0;
  const fresh: ChildEvent[] = [];
  for (const event of page.events) {
    if (event.seq > child.cursor) {
      fresh.push(event);
      continue;
    }
    const retained = eventAt(child, event.seq);
    if (retained && !sameEvent(retained, event)) conflicts += 1;
  }
  let next: ChildRecord = { ...child, knownSeq, lowSeq: page.lowSeq };
  if (fresh.length > 0) {
    const missingFrom = child.cursor + 1;
    const missingThrough = fresh[0].seq - 1;
    const gaps =
      missingThrough >= missingFrom ? [...child.gaps, { from: missingFrom, through: missingThrough }] : child.gaps;
    const events = [...child.events, ...fresh];
    const overflow = Math.max(0, events.length - MAX_KEPT_EVENTS);
    next = {
      ...next,
      events: overflow > 0 ? events.slice(overflow) : events,
      trimmed: child.trimmed || overflow > 0,
      gaps,
      cursor: fresh[fresh.length - 1].seq,
      recovering: false,
    };
  }
  const settled = settleIdentity(next);
  conflicts += settled.conflict ? 1 : 0;
  next = settled.child;
  if (fresh.length === 0) {
    const stalled = page.hasMore || next.recovering || next.knownSeq > next.cursor;
    return { child: stalled ? { ...next, read: 'ended' } : next, outcome: stalled ? 'ended' : 'idle', conflicts };
  }
  return { child: next, outcome: page.hasMore ? 'more' : 'idle', conflicts };
}
