import type {
  ChildEnd,
  ChildEvent,
  ChildEventsPage,
  ChildHint,
  ChildIdentity,
  ChildListPage,
  ChildListRow,
  ChildMethods,
  ChildRefusal,
  ChildState,
} from './types';

export const S3_METHODS = {
  list: '_aelix/session/children/list',
  events: '_aelix/session/children/events',
  steer: '_aelix/session/children/steer',
  stop: '_aelix/session/children/stop',
  /** The parent's notice turn, by wake key. */
  wake: '_aelix/session/children/notices',
  lookup: '_aelix/session/requests/lookup',
  activity: '_aelix/session/children/activity',
  notice: '_aelix/session/children/notice',
} as const;

/** Realtime event names of the H2 relay subscription. */
export const S3_EVENTS = {
  subscribe: 'conversation.subscribeAcpExtensions',
  unsubscribe: 'conversation.unsubscribeAcpExtensions',
  ack: 'conversation.acpExtensionsSubscribed',
  frame: 'conversation.acpExtension',
  error: 'conversation.acpExtensionError',
} as const;

const STATES: ReadonlySet<string> = new Set(['starting', 'running', 'done', 'error', 'stopped']);
const ENDS: ReadonlySet<string> = new Set(['completed', 'wrapped_up', 'stopped', 'cancelled', 'failed']);
/** Native bounds (child_events.py): names/arguments 120, text 512, stuck marks 32. */
const NAME_CHARS = 120;
const TEXT_CHARS = 512;
const STUCK_CHARS = 32;
const OPAQUE_CHARS = 4096;
const MAX_ROWS = 1024;
const MAX_EVENTS = 1024;
const WAKE_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** An opaque worker-issued token (binding, epoch, child, call or page). */
export const token = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[\x21-\x7e]{1,256}$/.test(value) ? value : undefined;

/** An ID that is only compared and sent back, such as a tool call's. The provider chose it, so it can be long. */
export const opaque = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= OPAQUE_CHARS ? value : undefined;

const seqOf = (value: unknown, min: number): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min ? value : undefined;

/** Control-strip and bound display text the way native already does: by code point, never splitting a pair. */
export function text(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  let bounded = '';
  let count = 0;
  for (const point of value) {
    if (count === limit) break;
    bounded += point;
    count += 1;
  }
  return bounded.replace(/\p{Cc}/gu, ' ').trim();
}

const nullableToken = (value: unknown): string | null | undefined => (value === null ? null : token(value));
const nullableText = (value: unknown, limit: number): string | null | undefined =>
  value === null ? null : typeof value === 'string' ? text(value, limit) || null : undefined;

export const childState = (value: unknown): ChildState | undefined =>
  typeof value === 'string' && STATES.has(value) ? (value as ChildState) : undefined;

/** `undefined` for unknown vocabulary; `null` is the open (non-terminal) end. */
export const childEnd = (value: unknown): ChildEnd | undefined =>
  value === null || value === undefined
    ? null
    : typeof value === 'string' && ENDS.has(value)
      ? (value as ChildEnd)
      : undefined;

export const isWakeKey = (value: unknown): value is string => typeof value === 'string' && WAKE_KEY.test(value);

export const NO_METHODS: ChildMethods = Object.freeze({ steer: false, stop: false, notices: false, lookup: false });

export type Discovery = {
  bindingId: string;
  list: boolean;
  events: boolean;
  activity: boolean;
  /** Individual operations; each needs its own advertisement. */
  methods: ChildMethods;
};

/** Protected discovery `{version:1, bindingId, requests, notifications}`. */
export function parseDiscovery(value: unknown): Discovery | undefined {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.requests)) return undefined;
  const notifications = value.notifications === undefined ? [] : value.notifications;
  const bindingId = token(value.bindingId);
  if (!bindingId || !Array.isArray(notifications)) return undefined;
  const requests = new Set(value.requests.filter((name): name is string => typeof name === 'string'));
  const notices = new Set(notifications.filter((name): name is string => typeof name === 'string'));
  return {
    bindingId,
    list: requests.has(S3_METHODS.list),
    events: requests.has(S3_METHODS.events),
    activity: notices.has(S3_METHODS.activity),
    methods: {
      steer: requests.has(S3_METHODS.steer),
      stop: requests.has(S3_METHODS.stop),
      // The notice and its wake are one pair; half of it is no offer.
      notices: requests.has(S3_METHODS.wake) && notices.has(S3_METHODS.notice),
      lookup: requests.has(S3_METHODS.lookup),
    },
  };
}

/** The relay POST result, or a typed refusal. */
export function relayResult(data: unknown): unknown {
  return isRecord(data) && 'result' in data ? data.result : undefined;
}

