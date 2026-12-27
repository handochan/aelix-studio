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
  /** Null once native has cleared the mark. */
  | { kind: 'stuck'; seq: number; stuck: string | null }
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
  | { kind: 'failure'; status: number; code?: string; rpcCode?: number; retryAfterMs?: number };

/** The S3 operations discovery advertised for the current binding. A binding's set only shrinks. */
export type ChildMethods = { steer: boolean; stop: boolean; notices: boolean; lookup: boolean };

/** The writes this view can send: a line or a stop to one child, or the parent's notice turn. */
export type ChildWriteKind = 'steer' | 'stop' | 'wake';

/** Why a write is known to have had no effect. */
export type ChildRefusalReason =
  /** The child had already ended. */
  | 'ended'
  /** Its epoch, binding or session was replaced. */
  | 'stale'
  /** A command that may reload the session runs. ACP takes nothing for a child until it is over, not even a stop. */
  | 'changing'
  /** The connection was lost before the write left this window. */
  | 'interrupted'
  /** The operation or the child is not offered here any more. */
  | 'unavailable'
  /** Too many requests were waiting. */
  | 'busy'
  /** Native reports that the child's inbox did not take the line. */
  | 'notSent'
  | 'failed'
  /** Wake: native kept the results for the next prompt. */
  | 'kept'
  /** Wake: the notice turn was stopped. */
  | 'cancelled';

/**
 * - `due`: the user asked; the lookup is not sent yet.
 * - `checking`: waiting for the lookup's reply.
 * - `pending`: the original write is still being processed.
 * - `unconfirmed`: the runtime cannot say what became of it.
 * - `failed`: the lookup itself failed; it can be asked again.
 */
export type ChildLookup = 'idle' | 'due' | 'checking' | 'pending' | 'unconfirmed' | 'failed';

/** One write of this view, by request ID. It is sent at most once, whatever becomes of its reply. */
export type ChildReceipt = {
  /** Client UUIDv7, or the wake key. */
  requestId: string;
  kind: ChildWriteKind;
  bindingId: string;
  /** The child it names, of one epoch; null for the parent's wake. */
  child: { id: string; epoch: string } | null;
  /** The line to deliver; dropped once it is sent. */
  text: string | null;
  /**
   * - `waiting`: accepted here, not sent yet (no free call slot).
   * - `sent`: posted, no reply yet.
   * - `accepted`: queued in the child's inbox, or the stop was taken.
   * - `refused`: known to have had no effect.
   * - `unknown`: the reply was lost or uncertain. Only a lookup may follow.
   */
  status: 'waiting' | 'sent' | 'accepted' | 'refused' | 'unknown';
  reason: ChildRefusalReason | null;
  lookup: ChildLookup;
};

export type QuestionOption = { id: string; label: string; kind: string };

/**
 * How a question ended.
 * - `answered`: by this view, with `choice`.
 * - `allowed`, `denied`, `withdrawn`: from the child's own records, whoever caused it.
 * - `unconfirmed`: this view answered with `choice`, the reply was lost, and it is no longer pending.
 * - `closed`: no longer pending, and nothing here says how.
 * - `replaced`: its binding or epoch is gone.
 */
export type QuestionResult = 'answered' | 'allowed' | 'denied' | 'withdrawn' | 'unconfirmed' | 'closed' | 'replaced';

/**
 * One scoped permission question: an opaque, one-use pending instance of the Host.
 * A child's question names it; the parent's own has no `child`.
 */
