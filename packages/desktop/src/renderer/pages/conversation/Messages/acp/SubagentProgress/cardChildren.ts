import type { ChildEnd, ChildRecord, ChildRecordsState, ChildState } from '@/renderer/services/runtime/ChildRecords';

export type ChildToolStatus = 'running' | 'ok' | 'error' | 'noResult' | 'other';
/** What native did with one approval request; `closed` is a step this version does not know. */
export type ChildApprovalStep = 'asked' | 'allowed' | 'denied' | 'withdrawn' | 'closed';

/** One displayed record of a child, in seq order. */
export type ChildRecordItem =
  | { kind: 'text'; key: string; text: string }
  | { kind: 'tool'; key: string; callId: string; name: string; args: string; status: ChildToolStatus }
  | { kind: 'state'; key: string; state: ChildState; end: ChildEnd }
  | { kind: 'wrapUp'; key: string; requested: boolean }
  | { kind: 'approval'; key: string; toolName: string; step: ChildApprovalStep }
  | { kind: 'stuck'; key: string; stuck: string }
  | { kind: 'gap'; key: string; from: number; through: number };

export type ChildRecordView = {
  /** `(epoch, id)`: one child of one generation. */
  key: string;
  id: string;
  profile: string | null;
  state: ChildState;
  end: ChildEnd;
  items: ChildRecordItem[];
  /** False for a superseded binding/epoch or an unlisted child: last confirmed only. */
  live: boolean;
  epoch: string;
  /** The user opened its records (kept by the model, so it survives a remount). */
  expanded: boolean;
  status: ChildRecordStatus;
  trimmed: boolean;
};

/**
 * - `idle`: every known record is shown (or the records are last confirmed only).
 * - `loading`: records are known to be missing and a read is due or running.
 * - `retrying`: a read failed and the same read runs again after backoff.
 * - `failed`: retries ran out, the failure is terminal, or the attempt ended with records missing.
 * - `unavailable`: the runtime no longer lists the child.
 */
export type ChildRecordStatus = 'idle' | 'loading' | 'retrying' | 'failed' | 'unavailable';

function statusOf(child: ChildRecord): ChildRecordStatus {
  if (child.read === 'unavailable') return 'unavailable';
  if (!child.live) return 'idle';
  const missing = child.recovering || child.knownSeq > child.cursor;
  if (child.read === 'failed' || (child.read === 'ended' && missing)) return 'failed';
  if (child.read === 'retrying') return 'retrying';
  return missing ? 'loading' : 'idle';
}

export type CardRecords = {
  /** Records for the card's own progress rows, by child ID. */
  byId: Record<string, ChildRecordView>;
  /** Children bound to this card that its progress rows do not list. */
  extra: ChildRecordView[];
};

export const EMPTY_CARD_RECORDS: CardRecords = Object.freeze({ byId: {}, extra: [] }) as CardRecords;

/** Native's words for how a call ended. */
const TOOL_STATUS: Readonly<Record<string, ChildToolStatus>> = { ok: 'ok', failed: 'error', no_result: 'noResult' };
const APPROVAL_STEPS: readonly ChildApprovalStep[] = ['asked', 'allowed', 'denied', 'withdrawn'];

const views = new WeakMap<ChildRecord, ChildRecordView>();

/** Turn one child's records into display items; tool ends close their start by call ID. */
export function presentChildRecord(child: ChildRecord): ChildRecordView {
  const cached = views.get(child);
  if (cached) return cached;
  const items: ChildRecordItem[] = [];
  const openTools = new Map<string, number>();
  const gaps = [...child.gaps].toSorted((left, right) => left.from - right.from);
  let gapIndex = 0;
  let shown: { state: ChildState; end: ChildEnd } | undefined;
  const pushGapsBefore = (seq: number): void => {
    while (gapIndex < gaps.length && gaps[gapIndex].through < seq) {
      const gap = gaps[gapIndex];
      items.push({ kind: 'gap', key: 'gap:' + gap.from, from: gap.from, through: gap.through });
      gapIndex += 1;
    }
  };
  for (const event of child.events) {
    pushGapsBefore(event.seq);
    const key = 'seq:' + event.seq;
    switch (event.kind) {
      case 'text':
        if (event.text) items.push({ kind: 'text', key, text: event.text });
        break;
      case 'toolStart':
        openTools.set(event.callId, items.length);
        items.push({ kind: 'tool', key, callId: event.callId, name: event.name, args: event.args, status: 'running' });
        break;
      case 'toolEnd': {
        const status = TOOL_STATUS[event.status] ?? 'other';
        const at = openTools.get(event.callId);
        const start = at === undefined ? undefined : items[at];
        if (start?.kind === 'tool') {
          items[at!] = { ...start, status };
          openTools.delete(event.callId);
        } else {
          items.push({ kind: 'tool', key, callId: event.callId, name: '', args: '', status });
        }
        break;
      }
      case 'state': {
        const { state, end } = event.identity;
        if (shown?.state !== state || shown.end !== end) items.push({ kind: 'state', key, state, end });
        shown = { state, end };
        break;
      }
      case 'wrapUp':
        items.push({ kind: 'wrapUp', key, requested: event.requested });
        break;
      case 'approval': {
        const step = APPROVAL_STEPS.find((known) => known === event.step) ?? 'closed';
        items.push({ kind: 'approval', key, toolName: event.toolName, step });
        break;
      }
      case 'stuck':
        if (event.stuck) items.push({ kind: 'stuck', key, stuck: event.stuck });
        break;
      default:
    }
  }
  pushGapsBefore(Number.MAX_SAFE_INTEGER);
  const view: ChildRecordView = {
    key: child.epoch + '\u0000' + child.id,
    id: child.id,
    profile: child.profile,
    state: child.state,
    end: child.end,
    items,
    live: child.live,
    epoch: child.epoch,
    expanded: child.expanded,
    status: statusOf(child),
    trimmed: child.trimmed,
  };
  views.set(child, view);
  return view;
}

