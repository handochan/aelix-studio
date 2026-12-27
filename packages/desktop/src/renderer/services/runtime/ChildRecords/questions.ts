import type {
  ChildQuestion,
  ChildRecordsNeed,
  ChildRecordsState,
  HostReply,
  QuestionOption,
  QuestionResult,
  QuestionsRead,
  RequestTag,
} from './types';
import { isRecord, opaque, text, token } from './wire';

/** Questions kept in memory; the oldest settled ones go first. */
const MAX_QUESTIONS = 64;
const MAX_REMOVED = 64;
const MAX_OPTIONS = 8;
const LABEL_CHARS = 120;
const TITLE_CHARS = 512;
/** Record pages read for one closed question before its outcome is left unknown. */
const MAX_PROBES = 5;
/** Transient failures of the confirmations read retried before it waits for the user. */
export const MAX_QUESTION_RETRIES = 4;

export const NO_QUESTIONS_READ: QuestionsRead = Object.freeze({
  due: false,
  request: null,
  failures: 0,
  retryScheduled: false,
  retryAfterMs: null,
});

/** Whether the pending questions held here are the Host's current list, so that holding none means there are none. */
export const questionsListed = ({ supported, questionsRead }: ChildRecordsState): boolean =>
  supported && !questionsRead.due && questionsRead.request === null && questionsRead.failures === 0;

type Asked = Pick<
  ChildQuestion,
  'id' | 'bindingId' | 'callId' | 'child' | 'parentCardId' | 'title' | 'toolKind' | 'input' | 'paths' | 'options'
>;

/** A confirmations row names an option by ID only; these are the three Aelix offers. */
const OPTION_KINDS: ReadonlyMap<string, string> = new Map([
  ['allow-once', 'allow_once'],
  ['allow-always', 'allow_always'],
  ['reject-once', 'reject_once'],
]);

function parseOptions(
  value: unknown,
  idKey: 'option_id' | 'value',
  labelKey: 'name' | 'label'
): QuestionOption[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_OPTIONS) return undefined;
  const options: QuestionOption[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return undefined;
    const id = token(entry[idKey]);
    if (!id || options.some((option) => option.id === id)) return undefined;
    const kind = typeof entry.kind === 'string' ? entry.kind : (OPTION_KINDS.get(id) ?? '');
    options.push({ id, label: text(entry[labelKey], LABEL_CHARS) || id, kind });
  }
  return options;
}

function parseToolCall(value: unknown): Omit<Asked, 'id' | 'bindingId' | 'options'> | undefined {
  if (!isRecord(value)) return undefined;
  const callId = opaque(value.tool_call_id);
  const meta = isRecord(value._meta) ? value._meta : {};
  const claimed = meta['aelix/child'];
  let child: ChildQuestion['child'] = null;
  if (claimed !== undefined && claimed !== null) {
    // A question that names a child must name it fully; it is never shown as the parent's own.
    const id = isRecord(claimed) ? token(claimed.id) : undefined;
    const epoch = isRecord(claimed) ? token(claimed.epoch) : undefined;
    if (!isRecord(claimed) || !id || !epoch) return undefined;
    child = { id, epoch, profile: text(claimed.profile, LABEL_CHARS) || null };
  }
  if (!callId) return undefined;
  const paths: string[] = [];
  for (const location of Array.isArray(value.locations) ? value.locations : []) {
    const path = isRecord(location) ? opaque(location.path) : undefined;
    if (path) paths.push(path);
  }
  return {
    callId,
    child,
    parentCardId: opaque(meta.parentToolCallId) ?? null,
    title: text(value.title, TITLE_CHARS) || null,
    toolKind: token(value.kind) ?? null,
    input: isRecord(value.raw_input) ? value.raw_input : null,
    paths,
  };
}

/** A live `acp_permission` frame. Only a scoped one, which carries its binding, is a question here. */
export function parseQuestionFrame(value: Record<string, unknown>): Asked | undefined {
  const id = token(value.msg_id);
  const bindingId = token(value.bindingId);
  if (!id || !bindingId || !isRecord(value.data)) return undefined;
  const call = parseToolCall(value.data.tool_call);
  const options = parseOptions(value.data.options, 'option_id', 'name');
  return call && options ? { id, bindingId, ...call, options } : undefined;
}