export type ChildQuestion = {
  /** `msg_id` of the live frame, `id` of the confirmations row. Never reused. */
  id: string;
  bindingId: string;
  /** ACP tool call; `<child id>:<call id>` for a child. A call ID can recur in another instance. */
  callId: string;
  child: { id: string; epoch: string; profile: string | null } | null;
  /** The card the asking child belongs to. */
  parentCardId: string | null;
  title: string | null;
  toolKind: string | null;
  input: Record<string, unknown> | null;
  /** Files it touches, resolved against the child's own directory. */
  paths: string[];
  options: QuestionOption[];
  /**
   * - `open`: pending; `confirmed` says whether it can be answered now.
   * - `answering`: this view's answer is on its way.
   * - `checking`: the answer did not settle it; the open questions are read again.
   * - `settled`: over. It never opens again.
   */
  status: 'open' | 'answering' | 'checking' | 'settled';
  /** Delivered or listed since the last discontinuity. */
  confirmed: boolean;
  /** The answer was handed to the transport. */
  sent: boolean;
  /** The Host already removed the instance while the answer was on its way. */
  removed: boolean;
  /** The option this view chose. */
  choice: string | null;
  /** Why the last answer left it open. */
  problem: 'notSent' | 'unconfirmed' | null;
  result: QuestionResult | null;
  /** Request counter when it was last delivered or listed. */
  seen: number;
  /** The child's newest known seq when the question was first seen open. */
  openSeq: number | null;
  /** Seq of the approval record that closed it. */
  outcomeSeq: number | null;
  /** Pages read while looking for that record; -1 once the search is over. */
  probes: number;
};

/** The confirmations read that says which questions are pending. */
export type QuestionsRead = {
  due: boolean;
  /** Request ID of the read in flight. */
  request: number | null;
  failures: number;
  retryScheduled: boolean;
  retryAfterMs: number | null;
};

/** A missing interval of a child's records, shown once. */
export type ChildGap = { from: number; through: number };

/**
 * - `open`: reads continue while the child is expanded and a newer seq is known.
 * - `retrying`: a read was lost, timed out, rate limited or hit a server error;
 *   the same read is retried after backoff.
 * - `ended`: the last attempt ended (typed refusal, empty or nonadvancing page);
 *   shows the last confirmed records until a newer seq is announced or the user retries.
 * - `failed`: retries ran out or the failure is terminal; the user can retry.
 * - `unavailable`: the runtime no longer lists the child (unknown or tombstoned).
 */
export type ChildReadState = 'open' | 'retrying' | 'ended' | 'failed' | 'unavailable';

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
  /** The user opened its records; only open children are read. */
  expanded: boolean;
  /** A question of it closed without a known result; its records are read for the outcome. */
  probing: boolean;
  /** Consecutive transient read failures (backoff exponent). */
  readFailures: number;
  /** The retry of a `retrying` read is scheduled. */
  retryScheduled: boolean;
  /** Delay the host asked for with the last rate-limited read. */
  retryAfterMs: number | null;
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

export type RequestKind = 'discover' | 'list' | 'events' | 'write' | 'lookup' | 'questions' | 'answer';