/**
 * The records shown on one parent card. A progress row matches the current child
 * with its ID on this card, or, when the card was saved under another epoch, that
 * epoch's retired child; a reused ID in a new epoch is listed separately.
 */
export function presentCardChildren(
  state: ChildRecordsState | null,
  cardId: string,
  rowIds: readonly string[],
  cardEpoch?: string
): CardRecords {
  if (!state) return EMPTY_CARD_RECORDS;
  const byId: Record<string, ChildRecordView> = {};
  const used = new Set<ChildRecord>();
  const fits = (child: ChildRecord, id: string): boolean =>
    child.id === id && child.cardId === cardId && (cardEpoch === undefined || child.epoch === cardEpoch);
  for (const id of rowIds) {
    const current = state.children[id];
    const match =
      current && fits(current, id) ? current : [...state.retired].toReversed().find((child) => fits(child, id));
    if (match) {
      byId[id] = presentChildRecord(match);
      used.add(match);
    }
  }
  const extra = Object.values(state.children)
    .filter((child) => child.cardId === cardId && !used.has(child))
    .map(presentChildRecord);
  return Object.keys(byId).length === 0 && extra.length === 0 ? EMPTY_CARD_RECORDS : { byId, extra };
}

/** The S3 identity a stored or live parent card was last projected under. */
export function readCardChild(metadata: unknown): { epoch?: string; closedByAdapter: boolean } {
  const child =
    typeof metadata === 'object' && metadata !== null ? (metadata as Record<string, unknown>)['aelix/child'] : null;
  if (typeof child !== 'object' || child === null) return { closedByAdapter: false };
  const { epoch, closedBy } = child as Record<string, unknown>;
  return {
    ...(typeof epoch === 'string' && epoch ? { epoch } : {}),
    closedByAdapter: closedBy === 'adapter',
  };
}

/** Whether a tool card can carry S3 children: an `agent` card or ACP's per-child card, never a nested child tool. */
export function isChildCard(cardId: string, metadata: unknown): boolean {
  if (cardId.startsWith('aelix-child:')) return true;
  if (typeof metadata !== 'object' || metadata === null) return false;
  const meta = metadata as Record<string, unknown>;
  if (typeof meta.parentToolCallId === 'string') return false;
  return 'aelix/subagents' in meta || 'aelix/child' in meta;
}

/**
 * Whether a nested child tool (`<child id>:<call id>`) already shows in its child's own
 * records, so its step row would repeat it. A last confirmed child covers only the calls
 * its records hold; anything else keeps its row.
 */
export function isShownInRecords(state: ChildRecordsState | null, toolCallId: string, metadata: unknown): boolean {
  if (!state?.supported || typeof metadata !== 'object' || metadata === null) return false;
  const { parentToolCallId, 'aelix/child': named } = metadata as Record<string, unknown>;
  if (typeof parentToolCallId !== 'string' || typeof named !== 'object' || named === null) return false;
  const { id, epoch } = named as Record<string, unknown>;
  if (typeof id !== 'string') return false;
  const current = state.children[id];
  if (current?.live && current.epoch === epoch) return true;
  const callId = toolCallId.slice(id.length + 1);
  return [...state.retired, ...(current ? [current] : [])].some(
    (child) =>
      child.id === id &&
      child.epoch === epoch &&
      child.events.some((event) => event.kind === 'toolStart' && event.callId === callId)
  );
}

/** The parent card a panel renders S3 records for. */
export type ChildCard = { id: string; epoch?: string; closedByAdapter: boolean };
