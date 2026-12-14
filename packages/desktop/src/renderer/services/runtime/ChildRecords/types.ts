/**
 * Renderer model of the S3 delegated-children relay (Studio #93).
 * Wire contract: ACP `2fca8d21` `docs/studio-93-s3-contract.md` and
 * `tests/fixtures/studio-93-s3-v1.json`.
 */

/** Child states a hint may carry; anything else invalidates the snapshot. */
export type ChildState = 'starting' | 'running' | 'done' | 'error' | 'stopped';
/** Terminal reasons a hint may carry. */
export type ChildEnd = 'completed' | 'wrapped_up' | 'stopped' | 'cancelled' | 'failed' | null;

/** The identity one `state` frame publishes for its seq. */
export type ChildIdentity = {
  state: ChildState;
  end: ChildEnd;
  profile: string | null;
  parentToolCallId: string | null;
  sessionId: string | null;
  jobId: string | null;
  background: boolean;
};

/** One native child event, keyed by `(epoch, id, seq)`. */
export type ChildEvent =
  | { kind: 'state'; seq: number; identity: ChildIdentity; wrappingUp: boolean }
  | { kind: 'text'; seq: number; text: string }
  | { kind: 'toolStart'; seq: number; callId: string; name: string; args: string }
  | { kind: 'toolEnd'; seq: number; callId: string; status: string }
  | { kind: 'wrapUp'; seq: number; requested: boolean }
  | { kind: 'approval'; seq: number; callId: string; toolName: string; step: string }
  | { kind: 'stuck'; seq: number; stuck: string }
  | { kind: 'other'; seq: number };

/** A `children/list` row: the child's identity as of `seq`. */
export type ChildListRow = {
  id: string;
  parentToolCallId: string | null;
  profile: string | null;
  state: ChildState;
  end: ChildEnd;
  seq: number;
  lowSeq: number;
};

/** An activity hint row: state as of `seq`. */
export type ChildHint = { id: string; state: ChildState; end: ChildEnd; seq: number };

export type ChildListPage = {
  epoch: string;
  children: ChildListRow[];
  nextPage: string | null;
  childApprovals: boolean;
  /** Wake key of the parent's pending notices, if any. */
  notice: string | null;
};

export type ChildEventsPage = {
  epoch: string;
  events: ChildEvent[];
  nextSeq: number;
  lowSeq: number;
  gap: boolean;
  hasMore: boolean;
};

/** A typed `{accepted:false, reason}` refusal. */
export type ChildRefusal = { refused: string };

/** A host reply as the relay transport reports it. */
export type HostReply =
  | { kind: 'success'; data: unknown }
  | { kind: 'failure'; status: number; code?: string; rpcCode?: number };

/** A missing interval of a child's records, shown once. */
export type ChildGap = { from: number; through: number };

/**
 * - `open`: reads continue whenever a newer seq is known.
 * - `ended`: the last attempt ended (typed refusal, empty or nonadvancing page);
 *   shows the last confirmed records until a newer seq is announced.
 * - `unavailable`: the runtime no longer lists the child (unknown or tombstoned).
 */
export type ChildReadState = 'open' | 'ended' | 'unavailable';

export type ChildRecord = {
  id: string;
  epoch: string;
  /** Parent card: the launching tool call, or ACP's `aelix-child:<id>` card. */
  cardId: string;
  parentToolCallId: string | null;
  profile: string | null;
  state: ChildState;
  end: ChildEnd;
  wrappingUp: boolean;
  /** Seq of the frame that set `state`/`end`. */
  identitySeq: number;
  /** Highest seq announced by a row, hint, projection or page. */
  knownSeq: number;
  lowSeq: number;
  /** Delivered cursor: the last actual event applied. */
  cursor: number;
  events: ChildEvent[];
  gaps: ChildGap[];
  /** A ring gap is being recovered: the next read starts at `lowSeq - 1`. */
  recovering: boolean;
  /** Oldest records were dropped locally to bound memory. */
  trimmed: boolean;
  read: ChildReadState;
  /** False once the binding, epoch or listing that produced it is gone. */
  live: boolean;
};