export function parseRefusal(data: unknown): ChildRefusal | undefined {
  const result = relayResult(data);
  if (!isRecord(result) || result.accepted !== false) return undefined;
  return { refused: typeof result.reason === 'string' ? result.reason : 'unknown' };
}

function listRow(value: unknown): ChildListRow | undefined {
  if (!isRecord(value)) return undefined;
  const id = token(value.id);
  // The card's own ID, as ACP sent it.
  const parentToolCallId = value.parentToolCallId === null ? null : opaque(value.parentToolCallId);
  const profile = value.profile === undefined ? null : nullableText(value.profile, NAME_CHARS);
  const state = childState(value.state);
  const end = childEnd(value.end);
  const seq = seqOf(value.seq, 1);
  const lowSeq = seqOf(value.lowSeq, 1);
  if (!id || parentToolCallId === undefined || profile === undefined || !state || end === undefined) return undefined;
  if (seq === undefined || lowSeq === undefined) return undefined;
  return { id, parentToolCallId, profile, state, end, seq, lowSeq };
}

/** One `children/list` page; any unknown vocabulary rejects the page. */
export function parseListPage(data: unknown): ChildListPage | undefined {
  const result = relayResult(data);
  if (!isRecord(result) || !Array.isArray(result.children) || result.children.length > MAX_ROWS) return undefined;
  const epoch = token(result.epoch);
  const nextPage = result.nextPage === null || result.nextPage === undefined ? null : token(result.nextPage);
  if (!epoch || nextPage === undefined || typeof result.childApprovals !== 'boolean') return undefined;
  const rawNotice = result.notice === null || result.notice === undefined ? null : result.notice;
  const requestId = isRecord(rawNotice) ? rawNotice.requestId : undefined;
  const notice = rawNotice === null ? null : isWakeKey(requestId) ? requestId : undefined;
  if (notice === undefined) return undefined;
  const children: ChildListRow[] = [];
  const ids = new Set<string>();
  for (const entry of result.children) {
    const row = listRow(entry);
    if (!row || ids.has(row.id)) return undefined;
    ids.add(row.id);
    children.push(row);
  }
  return {
    epoch,
    children,
    nextPage,
    childApprovals: result.childApprovals,
    notice,
  };
}

/**
 * What a `state` record published. It also names the parent call, but as native does, which can
 * be a hash: only the list row says which card a child belongs to.
 */
function identity(data: Record<string, unknown>): ChildIdentity | undefined {
  const state = childState(data.state);
  const end = childEnd(data.end);
  const profile = data.profile === undefined ? null : nullableText(data.profile, NAME_CHARS);
  const sessionId = data.sessionId === undefined ? null : nullableToken(data.sessionId);
  const jobId = data.jobId === undefined ? null : nullableToken(data.jobId);
  if (!state || end === undefined || profile === undefined) return undefined;
  if (sessionId === undefined || jobId === undefined || typeof data.background !== 'boolean') return undefined;
  return { state, end, profile, sessionId, jobId, background: data.background };
}

/** One `{event, data}` record of child `childId` in `epoch`; `undefined` rejects the page. */
export function parseEvent(value: unknown, epoch: string, childId: string): ChildEvent | undefined {
  if (!isRecord(value) || typeof value.event !== 'string' || !isRecord(value.data)) return undefined;
  const data = value.data;
  const seq = seqOf(data.seq, 1);
  if (seq === undefined || data.id !== childId || data.epoch !== epoch) return undefined;
  switch (value.event) {
    case 'state': {
      const published = identity(data);
      return published && typeof data.wrappingUp === 'boolean'
        ? { kind: 'state', seq, identity: published, wrappingUp: data.wrappingUp }
        : undefined;
    }
    case 'text': {
      const body = text(data.text, TEXT_CHARS);
      return body === undefined ? undefined : { kind: 'text', seq, text: body };
    }
    case 'tool_start': {
      const callId = opaque(data.callId);
      const name = text(data.name, NAME_CHARS);
      const args = data.args === undefined ? '' : text(data.args, NAME_CHARS);
      return callId && name !== undefined && args !== undefined
        ? { kind: 'toolStart', seq, callId, name, args }
        : undefined;
    }
    case 'tool_end': {
      const callId = opaque(data.callId);
      const status = text(data.status, NAME_CHARS);
      return callId && status !== undefined ? { kind: 'toolEnd', seq, callId, status } : undefined;
    }
    case 'wrap_up':
      return typeof data.requested === 'boolean' ? { kind: 'wrapUp', seq, requested: data.requested } : undefined;
    case 'approval': {
      const callId = opaque(data.callId);
      const toolName = text(data.toolName, NAME_CHARS);
      const step = text(data.step, NAME_CHARS);
      return callId && toolName !== undefined && step ? { kind: 'approval', seq, callId, toolName, step } : undefined;
    }
    case 'stuck': {
      const stuck = nullableText(data.stuck, STUCK_CHARS);
      return stuck === undefined ? undefined : { kind: 'stuck', seq, stuck };
    }
    default:
      // A future kind still occupies its seq, so the cursor can pass it.
      return { kind: 'other', seq };
  }
}

