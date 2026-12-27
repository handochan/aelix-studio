import { describe, expect, it } from 'vitest';
import {
  MAX_QUESTION_RETRIES,
  questionBlock,
  type ChildQuestion,
  type HostReply,
} from '@/renderer/services/runtime/ChildRecords';
import { Harness, discoveryFor, hostReply, seedReady, trace, type Wire } from '../../../fixtures/studio-93-s3';
import {
  CONVERSATION,
  EPOCH,
  NEW_EPOCH,
  approvalStep,
  questionFrame,
  toolCallOf,
} from '../../../fixtures/studio-93-s3/host';

const row = (id: string, seq = 5, extra: Wire = {}): Wire => ({
  id,
  parentToolCallId: 'call-1',
  profile: 'worker',
  state: 'running',
  end: null,
  seq,
  lowSeq: 1,
  ...extra,
});
const listOf = (children: Wire[], extra: Wire = {}): Wire => ({
  epoch: EPOCH,
  children,
  nextPage: null,
  childApprovals: true,
  notice: null,
  ...extra,
});
/** A subscribed chat with sub-a and sub-b running, as the approval traces assume. */
const ready = (extra: Wire = {}, relaySeq = 0): Harness =>
  seedReady({ relaySeq, list: listOf([row('sub-a', 4), row('sub-b', 6)], extra) });

const ok = (data: unknown): HostReply => ({ kind: 'success', data });
const fail = (status: number, code?: string): HostReply => ({ kind: 'failure', status, ...(code ? { code } : {}) });
const question = (harness: Harness, id: string): ChildQuestion => {
  const found = harness.state.questions.find((candidate) => candidate.id === id);
  if (!found) throw new Error('no question ' + id);
  return found;
};
const answerable = (harness: Harness, id: string): boolean =>
  question(harness, id).status === 'open' && questionBlock(harness.state, question(harness, id)) === null;
/** Answers the model wants to send now. */
const answersDue = (harness: Harness): unknown[] => harness.needs().filter((need) => need.kind === 'answer');

const ask = (harness: Harness, id: string, change?: (data: Wire) => void): void => {
  harness.dispatch({ type: 'stream', data: questionFrame(id, change) });
};
const childOf = (data: Wire): Wire => (toolCallOf(data)._meta as Record<string, Wire>)['aelix/child'];
const remove = (harness: Harness, id: string, bindingId = 'b-21'): void => {
  harness.dispatch({ type: 'questionRemoved', data: { conversation_id: CONVERSATION, bindingId, id } });
};
/** The confirmations rows of a trace's GET. */
const rowsOf = (id: string, index: number): Wire[] => (trace(id).frames[index].wire.body as { data: Wire[] }).data;
const readRows = (harness: Harness, rows: Wire[]): void => {
  harness.dispatch({ type: 'questionsRead', tag: harness.readQuestions(), reply: ok(rows) });
};

const line = (seq: number): Wire => ({ event: 'text', data: { id: 'sub-b', seq, epoch: EPOCH, text: 'line ' + seq } });
const hint = (harness: Harness, seq: number, extra: Wire = {}): void => {
  harness.dispatch({
    type: 'relay',
    bytes: 128,
    data: {
      conversationId: CONVERSATION,
      bindingId: 'b-21',
      relaySeq: harness.state.relaySeq + 1,
      method: '_aelix/session/children/activity',
      payload: { epoch: EPOCH, children: [{ id: 'sub-b', state: 'running', end: null, seq, ...extra }] },
    },
  });
};
/** The child whose records the model reads now, if any. */
const reading = (harness: Harness): string[] =>
  harness.needs().flatMap((need) => (need.kind === 'events' ? [need.payload.childId] : []));