/** One row of the confirmations read; rows without a binding belong to the ordinary cards. */
function parseQuestionRow(value: Record<string, unknown>): Asked | undefined {
  const id = token(value.id);
  const bindingId = token(value.bindingId);
  if (!id || !bindingId) return undefined;
  const call = parseToolCall(value.tool_call);
  const options = parseOptions(value.options, 'value', 'label');
  return call && options
    ? { id, bindingId, ...call, callId: opaque(value.call_id) ?? call.callId, options }
    : undefined;
}

/**
 * Why an open question cannot be answered now.
 * - `reconnecting`: not confirmed as pending since the last discontinuity, or of another binding or epoch.
 * - `ended`: its child is over.
 * - `off`: this session takes no answers for its children.
 */
export type QuestionBlock = 'reconnecting' | 'ended' | 'off';

export function questionBlock(state: ChildRecordsState, question: ChildQuestion): QuestionBlock | null {
  if (!question.confirmed || question.bindingId !== state.bindingId) return 'reconnecting';
  if (!question.child || state.epoch === null) return null;
  // Another epoch: the snapshot is still catching up, or the question is already void.
  if (question.child.epoch !== state.epoch) return 'reconnecting';
  const child = state.children[question.child.id];
  if (child?.epoch === question.child.epoch && child.end !== null) return 'ended';
  return state.childApprovals ? null : 'off';
}

const findQuestion = (state: ChildRecordsState, id: string | undefined): ChildQuestion | undefined =>
  state.questions.find((question) => question.id === id);

const put = (state: ChildRecordsState, next: ChildQuestion): ChildRecordsState => ({
  ...state,
  questions: state.questions.map((question) => (question.id === next.id ? next : question)),
});

/** The child a question belongs to, if this view still holds that generation of it. */
const childOf = (state: ChildRecordsState, question: ChildQuestion) => {
  const child = question.child && state.children[question.child.id];
  return child && child.epoch === question.child?.epoch ? child : undefined;
};

/** Approval records that close a question (native `child_approvals.py`); `asked` opens one. */
const CLOSING_STEPS: ReadonlyMap<string, QuestionResult> = new Map([
  ['allowed', 'allowed'],
  ['denied', 'denied'],
  ['withdrawn', 'withdrawn'],
]);

/** What the child's record says about a question this view answered; only a different ending replaces the choice. */
function agreed(question: ChildQuestion, step: QuestionResult): QuestionResult {
  const kind = question.options.find((option) => option.id === question.choice)?.kind ?? '';
  return step === (kind.startsWith('allow') ? 'allowed' : 'denied') ? 'answered' : step;
}

/**
 * Read how settled questions of a child ended from its own approval records. Native asks one
 * question per child at a time, so a closing record belongs to the oldest question of that call
 * which was open before it and has none yet.
 */
export function resolveOutcomes(state: ChildRecordsState, childId: string, pageRead = false): ChildRecordsState {
  const child = state.children[childId];
  if (!child) return state;
  const ours = (question: ChildQuestion): boolean => childOf(state, question) === child;
  const claimed = new Set(state.questions.filter(ours).map((question) => question.outcomeSeq));
  /** Calls with an older question whose closing record is missing: a later one must not take it. */
  const unsettled = new Set<string>();
  const caughtUp = child.cursor >= child.knownSeq;
  let probing = false;
  const questions = state.questions.map((question) => {
    const { result: known } = question;
    const readable = known === 'closed' || known === 'unconfirmed' || known === 'answered';
    if (!ours(question) || !readable || question.outcomeSeq !== null) return question;
    const { openSeq, callId } = question;
    const record =
      openSeq === null || unsettled.has(callId)
        ? undefined
        : child.events.find(
            (event) =>
              event.kind === 'approval' &&
              event.seq > openSeq &&
              childId + ':' + event.callId === callId &&
              CLOSING_STEPS.has(event.step) &&
              !claimed.has(event.seq)
          );
    const step = record?.kind === 'approval' ? CLOSING_STEPS.get(record.step) : undefined;
    if (record && step) {
      claimed.add(record.seq);
      const result = question.result === 'answered' ? agreed(question, step) : step;
      return { ...question, result, outcomeSeq: record.seq, probes: -1 };
    }
    unsettled.add(callId);
    if (question.probes < 0) return question;
    const probes = question.probes + (pageRead ? 1 : 0);
    if (!child.live || probes >= MAX_PROBES || (child.end !== null && caughtUp)) return { ...question, probes: -1 };
    probing = true;
    return probes === question.probes ? question : { ...question, probes };
  });
  const changed = questions.some((question, index) => question !== state.questions[index]);
  if (!changed && probing === child.probing) return state;
  return { ...state, questions, children: { ...state.children, [childId]: { ...child, probing } } };
}