/** One `children/events` page of `childId`; `undefined` rejects the whole page. */
export function parseEventsPage(data: unknown, childId: string): ChildEventsPage | undefined {
  const result = relayResult(data);
  if (!isRecord(result) || !Array.isArray(result.events) || result.events.length > MAX_EVENTS) return undefined;
  const epoch = token(result.epoch);
  const nextSeq = seqOf(result.nextSeq, 1);
  const lowSeq = seqOf(result.lowSeq, 1);
  if (!epoch || nextSeq === undefined || lowSeq === undefined) return undefined;
  if (typeof result.gap !== 'boolean' || typeof result.hasMore !== 'boolean') return undefined;
  const events: ChildEvent[] = [];
  for (const entry of result.events) {
    const event = parseEvent(entry, epoch, childId);
    if (!event || (events.length > 0 && event.seq !== events[events.length - 1].seq + 1)) return undefined;
    events.push(event);
  }
  return { epoch, events, nextSeq, lowSeq, gap: result.gap, hasMore: result.hasMore };
}

/** Activity payload: hint rows, or a compact resync for the epoch. */
export function parseActivity(
  payload: unknown
): { epoch: string; resync: true } | { epoch: string; children: ChildHint[] } | undefined {
  if (!isRecord(payload)) return undefined;
  const epoch = token(payload.epoch);
  if (!epoch) return undefined;
  if (payload.resync === true) return { epoch, resync: true };
  if (!Array.isArray(payload.children) || payload.children.length > MAX_ROWS) return undefined;
  const children: ChildHint[] = [];
  for (const entry of payload.children) {
    if (!isRecord(entry)) return undefined;
    const id = token(entry.id);
    const state = childState(entry.state);
    const end = childEnd(entry.end);
    const seq = seqOf(entry.seq, 1);
    if (!id || !state || end === undefined || seq === undefined) return undefined;
    children.push({ id, state, end, seq });
  }
  return { epoch, children };
}

/** A queued notice names the parent's current wake key. */
export function parseNoticeWake(payload: unknown): string | undefined {
  return isRecord(payload) && payload.event === 'queued' && isWakeKey(payload.requestId)
    ? payload.requestId
    : undefined;
}

export type RelayEnvelope = { conversationId: string; bindingId: string };

export function parseEnvelope(value: unknown): (RelayEnvelope & Record<string, unknown>) | undefined {
  if (!isRecord(value)) return undefined;
  const conversationId = typeof value.conversationId === 'string' ? value.conversationId : undefined;
  const bindingId = token(value.bindingId);
  return conversationId && bindingId ? { ...value, conversationId, bindingId } : undefined;
}

/** Native event names mapped to the renderer's event kinds. */
const EVENT_KINDS: Readonly<Record<string, ChildEvent['kind']>> = {
  state: 'state',
  text: 'text',
  tool_start: 'toolStart',
  tool_end: 'toolEnd',
  wrap_up: 'wrapUp',
  approval: 'approval',
  stuck: 'stuck',
};

export type Projection = {
  conversationId: string;
  bindingId?: string;
  id: string;
  epoch: string;
  seq: number;
  /** Kind of the event published at `seq`. */
  kind: ChildEvent['kind'];
};

/** The child identity a live `acp_tool_call` frame projects onto its parent or nested card. */
export function parseProjection(value: unknown): Projection | undefined {
  if (!isRecord(value) || value.type !== 'acp_tool_call' || typeof value.conversation_id !== 'string') return undefined;
  const content = value.data;
  const child = isRecord(content) && isRecord(content._meta) ? content._meta['aelix/child'] : undefined;
  if (!isRecord(child)) return undefined;
  const id = token(child.id);
  const epoch = token(child.epoch);
  const seq = seqOf(child.seq, 1);
  const event = typeof child.event === 'string' ? child.event : undefined;
  if (!id || !epoch || seq === undefined || !event) return undefined;
  const bindingId = token(value.bindingId);
  return {
    conversationId: value.conversation_id,
    bindingId,
    id,
    epoch,
    seq,
    kind: EVENT_KINDS[event] ?? 'other',
  };
}