/** Answer the model's own read of sub-b with `events`. */
const page = (harness: Harness, events: Wire[]): void => {
  const need = harness.needs().find((candidate) => candidate.kind === 'events');
  if (need?.kind !== 'events') throw new Error('no read due');
  harness.dispatch({ type: 'requestStarted', tag: need.tag });
  const last = Number((events[events.length - 1].data as { seq: number }).seq);
  const result = { epoch: EPOCH, events, nextSeq: last + 1, lowSeq: 1, gap: false, hasMore: false };
  harness.dispatch({ type: 'eventsRead', tag: need.tag, reply: ok({ result }) });
};

/** The socket was replaced and the binding discovered again; the new subscription is not live yet. */
const reconnect = (harness: Harness, bindingId = 'b-21'): void => {
  harness.dispatch({ type: 'transportLost' });
  const discover = harness.start('discover')!;
  harness.dispatch({ type: 'discovered', tag: discover, reply: hostReply(discoveryFor(bindingId)) });
};
const acknowledge = (harness: Harness): void => {
  harness.dispatch({ type: 'subscribeSent', attempt: harness.state.attempt, sent: true });
  harness.dispatch({ type: 'ack', data: { conversationId: CONVERSATION, bindingId: 'b-21', relaySeq: 0 } });
};

describe('S3 child approvals', () => {
  it.each(['allow-once', 'allow-always', 'reject-once'])(
    '%s: sends the one answer the trace shows and settles on its own choice',
    (id) => {
      const harness = ready().replay(trace(id));
      const pending = String((trace(id).frames[2].wire.data as Wire).msg_id);
      expect(harness.exchanges.get('http-2')).toMatchObject({ kind: 'answer', questionId: pending });
      expect(question(harness, pending)).toMatchObject({ status: 'settled', result: 'answered', choice: id });
      // The trace's late duplicate click never leaves the model.
      expect(harness.unsolicited).toEqual(['http-3']);
    }
  );

  it('names the asking child, its parent card, the tool and the original choices', () => {
    const harness = ready().replay(trace('allow-once'), { until: 2 });
    expect(question(harness, 'p-1')).toMatchObject({
      callId: 'sub-b:t9',
      child: { id: 'sub-b', epoch: EPOCH, profile: 'worker' },
      parentCardId: 'call-1',
      title: 'bash',
      input: { command: 'true' },
      options: [
        { id: 'allow-once', label: 'Allow once', kind: 'allow_once' },
        { id: 'allow-always', label: 'Allow for this agent', kind: 'allow_always' },
        { id: 'reject-once', label: 'Reject', kind: 'reject_once' },
      ],
    });
  });

  it('shows the file resolved against the child, live and recovered (owner-private-file-and-error)', () => {
    const source = trace('owner-private-file-and-error');
    const live = ready().replay(source, { from: 4, until: 4 });
    expect(question(live, 'p-24').paths).toEqual([source.expect.ownerRecoveredLocation]);
    const reloaded = ready();
    readRows(reloaded, rowsOf('owner-private-file-and-error', 6));
    expect(question(reloaded, 'p-24').paths).toEqual([source.expect.ownerRecoveredLocation]);
  });

  it('does not show a question that names its child incompletely as the parent’s own', () => {
    const harness = ready();
    ask(harness, 'p-1', (data) => {
      delete childOf(data).epoch;
    });
    expect(harness.state.questions).toEqual([]);
  });

  it('leaves permission frames without a binding to the ordinary card', () => {
    const harness = ready();
    ask(harness, 'p-1', (data) => {
      delete data.bindingId;
    });
    expect(harness.state.questions).toEqual([]);
  });

  it('closes only the withdrawn question and keeps the parent’s own open (withdraw-only-original)', () => {
    const harness = ready().replay(trace('withdraw-only-original'));
    const [stillPending] = trace('withdraw-only-original').expect.stillPending as string[];
    expect(question(harness, 'p-4').status).toBe('settled');
    expect(question(harness, stillPending)).toMatchObject({ child: null, status: 'open' });
    expect(answerable(harness, stillPending)).toBe(true);
    // The late Allow of the withdrawn instance is not sent.
    expect(harness.unsolicited).toEqual(['http-3']);
  });

  it('never answers a retired instance when its call ID recurs (composed-load-stop-and-reuse)', () => {
    const source = trace('composed-load-stop-and-reuse');
    const harness = new Harness(CONVERSATION);
    harness.dispatch({ type: 'discovered', tag: harness.start('discover')!, reply: hostReply(discoveryFor()) });
    harness.replay(source, { from: 16, until: 53 });
    // http-4 repeats the click on p-21 after p-22 asked about the same call.
    expect(harness.unsolicited).toEqual(['http-4']);
    expect(question(harness, 'p-21')).toMatchObject({ result: 'answered', choice: 'allow-once' });
    expect(question(harness, 'p-22').status).toBe('settled');
    expect(answerable(harness, 'p-23')).toBe(true);
  });

  it('offers no answer while the current snapshot says approvals are off', () => {
    const harness = ready({ childApprovals: false });
    ask(harness, 'p-1');
    expect(questionBlock(harness.state, question(harness, 'p-1'))).toBe('off');
    harness.answerQuestion('p-1', 'allow-once');
    expect(answersDue(harness)).toEqual([]);
  });

  it('offers no answer once the asking child has ended', () => {
    const harness = ready();
    ask(harness, 'p-1');
    hint(harness, 7, { state: 'stopped', end: 'stopped' });
    expect(questionBlock(harness.state, question(harness, 'p-1'))).toBe('ended');
    expect(harness.answerQuestion('p-1', 'allow-once')).toBeUndefined();
  });

  it('refuses an option the question did not offer', () => {
    const harness = ready();
    ask(harness, 'p-1');
    expect(harness.answerQuestion('p-1', 'allow-everything')).toBeUndefined();
    expect(question(harness, 'p-1').status).toBe('open');
  });

  it('keeps the same child ID under two parents apart', () => {
    const first = ready();
    const second = seedReady({
      conversationId: 'c-18',
      bindingId: 'b-22',
      list: { ...listOf([row('sub-b')]), epoch: NEW_EPOCH },
    });
    const other = questionFrame('p-9', (data) => {
      data.conversation_id = 'c-18';
      data.bindingId = 'b-22';
      childOf(data).epoch = NEW_EPOCH;
    });
    for (const harness of [first, second]) harness.dispatch({ type: 'stream', data: other });
    expect(first.state.questions).toEqual([]);
    expect(answerable(second, 'p-9')).toBe(true);
    first.dispatch({ type: 'stream', data: questionFrame('p-9') });
    remove(second, 'p-9', 'b-22');
    second.dispatch({ type: 'questionRemoved', data: { conversation_id: CONVERSATION, bindingId: 'b-21', id: 'p-9' } });
    expect(question(first, 'p-9').status).toBe('open');
    expect(question(second, 'p-9').status).toBe('open');
  });
});