/** End a question for good. A child's question that closed without a known result has its records read. */
function settle(state: ChildRecordsState, question: ChildQuestion, result: QuestionResult): ChildRecordsState {
  const open = result === 'closed' || result === 'unconfirmed';
  const probes = open && question.openSeq !== null && childOf(state, question)?.live ? 0 : -1;
  const next = put(state, { ...question, status: 'settled', confirmed: false, problem: null, result, probes });
  return question.child && result !== 'replaced' ? resolveOutcomes(next, question.child.id) : next;
}

/** How a question that is no longer pending ended. This view's own answer may have done it if its reply was lost. */
const endOf = ({ status, problem }: ChildQuestion): QuestionResult =>
  status === 'checking' && problem === 'unconfirmed' ? 'unconfirmed' : 'closed';

/** A question was delivered or listed as pending. `seen` orders it against confirmations reads. */
export function onQuestion(state: ChildRecordsState, asked: Asked, seen: number): ChildRecordsState {
  if (state.removedQuestions.includes(asked.id)) return state;
  const known = findQuestion(state, asked.id);
  if (known) {
    // A settled instance never opens again, whatever a late frame or row says.
    if (known.status === 'settled') return state;
    // Listed again after an answer did not settle it: that answer had no effect.
    const reopened = known.status === 'checking' ? { status: 'open' as const, sent: false, choice: null } : {};
    return put(state, { ...known, ...reopened, confirmed: true, seen });
  }
  const fresh: ChildQuestion = {
    ...asked,
    status: 'open',
    confirmed: true,
    sent: false,
    removed: false,
    choice: null,
    problem: null,
    result: null,
    seen,
    openSeq: null,
    outcomeSeq: null,
    probes: -1,
  };
  const questions = [...state.questions, { ...fresh, openSeq: childOf(state, fresh)?.knownSeq ?? null }];
  while (questions.length > MAX_QUESTIONS) {
    const settled = questions.findIndex((question) => question.status === 'settled');
    if (settled < 0) break;
    questions.splice(settled, 1);
  }
  return { ...state, questions };
}

/** `confirmation.remove`: the Host took one instance back, whoever answered or withdrew it. */
export function onQuestionRemoved(state: ChildRecordsState, data: unknown): ChildRecordsState {
  if (!isRecord(data) || data.conversation_id !== state.conversationId) return state;
  const id = token(data.id);
  const question = findQuestion(state, id);
  if (!question) {
    // Never shown here: a read that is already on its way may still list it.
    return id && token(data.bindingId)
      ? { ...state, removedQuestions: [...state.removedQuestions, id].slice(-MAX_REMOVED) }
      : state;
  }
  if (question.status === 'settled') return state;
  // This view's own answer may be what consumed it; its reply says so.
  if (question.status === 'answering') return put(state, { ...question, removed: true });
  return settle(state, question, endOf(question));
}

/** The user chose an option. Only a confirmed open question of the current binding takes one. */
export function onAnswer(state: ChildRecordsState, id: string, optionId: string): ChildRecordsState {
  const question = findQuestion(state, id);
  if (question?.status !== 'open' || questionBlock(state, question) !== null) return state;
  if (!question.options.some((option) => option.id === optionId)) return state;
  return put(state, { ...question, status: 'answering', choice: optionId, sent: false, problem: null });
}

/** Ask for the pending questions again. Only a list requested from now on counts. */
export const requestQuestions = (state: ChildRecordsState): ChildRecordsState => ({
  ...state,
  questionsRead: { ...NO_QUESTIONS_READ, due: true },
});

export function onAnswered(state: ChildRecordsState, id: string | undefined, reply: HostReply): ChildRecordsState {
  const question = findQuestion(state, id);
  if (question?.status !== 'answering') return state;
  if (reply.kind === 'success') return settle(state, question, 'answered');
  const { status, code } = reply;
  // A 4xx other than a timeout says that the answer was not taken; anything else says nothing.
  const lost = status < 400 || status >= 500 || status === 408;
  if (question.removed) return settle(state, question, lost ? 'unconfirmed' : 'closed');
  const stale = question.child !== null && state.epoch !== null && question.child.epoch !== state.epoch;
  if (question.bindingId !== state.bindingId || stale) return settle(state, question, 'replaced');
  // Refused before the Host looked at the instance: it is still open.
  const untouched = status === 401 || status === 413 || status === 415 || status === 429;
  if (untouched || (status === 403 && code !== 'EXT_METHOD_DENIED')) {
    return put(state, { ...question, status: 'open', sent: false, choice: null, problem: 'notSent' });
  }
  // Consumed, expired or lost: only the list of pending questions can tell. The answer is not sent again.
  const problem = lost ? 'unconfirmed' : 'notSent';
  return requestQuestions(put(state, { ...question, status: 'checking', confirmed: false, problem }));
}

