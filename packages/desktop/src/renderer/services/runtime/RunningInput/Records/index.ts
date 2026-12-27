import { IMAGE_REJECTIONS, type RunningImageRejection } from '../imageProtocol';
import { isRecord } from '../transport';
import type { RunningInputMode, RunningInputOutcome, RunningInputReceipt } from '../types';
import type { StartedImages } from './journal';

export { startedImages } from './journal';

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STATUSES = ['pending', 'queued', 'refused', 'unknown', 'consumed', 'withdrawn', 'undelivered'] as const;
/** The Host ends a relayed request after 120 s. A write that ACP has no record of by then never arrived. */
const DISPATCH_DEADLINE_MS = 130_000;

type ImageSize = Readonly<{ width: number; height: number; bytes: number }>;

/** ACP's own outcome of one image submission. It outlives the binding, the worker and this window. */
export type RunningImageRecord = Readonly<{
  requestId: string;
  mode: RunningInputMode;
  turnId: string;
  status: (typeof STATUSES)[number];
  reason?: RunningImageRejection;
  captionAdded?: boolean;
  count: number;
  images: readonly ImageSize[];
}>;

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function parseSize(value: unknown): ImageSize[] {
  if (!isRecord(value) || !count(value.width) || !count(value.height) || !count(value.bytes)) return [];
  return [{ width: value.width, height: value.height, bytes: value.bytes }];
}

function parseRecord(value: unknown): RunningImageRecord[] {
  if (!isRecord(value)) return [];
  const { requestId, mode, turnId, captionAdded } = value;
  const status = STATUSES.find((known) => known === value.status);
  if (
    !status ||
    typeof requestId !== 'string' ||
    !REQUEST_ID.test(requestId) ||
    (mode !== 'steer' && mode !== 'follow-up') ||
    typeof turnId !== 'string'
  )
    return [];
  const images = Array.isArray(value.images) ? value.images.flatMap(parseSize) : [];
  return [
    {
      requestId,
      mode,
      turnId,
      status,
      reason: IMAGE_REJECTIONS.find((known) => known === value.reason),
      ...(typeof captionAdded === 'boolean' ? { captionAdded } : {}),
      count: count(value.count) ? value.count : images.length,
      images,
    },
  ];
}

/** The records in an image-state result, or undefined from an ACP that keeps none. */
export function parseImageRecords(value: unknown): RunningImageRecord[] | undefined {
  return isRecord(value) && Array.isArray(value.receipts) ? value.receipts.flatMap(parseRecord) : undefined;
}

type ReceiptState = RunningInputOutcome | { status: 'pending' };

/** The notice state of a record, or undefined once its row in the conversation shows it. */
function stateOf({ status, reason, captionAdded }: RunningImageRecord): ReceiptState | undefined {
  switch (status) {
    case 'consumed':
      return undefined;
    case 'refused':
      return reason ? { status: 'rejected', reason } : { status: 'rejected', failure: { status: 422 } };
    case 'queued':
      return { status, ...(captionAdded === undefined ? {} : { captionAdded }) };
    default:
      return { status };
  }
}

type ReceiptBase = Pick<RunningInputReceipt, 'bindingId' | 'requestId' | 'turnId' | 'mode'>;

/** A receipt read back from ACP or the journal. This window has no draft, original size or preview for it. */
function restore(
  base: ReceiptBase,
  state: ReceiptState,
  images: readonly ImageSize[],
  imageCount: number
): RunningInputReceipt {
  return {
    ...base,
    restored: { imageCount },
    pixels: {
      images: images.map((size) => ({
        original: size,
        sent: { ...size, sha256: '' },
        downscaled: false,
        orientationOnly: false,
      })),
      estimatedLineBytes: 0,
    },
    ...state,
  };
}

const reasonOf = (value: ReceiptState) => ('reason' in value ? value.reason : undefined);

function apply(receipt: RunningInputReceipt, state: ReceiptState): RunningInputReceipt {
  // The direct reply can carry more detail about the same outcome.
  if (receipt.status === state.status && (!reasonOf(state) || reasonOf(receipt) === reasonOf(state))) return receipt;
  const { bindingId, requestId, turnId, mode, hostTurnId, pixels, restored } = receipt;
  return { bindingId, requestId, turnId, mode, hostTurnId, pixels, ...(restored && { restored }), ...state };
}

/** What an earlier page of this window can say about images that ACP has no record of. */
function interruptedState({ dispatchedAt }: StartedImages, now: number): ReceiptState {
  return dispatchedAt !== undefined && now - dispatchedAt < DISPATCH_DEADLINE_MS
    ? { status: 'unknown' }
    : { status: 'rejected', reason: 'interrupted' };
}

type MergeContext = {
  /** The live binding. A restored receipt belongs to it from now on. */
  bindingId: string;
  /** Receipts ACP already held when it was asked. */
  acknowledged: ReadonlySet<string>;
  /** Submissions left by an earlier page of this window. */
  started: readonly StartedImages[];
  now: number;
};

/**
 * Bring the image receipts of this window in line with ACP's records. ACP knows more than a
 * lost reply does, and it still lists submissions from before a reload or from another window.
 * A submission that reached the conversation leaves the notices, because its row shows it.
 */
export function mergeImageRecords(
  receipts: readonly RunningInputReceipt[],
  records: readonly RunningImageRecord[],
  { bindingId, acknowledged, started, now }: MergeContext
): RunningInputReceipt[] {
  const known = new Map(records.map((record) => [record.requestId, record]));
  const left = new Map(started.map((entry) => [entry.requestId, entry]));
  const merged = receipts.flatMap((receipt) => {
    if (!receipt.pixels) return [receipt];
    const record = known.get(receipt.requestId);
    if (!record) {
      const entry = left.get(receipt.requestId);
      if (entry) return [apply(receipt, interruptedState(entry, now))];
      // ACP held it and lists it no more: another window dismissed it.
      return acknowledged.has(receipt.requestId) ? [] : [receipt];
    }
    const state = stateOf(record);
    return state ? [apply(receipt, state)] : [];
  });
  const shown = new Set(merged.map(({ requestId }) => requestId));
  for (const record of records) {
    const state = stateOf(record);
    if (!state || shown.has(record.requestId)) continue;
    const { requestId, turnId, mode, images } = record;
    merged.push(restore({ bindingId, requestId, turnId, mode }, state, images, record.count));
  }
  for (const entry of started) {
    const { requestId, mode, count: imageCount } = entry;
    if (known.has(requestId) || shown.has(requestId)) continue;
    merged.push(restore({ bindingId, requestId, turnId: '', mode }, interruptedState(entry, now), [], imageCount));
  }
  return merged;
}