describe('S3 approval replies', () => {
  const answering = (): { harness: Harness; tag: NonNullable<ReturnType<Harness['answerQuestion']>> } => {
    const harness = ready();
    ask(harness, 'p-1');
    return { harness, tag: harness.answerQuestion('p-1', 'allow-once')! };
  };

  it.each([
    ['a lost reply', fail(0)],
    ['a gateway timeout', fail(504)],
    ['a server error', fail(500)],
  ])('does not send the answer again after %s; it reads what is still open', (_name, reply) => {
    const { harness, tag } = answering();
    harness.dispatch({ type: 'answered', tag, reply });
    expect(question(harness, 'p-1')).toMatchObject({ status: 'checking', problem: 'unconfirmed' });
    expect(answersDue(harness)).toEqual([]);
    expect(harness.questionsDue()).toBe(true);
  });

  it('lets the user choose again only after the Host lists the question as open', () => {
    const { harness, tag } = answering();
    harness.dispatch({ type: 'answered', tag, reply: fail(0) });
    expect(harness.answerQuestion('p-1', 'reject-once')).toBeUndefined();
    readRows(harness, rowsOf('allow-once', 4));
    expect(question(harness, 'p-1')).toMatchObject({ status: 'open', problem: 'unconfirmed', choice: null });
    expect(harness.answerQuestion('p-1', 'reject-once')).toBeDefined();
  });

  it.each<[string, (harness: Harness) => void]>([
    ['is no longer listed', (harness) => readRows(harness, [])],
    ['is taken back', (harness) => remove(harness, 'p-1')],
  ])('keeps its own choice, unconfirmed, when the question %s after a lost reply', (_name, end) => {
    const { harness, tag } = answering();
    harness.dispatch({ type: 'answered', tag, reply: fail(0) });
    end(harness);
    expect(question(harness, 'p-1')).toMatchObject({
      status: 'settled',
      result: 'unconfirmed',
      choice: 'allow-once',
    });
  });

  it('does not claim an answer that turned out not to have arrived', () => {
    const { harness, tag } = answering();
    harness.dispatch({ type: 'answered', tag, reply: fail(0) });
    readRows(harness, rowsOf('allow-once', 4));
    remove(harness, 'p-1');
    expect(question(harness, 'p-1')).toMatchObject({ status: 'settled', result: 'closed', choice: null });
  });

  it('closes the question of the window that answered second, without another answer', () => {
    const { harness, tag } = answering();
    // The other window won; this one gets the trace's reply to the duplicate.
    harness.dispatch({ type: 'answered', tag, reply: hostReply(trace('allow-once').frames[11].wire) });
    expect(question(harness, 'p-1').status).toBe('checking');
    readRows(harness, []);
    expect(question(harness, 'p-1')).toMatchObject({ status: 'settled', result: 'closed' });
    expect(answersDue(harness)).toEqual([]);
  });

  it('keeps the question open when the Host refused the request before looking at it (missing-confirm-csrf)', () => {
    const { harness, tag } = answering();
    harness.dispatch({ type: 'answered', tag, reply: hostReply(trace('missing-confirm-csrf').frames[1].wire) });
    expect(question(harness, 'p-1')).toMatchObject({ status: 'open', problem: 'notSent', choice: null });
    expect(answerable(harness, 'p-1')).toBe(true);
    expect(answersDue(harness)).toEqual([]);
  });

  it.each([401, 413, 415, 429])('needs no list to know that a %i left the question open', (status) => {
    const { harness, tag } = answering();
    harness.dispatch({ type: 'answered', tag, reply: fail(status) });
    expect(question(harness, 'p-1')).toMatchObject({ status: 'open', problem: 'notSent', choice: null });
    expect(harness.questionsDue()).toBe(false);
  });

  it('takes its own accepted answer over the removal that arrives first', () => {
    const { harness, tag } = answering();
    remove(harness, 'p-1');
    expect(question(harness, 'p-1').status).toBe('answering');
    harness.dispatch({ type: 'answered', tag, reply: ok(undefined) });
    expect(question(harness, 'p-1')).toMatchObject({ status: 'settled', result: 'answered' });
  });

  it.each([
    ['unconfirmed', 'the reply was lost', fail(0)],
    ['unconfirmed', 'the reply timed out', fail(408)],
    ['closed', 'the answer was refused', fail(400)],
  ])('settles a question that was removed meanwhile as "%s" when %s', (result, _name, reply) => {
    const { harness, tag } = answering();
    remove(harness, 'p-1');
    harness.dispatch({ type: 'answered', tag, reply });
    expect(question(harness, 'p-1')).toMatchObject({ status: 'settled', result });
  });

  it('ignores a second click while the first answer is on its way', () => {
    const { harness } = answering();
    expect(harness.answerQuestion('p-1', 'reject-once')).toBeUndefined();
    expect(question(harness, 'p-1').choice).toBe('allow-once');
  });
});