/**
 * - `discovering`: protected discovery is due.
 * - `subscribing`: subscribe sent or due; waiting for the ACK.
 * - `snapshot`: reading `children/list` pages; relay frames are buffered.
 * - `ready`: applying relay frames and reading children.
 * - `backoff`: waiting for the next recovery attempt.
 * - `unsupported`: no S3 read methods on this conversation; ordinary cards only.
 */
export type ChildRecordsPhase = 'discovering' | 'subscribing' | 'snapshot' | 'ready' | 'backoff' | 'unsupported';

export type RelayFrame = { relaySeq: number; method: string; payload: unknown };

export type RequestKind = 'discover' | 'list' | 'events';

/** Identifies one issued request; results of another attempt or binding are dropped. */
export type RequestTag = {
  key: string;
  kind: RequestKind;
  attempt: number;
  bindingId: string | null;
  epoch: string | null;
  childId?: string;
  afterSeq?: number;
  page?: string;
};

export type ChildRecordsState = {
  conversationId: string;
  phase: ChildRecordsPhase;
  bindingId: string | null;
  /** Activity notifications are advertised, so a subscription carries hints. */
  subscribable: boolean;
  /** Local recovery attempt; every recovery start increments it. */
  attempt: number;
  /** Recoveries since the last stable snapshot (backoff exponent). */
  failures: number;
  backoffNext: 'discover' | 'snapshot';
  backoffScheduled: boolean;
  subscribeSent: boolean;
  acked: boolean;
  /** A subscription that must be released before the next one. */
  release: string | null;
  relaySeq: number;
  buffer: RelayFrame[];
  bufferBytes: number;
  /** Paging state while `phase` is `snapshot`. */
  snapshot: { rows: ChildListRow[]; page: string | null; side: Omit<ChildListPage, 'children' | 'nextPage'> | null };
  refreshQueued: boolean;
  epoch: string | null;
  childApprovals: boolean;
  /** Current wake key for the parent's queued notices (sent by slice 2). */
  wake: string | null;
  children: Record<string, ChildRecord>;
  /** Children of an earlier epoch or binding, kept as last confirmed display. */
  retired: ChildRecord[];
  /** Keys of requests issued in this attempt and not yet settled. */
  started: Record<string, true>;
  /** Frames that contradicted an identity already published for their seq. */
  conflicts: number;
  /** Binding of the live frame that last triggered discovery, probed once. */
  probedBinding: string | null;
};

export type ChildRecordsAction =
  | { type: 'requestStarted'; tag: RequestTag }
  | { type: 'discovered'; tag: RequestTag; reply: HostReply }
  | { type: 'listed'; tag: RequestTag; reply: HostReply }
  | { type: 'eventsRead'; tag: RequestTag; reply: HostReply }
  | { type: 'subscribeSent'; attempt: number; sent: boolean }
  | { type: 'released' }
  | { type: 'backoffScheduled'; attempt: number }
  | { type: 'retry'; attempt: number }
  | { type: 'ackTimeout'; attempt: number }
  | { type: 'stable'; attempt: number }
  /** `conversation.acpExtensionsSubscribed` data. */
  | { type: 'ack'; data: unknown }
  /** `conversation.acpExtension` data and its UTF-8 JSON size. */
  | { type: 'relay'; data: unknown; bytes: number }
  /** `conversation.acpExtensionError` data. */
  | { type: 'relayError'; data: unknown }
  /** The realtime socket was replaced; its subscriptions are gone. */
  | { type: 'transportLost' }
  /** A live `message.stream` frame; only `acp_tool_call` frames with `_meta["aelix/child"]` matter. */
  | { type: 'projection'; data: unknown };

export type ChildRecordsNeed =
  | { kind: 'discover'; tag: RequestTag }
  | { kind: 'release'; bindingId: string }
  | { kind: 'subscribe'; bindingId: string; attempt: number }
  | { kind: 'list'; tag: RequestTag; payload: { epoch?: string; page?: string } }
  | { kind: 'events'; tag: RequestTag; payload: { epoch: string; childId: string; afterSeq?: number } }
  | { kind: 'backoff'; attempt: number; failures: number };