/** Identifies one issued request; results of another attempt or binding are dropped. */
export type RequestTag = {
  /** Unique per request; a reply applies only while it is the key's current request. */
  id: number;
  key: string;
  kind: RequestKind;
  attempt: number;
  bindingId: string | null;
  epoch: string | null;
  childId?: string;
  afterSeq?: number;
  page?: string;
  /** The write a `write` or `lookup` request belongs to. */
  requestId?: string;
  /** The question an `answer` belongs to. */
  questionId?: string;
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
  /** Delay the Host asked for (`Retry-After`) with the failure that started this backoff. */
  backoffRetryAfterMs: number | null;
  subscribeSent: boolean;
  acked: boolean;
  /** A subscription that must be released before the next one. */
  release: string | null;
  relaySeq: number;
  buffer: RelayFrame[];
  bufferBytes: number;
  /** Paging state while `phase` is `snapshot`. */
  snapshot: {
    rows: ChildListRow[];
    page: string | null;
    side: Omit<ChildListPage, 'children' | 'nextPage'> | null;
    /** Request ID of the first page, which fixes the whole snapshot. */
    first: number;
  };
  refreshQueued: boolean;
  epoch: string | null;
  childApprovals: boolean;
  /** Operations offered for the current binding. */
  methods: ChildMethods;
  /** Current wake key for the parent's queued notices. */
  wake: string | null;
  /** The key ACP did not admit (its turn lock was taken); it waits for the parent's next turn end. */
  heldWake: string | null;
  /** Wake keys that must not be sent again, newest last. */
  usedWakes: string[];
  /** Host turn of the notice turn this view opened, from its first output until its end. */
  noticeTurn: string | null;
  /** The latest turn this view saw start or end. Its late output is not a notice turn's. */
  seenTurn: string | null;
  /** The parent has no turn running, as this view last observed it. */
  parentIdle: boolean;
  /** This view's writes, oldest first. */
  receipts: ChildReceipt[];
  /** Scoped questions, oldest first; settled ones stay as the record of their result. */
  questions: ChildQuestion[];
  /** Instances removed before this view ever saw them; a read in flight must not show them. */
  removedQuestions: string[];
  questionsRead: QuestionsRead;
  children: Record<string, ChildRecord>;
  /** Children of an earlier epoch or binding, kept as last confirmed display. */
  retired: ChildRecord[];
  /** Request ID of each key issued in this attempt and not yet answered. */
  started: Record<string, number>;
  /** Relay calls not yet answered, of any attempt, by request ID: their binding. */
  inFlight: Record<number, string>;
  nextRequestId: number;
  /** Discovery advertised the S3 reads for the current binding. */
  supported: boolean;
  /** Frames that contradicted an identity already published for their seq. */
  conflicts: number;
  /** Binding of the live frame that last triggered discovery, probed once. */
  probedBinding: string | null;
  /** The runtime came up after the last discovery was sent, so what that one says may be out of date. */
  recheck: boolean;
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
  /**
   * A live `message.stream` frame: a child's projection on a tool card, a scoped
   * question, or the end of the parent's turn. Anything else is ignored.
   */
  | { type: 'stream'; data: unknown }
  /** `confirmation.remove` data. */
  | { type: 'questionRemoved'; data: unknown }
  | { type: 'questionsRead'; tag: RequestTag; reply: HostReply }
  | { type: 'questionsBackoffScheduled' }
  | { type: 'questionsRetry' }
  /** The user asked whether a question is still open. */
  | { type: 'checkQuestions' }
  /** The user chose one option of an open question. */
  | { type: 'answer'; questionId: string; optionId: string }
  | { type: 'answered'; tag: RequestTag; reply: HostReply }
  /** The user sent a line to one child, or asked it to stop. */
  | { type: 'write'; kind: 'steer' | 'stop'; requestId: string; epoch: string; childId: string; text?: string }
  | { type: 'written'; tag: RequestTag; reply: HostReply }
  /** The user asked what became of an uncertain write. */
  | { type: 'lookup'; requestId: string }
  | { type: 'lookedUp'; tag: RequestTag; reply: HostReply }
  | { type: 'dismissReceipt'; requestId: string }
  /** The parent conversation went idle or started a turn. */
  | { type: 'parent'; idle: boolean }
  /** The conversation's runtime is up: started, restarted, or still the same one. */
  | { type: 'runtimeReady' }
  /** The user asked to add the waiting results now. */
  | { type: 'wakeNow' }
  /** The user opened or closed one child's records. */
  | { type: 'expand'; epoch: string; childId: string; open: boolean }
  /** The user asked to read a failed or incomplete child again. */
  | { type: 'retryRead'; epoch: string; childId: string }
  | { type: 'readBackoffScheduled'; epoch: string; childId: string }
  | { type: 'readRetry'; epoch: string; childId: string; failures: number };

export type ChildRecordsNeed =
  | { kind: 'discover'; tag: RequestTag }
  | { kind: 'release'; bindingId: string }
  | { kind: 'subscribe'; bindingId: string; attempt: number }
  | { kind: 'list'; tag: RequestTag; payload: { epoch?: string; page?: string } }
  | { kind: 'events'; tag: RequestTag; payload: { epoch: string; childId: string; afterSeq?: number } }
  | { kind: 'write'; tag: RequestTag; write: ChildWriteKind; payload: Record<string, string> }
  | { kind: 'lookup'; tag: RequestTag; payload: { requestId: string } }
  | { kind: 'questions'; tag: RequestTag }
  | { kind: 'questionsBackoff'; failures: number; retryAfterMs: number | null }
  | { kind: 'answer'; tag: RequestTag; callId: string; body: { msg_id: string; data: string } }
  | { kind: 'backoff'; attempt: number; failures: number; retryAfterMs: number | null }
  | { kind: 'readBackoff'; epoch: string; childId: string; failures: number; retryAfterMs: number | null };