describe('S3 pending questions after a reconnect', () => {
  it('answers nothing between the disconnect and the new list (recover-pending-after-disconnect)', () => {
    const source = trace('recover-pending-after-disconnect');
    const harness = ready().replay(source, { until: 2 });
    reconnect(harness);
    expect(questionBlock(harness.state, question(harness, 'p-5'))).toBe('reconnecting');
    expect(harness.answerQuestion('p-5', 'allow-once')).toBeUndefined();
    harness.replay(source, { socket: 'tab-2', from: 4 });
    expect(harness.unsolicited).toEqual([]);
    expect(question(harness, 'p-5')).toMatchObject({ status: 'settled', result: 'answered' });
  });

  it('first shows a question asked before the subscription from the read after the ACK (child-question-before-echo)', () => {
    const source = trace('child-question-before-echo');
    const harness = new Harness(CONVERSATION);
    harness.dispatch({ type: 'discovered', tag: harness.start('discover')!, reply: hostReply(discoveryFor()) });
    harness.replay(source, { from: 8, until: 9 });
    expect(harness.state.questions).toEqual([]);
    expect(harness.questionsDue()).toBe(true);
    harness.replay(source, { from: 10 });
    expect(harness.unsolicited).toEqual([]);
    expect(question(harness, 'p-25')).toMatchObject({ result: 'answered', choice: 'allow-once' });
  });

  it('lists the questions only once removals can reach it', () => {
    const harness = new Harness(CONVERSATION);
    harness.dispatch({ type: 'discovered', tag: harness.start('discover')!, reply: hostReply(discoveryFor()) });
    expect(harness.questionsDue()).toBe(false);
    acknowledge(harness);
    expect(harness.questionsDue()).toBe(true);
  });

  it('does not trust a list that was requested before the disconnect', () => {
    const harness = ready();
    ask(harness, 'p-1');
    const early = harness.readQuestions();
    reconnect(harness);
    harness.dispatch({ type: 'questionsRead', tag: early, reply: ok(rowsOf('allow-once', 4)) });
    expect(answerable(harness, 'p-1')).toBe(false);
    harness.dispatch({ type: 'questionsRead', tag: early, reply: ok([]) });
    expect(question(harness, 'p-1').status).toBe('open');
  });

  it('closes what is no longer listed after the reconnect', () => {
    const harness = ready();
    ask(harness, 'p-1');
    reconnect(harness);
    acknowledge(harness);
    readRows(harness, []);
    expect(question(harness, 'p-1')).toMatchObject({ status: 'settled', result: 'closed' });
  });

  it('retires every question of a replaced worker and never restores it (new-worker-saved-history)', () => {
    const harness = ready();
    ask(harness, 'p-4');
    harness.dispatch({ type: 'transportLost' });
    harness.replay(trace('new-worker-saved-history'), { from: 6, until: 17 });
    const retired = question(harness, 'p-4');
    expect(retired).toMatchObject({ status: 'settled', result: 'replaced' });
    expect(harness.answerQuestion('p-4', 'allow-once')).toBeUndefined();
    // A late row or frame of the old instance does not open it again.
    readRows(
      harness,
      rowsOf('allow-once', 4).map((entry) => ({ ...entry, id: 'p-4', bindingId: 'b-22' }))
    );
    expect(question(harness, 'p-4')).toEqual(retired);
    ask(harness, 'p-4');
    expect(question(harness, 'p-4')).toEqual(retired);
  });

  it('holds a question of a binding it has not discovered yet', () => {
    const harness = ready();
    ask(harness, 'p-9', (data) => {
      data.bindingId = 'b-22';
    });
    expect(questionBlock(harness.state, question(harness, 'p-9'))).toBe('reconnecting');
    expect(harness.answerQuestion('p-9', 'allow-once')).toBeUndefined();
    harness.settleTimers();
    harness.dispatch({ type: 'discovered', tag: harness.start('discover')!, reply: hostReply(discoveryFor('b-22')) });
    expect(answerable(harness, 'p-9')).toBe(true);
  });

  it.each([
    ['another worker took over', hostReply(discoveryFor('b-22'))],
    ['no task is left', fail(409, 'EXT_NO_LIVE_TASK')],
  ])('retires the parent’s own question at once when %s', (_name, reply) => {
    const harness = ready().replay(trace('withdraw-only-original'), { until: 1 });
    harness.dispatch({ type: 'transportLost' });
    harness.dispatch({ type: 'discovered', tag: harness.start('discover')!, reply });
    expect(question(harness, 'p-parent')).toMatchObject({ status: 'settled', result: 'replaced' });
  });

  it('settles an answer that was on its way when the worker was replaced without checking the new one', () => {
    const harness = ready();
    ask(harness, 'p-1');
    const tag = harness.answerQuestion('p-1', 'allow-once')!;
    reconnect(harness, 'b-22');
    harness.dispatch({ type: 'answered', tag, reply: fail(409, 'EXT_STALE_BINDING') });
    expect(question(harness, 'p-1')).toMatchObject({ status: 'settled', result: 'replaced' });
  });

  it('retires a question of an epoch the snapshot has replaced', () => {
    const harness = ready();
    ask(harness, 'p-1');
    harness.dispatch({
      type: 'relay',
      bytes: 64,
      data: {
        conversationId: CONVERSATION,
        bindingId: 'b-21',
        relaySeq: 1,
        method: '_aelix/session/children/activity',
        payload: { epoch: NEW_EPOCH, resync: true },
      },
    });
    const result = { ...listOf([row('sub-b', 1)]), epoch: NEW_EPOCH };
    harness.dispatch({ type: 'listed', tag: harness.start('list', {})!, reply: ok({ result }) });
    expect(question(harness, 'p-1')).toMatchObject({ status: 'settled', result: 'replaced' });
  });

  it('lets the snapshot catch up with a newer epoch before the question can be answered', () => {
    const harness = ready();
    ask(harness, 'p-1', (data) => {
      childOf(data).epoch = NEW_EPOCH;
    });
    expect(harness.state.phase).toBe('snapshot');
    expect(answerable(harness, 'p-1')).toBe(false);
    const result = { ...listOf([row('sub-b', 1)]), epoch: NEW_EPOCH };
    harness.dispatch({ type: 'listed', tag: harness.start('list', {})!, reply: ok({ result }) });
    expect(answerable(harness, 'p-1')).toBe(true);
  });

  it('does not retire a question asked after the list it is compared with was requested', () => {
    const harness = ready();
    hint(harness, 9, { state: 'paused' });
    const older = harness.start('list', {})!;
    ask(harness, 'p-1', (data) => {
      childOf(data).epoch = NEW_EPOCH;
    });
    harness.dispatch({ type: 'listed', tag: older, reply: ok({ result: listOf([row('sub-b')]) }) });
    expect(question(harness, 'p-1').status).toBe('open');
    // The older snapshot cannot know that epoch, so another one is read.
    expect(harness.needs()).toContainEqual(expect.objectContaining({ kind: 'list', payload: {} }));
  });
});