/** The confirmations read: every scoped row is pending, and what was open before it and is not listed is over. */
export function onQuestionsRead(state: ChildRecordsState, tag: RequestTag, reply: HostReply): ChildRecordsState {
  const { questionsRead: read } = state;
  if (read.request !== tag.id) return state;
  const rows = reply.kind === 'success' && Array.isArray(reply.data) ? reply.data.filter(isRecord) : undefined;
  if (!rows) {
    const retryAfterMs = reply.kind === 'failure' ? (reply.retryAfterMs ?? null) : null;
    const failures = read.failures + 1;
    return { ...state, questionsRead: { ...read, request: null, failures, retryScheduled: false, retryAfterMs } };
  }
  let next: ChildRecordsState = { ...state, questionsRead: { ...NO_QUESTIONS_READ, due: read.due } };
  const listed = new Set<unknown>();
  for (const row of rows) {
    listed.add(row.id);
    const asked = parseQuestionRow(row);
    if (asked) next = onQuestion(next, asked, tag.id);
  }
  for (const question of next.questions) {
    const judged = question.status === 'open' || question.status === 'checking';
    if (judged && !listed.has(question.id) && question.seen <= tag.id) next = settle(next, question, endOf(question));
  }
  return next;
}

/**
 * The answers and the read the transport should do next; neither uses a relay call slot.
 * The read waits for the subscription: a question removed before it would stay unnoticed.
 */
export function questionNeeds(
  state: ChildRecordsState,
  tagOf: (kind: RequestTag['kind'], key: string) => RequestTag
): ChildRecordsNeed[] {
  const needs: ChildRecordsNeed[] = [];
  for (const { id, callId, choice, status, sent } of state.questions) {
    if (status !== 'answering' || sent || choice === null) continue;
    const tag = { ...tagOf('answer', 'answer:' + id), questionId: id };
    needs.push({ kind: 'answer', tag, callId, body: { msg_id: id, data: choice } });
  }
  const { due, request, failures, retryScheduled, retryAfterMs } = state.questionsRead;
  if (request !== null) return needs;
  const subscribed = state.acked || (state.supported && !state.subscribable);
  if (due && subscribed) needs.push({ kind: 'questions', tag: tagOf('questions', 'questions') });
  else if (failures > 0 && failures <= MAX_QUESTION_RETRIES && !retryScheduled) {
    needs.push({ kind: 'questionsBackoff', failures, retryAfterMs });
  }
  return needs;
}

export const onAnswerSent = (state: ChildRecordsState, id: string | undefined): ChildRecordsState => {
  const question = findQuestion(state, id);
  return question ? put(state, { ...question, sent: true }) : state;
};

export const onQuestionsRequested = (state: ChildRecordsState, request: number): ChildRecordsState => ({
  ...state,
  questionsRead: { ...state.questionsRead, due: false, request, retryScheduled: false },
});

/** Removals may have been missed: nothing is answerable until it is listed again. */
export function unconfirmQuestions(state: ChildRecordsState): ChildRecordsState {
  if (!state.questions.some((question) => question.confirmed)) return state;
  return {
    ...state,
    questions: state.questions.map((question) => (question.confirmed ? { ...question, confirmed: false } : question)),
  };
}

/** Everything asked under a replaced binding or epoch is over. An answer on its way still gets its own reply. */
export function retireQuestions(
  state: ChildRecordsState,
  replaced: (question: ChildQuestion) => boolean
): ChildRecordsState {
  let next = state;
  for (const question of state.questions) {
    const pending = question.status === 'open' || question.status === 'checking';
    if (pending && replaced(question)) next = settle(next, question, 'replaced');
  }
  return next;
}

/** A snapshot gave the asking children a position to read their closing records from. */
export function placeQuestions(state: ChildRecordsState): ChildRecordsState {
  let changed = false;
  const questions = state.questions.map((question) => {
    if (question.status === 'settled' || question.openSeq !== null) return question;
    const openSeq = childOf(state, question)?.knownSeq;
    if (openSeq === undefined) return question;
    changed = true;
    return { ...question, openSeq };
  });
  return changed ? { ...state, questions } : state;
}