describe('S3 confirmations read', () => {
  it('lets a removal win over a list that was already on its way', () => {
    const harness = ready();
    const tag = harness.readQuestions();
    remove(harness, 'p-1');
    harness.dispatch({ type: 'questionsRead', tag, reply: ok(rowsOf('allow-once', 4)) });
    expect(harness.state.questions).toEqual([]);
  });

  it('keeps a question that arrived after the list was requested', () => {
    const harness = ready();
    const tag = harness.readQuestions();
    ask(harness, 'p-1');
    harness.dispatch({ type: 'questionsRead', tag, reply: ok([]) });
    expect(answerable(harness, 'p-1')).toBe(true);
  });

  it('keeps a listed question open even when its row cannot be read', () => {
    const harness = ready();
    ask(harness, 'p-1');
    readRows(harness, [{ id: 'p-1', bindingId: 'b-21', call_id: 'sub-b:t9', options: [], tool_call: null }]);
    expect(question(harness, 'p-1').status).toBe('open');
  });

  it('ignores rows of the ordinary cards, which carry no binding', () => {
    const harness = ready();
    const { bindingId: _binding, ...unbound } = rowsOf('allow-once', 4)[0];
    readRows(harness, [unbound]);
    expect(harness.state.questions).toEqual([]);
  });

  it('retries a failed read after backoff, then waits for the user', () => {
    const harness = ready();
    ask(harness, 'p-1');
    reconnect(harness);
    acknowledge(harness);
    for (let failure = 1; failure <= MAX_QUESTION_RETRIES + 1; failure += 1) {
      harness.dispatch({ type: 'questionsRead', tag: harness.readQuestions(), reply: fail(503) });
      harness.settleTimers();
    }
    expect(harness.questionsDue()).toBe(false);
    expect(answerable(harness, 'p-1')).toBe(false);
    harness.dispatch({ type: 'checkQuestions' });
    readRows(harness, rowsOf('allow-once', 4));
    expect(question(harness, 'p-1').confirmed).toBe(true);
  });

  it('is not sent for a runtime without S3', () => {
    const harness = new Harness(CONVERSATION).replay(trace('h1-request-only'));
    expect(harness.questionsDue()).toBe(false);
  });
});

describe('S3 outcome of a question settled elsewhere', () => {
  it.each(['allowed', 'denied', 'withdrawn'])('reads "%s" from the child’s own records, unopened', (name) => {
    const harness = ready();
    ask(harness, 'p-1');
    expect(reading(harness)).toEqual([]);
    remove(harness, 'p-1');
    expect(question(harness, 'p-1').result).toBe('closed');
    hint(harness, 7);
    expect(reading(harness)).toEqual(['sub-b']);
    page(harness, [line(1), line(2), line(3), line(4), line(5), approvalStep(6, 'asked'), approvalStep(7, name)]);
    expect(question(harness, 'p-1').result).toBe(name);
    // Nobody opened the records, so the reading stops here.
    hint(harness, 9);
    expect(reading(harness)).toEqual([]);
  });

  it('takes the outcome at once when the record arrived before the removal', () => {
    const harness = ready();
    ask(harness, 'p-1');
    harness.expand('sub-b');
    page(harness, [line(1), line(2), line(3), line(4), line(5), approvalStep(6, 'asked')]);
    hint(harness, 7);
    page(harness, [approvalStep(7, 'withdrawn')]);
    remove(harness, 'p-1');
    expect(question(harness, 'p-1').result).toBe('withdrawn');
  });

  it('takes neither an older record of the call nor one of another call', () => {
    const harness = ready();
    ask(harness, 'p-1');
    remove(harness, 'p-1');
    hint(harness, 10);
    const other = structuredClone(approvalStep(8, 'withdrawn'));
    (other.data as Wire).callId = 't8';
    const older = [line(1), line(2), approvalStep(3, 'asked'), approvalStep(4, 'denied'), line(5), line(6)];
    page(harness, [...older, line(7), other, approvalStep(9, 'asked'), approvalStep(10, 'allowed')]);
    expect(question(harness, 'p-1').result).toBe('allowed');
  });

  it('gives each instance of a repeated call its own outcome', () => {
    const harness = ready();
    ask(harness, 'p-21');
    remove(harness, 'p-21');
    // The next instance of the same call arrives before any record of the first was read.
    ask(harness, 'p-22');
    remove(harness, 'p-22');
    hint(harness, 9);
    const early = [line(1), line(2), line(3), line(4), line(5), approvalStep(6, 'asked')];
    page(harness, [...early, approvalStep(7, 'allowed'), approvalStep(8, 'asked'), approvalStep(9, 'withdrawn')]);
    expect(question(harness, 'p-21').result).toBe('allowed');
    expect(question(harness, 'p-22').result).toBe('withdrawn');
  });

  it('claims no outcome that may belong to an older question of the same call', () => {
    const harness = seedReady({ list: listOf([row('sub-a', 4)]) });
    // Asked and closed before the list knew the child, so its record has no known place.
    ask(harness, 'p-21');
    remove(harness, 'p-21');
    const result = listOf([row('sub-a', 4), row('sub-b', 6)]);
    harness.dispatch({ type: 'listed', tag: harness.start('list', {})!, reply: ok({ result }) });
    ask(harness, 'p-22');
    remove(harness, 'p-22');
    hint(harness, 10);
    const early = [1, 2, 3, 4, 5, 6].map(line);
    const first = [approvalStep(7, 'asked'), approvalStep(8, 'allowed')];
    page(harness, [...early, ...first, approvalStep(9, 'asked'), approvalStep(10, 'denied')]);
    expect(harness.state.questions.map((asked) => asked.result)).toEqual(['closed', 'closed']);
  });

  it('does not give a later instance the outcome of this view’s own answer', () => {
    const harness = ready();
    ask(harness, 'p-21');
    harness.dispatch({ type: 'answered', tag: harness.answerQuestion('p-21', 'allow-once')!, reply: ok(undefined) });
    ask(harness, 'p-22');
    remove(harness, 'p-22');
    hint(harness, 9);
    const early = [line(1), line(2), line(3), line(4), line(5), approvalStep(6, 'asked')];
    page(harness, [...early, approvalStep(7, 'allowed'), approvalStep(8, 'asked'), approvalStep(9, 'denied')]);
    expect(question(harness, 'p-21').result).toBe('answered');
    expect(question(harness, 'p-22').result).toBe('denied');
  });

  it('says so when native withdrew a question this view had answered, once its records are open', () => {
    const harness = ready();
    ask(harness, 'p-1');
    harness.dispatch({ type: 'answered', tag: harness.answerQuestion('p-1', 'allow-once')!, reply: ok(undefined) });
    hint(harness, 7);
    // The user knows what they answered, so nothing is read for it.
    expect(reading(harness)).toEqual([]);
    harness.expand('sub-b');
    page(harness, [
      line(1),
      line(2),
      line(3),
      line(4),
      line(5),
      approvalStep(6, 'asked'),
      approvalStep(7, 'withdrawn'),
    ]);
    expect(question(harness, 'p-1').result).toBe('withdrawn');
  });

  it('gives up after a few pages without the record', () => {
    const harness = ready();
    ask(harness, 'p-1');
    remove(harness, 'p-1');
    let pages = 0;
    for (let seq = 7; pages < 20 && (reading(harness).length > 0 || seq === 7); seq += 1) {
      page(harness, seq === 7 ? [1, 2, 3, 4, 5, 6].map(line) : [line(seq - 1)]);
      pages += 1;
      hint(harness, seq);
    }
    expect(pages).toBe(5);
    expect(question(harness, 'p-1')).toMatchObject({ result: 'closed', outcomeSeq: null });
  });

  it('reads what became of an answer whose reply was lost', () => {
    const harness = ready();
    ask(harness, 'p-1');
    harness.dispatch({ type: 'answered', tag: harness.answerQuestion('p-1', 'allow-once')!, reply: fail(0) });
    readRows(harness, []);
    hint(harness, 7);
    expect(reading(harness)).toEqual(['sub-b']);
    page(harness, [line(1), line(2), line(3), line(4), line(5), approvalStep(6, 'asked'), approvalStep(7, 'allowed')]);
    expect(question(harness, 'p-1').result).toBe('allowed');
  });

  it('does not read for the parent’s own question, which has no child records', () => {
    const harness = ready().replay(trace('withdraw-only-original'), { until: 1 });
    remove(harness, 'p-parent');
    hint(harness, 9);
    expect(question(harness, 'p-parent')).toMatchObject({ status: 'settled', result: 'closed' });
    expect(reading(harness)).toEqual([]);
  });
});
