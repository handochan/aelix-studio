import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createChildRecordsState,
  reduceChildRecords,
  selectChildRecordsNeeds,
  type ChildRecordsAction,
  type ChildRecordsNeed,
  type ChildRecordsState,
  type HostReply,
  type RequestTag,
} from '@/renderer/services/runtime/ChildRecords';

/** Pinned source of `studio-93-s3-v1.json` (see README.md). */
export const FIXTURE_SOURCE = {
  acpCommit: '2fca8d21b7b02635164274da3bb7e0aa159dc5cc',
  sha256: 'e91692d9b87429274493e9060cae0c095397825a2b806c86d0a1a86ddcc8eaa2',
} as const;

// `__dirname`, not `import.meta.url`: the jsdom project serves modules from a non-file URL.
const FILE = resolve(__dirname, 'studio-93-s3-v1.json');

export type Wire = Record<string, unknown>;
export type Frame = {
  from: string;
  to: string;
  wire: Wire;
  exchange?: string;
  generation?: string;
  socket?: string;
  client?: string;
  apply?: boolean;
};
export type Trace = {
  id: string;
  area: string;
  given: Record<string, unknown>;
  frames: Frame[];
  expect: Record<string, unknown>;
};

export const fixtureSha256 = (): string => createHash('sha256').update(readFileSync(FILE)).digest('hex');

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Same expansion as ACP's `tests/test_studio_93_s3_contract.py` `load_cases`. */
export function loadTraces(): Map<string, Trace> {
  const raw = JSON.parse(readFileSync(FILE, 'utf8')) as unknown[];
  const cases = new Map<string, Trace>();
  const expand = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(expand);
    if (!isObject(value)) return value;
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === '$utf8Fill') {
      const fill = value.$utf8Fill as { unit: string; count: number; asciiTail: string };
      return fill.unit.repeat(fill.count) + fill.asciiTail;
    }
    if (keys.length === 1 && keys[0] === '$textRun') {
      const run = value.$textRun as {
        id: string;
        epoch: string;
        first: number;
        count: number;
        even: string;
        odd: string;
      };
      return Array.from({ length: run.count }, (_, index) => {
        const seq = run.first + index;
        return { event: 'text', data: { id: run.id, seq, epoch: run.epoch, text: seq % 2 ? run.odd : run.even } };
      });
    }
    if ('$fixture' in value) {
      const [name, pointer] = String(value.$fixture).split('#/');
      let target: unknown = cases.get(name);
      for (const piece of pointer.split('/')) {
        const key = piece.replace(/~1/g, '/').replace(/~0/g, '~');
        target = Array.isArray(target) ? target[Number(key)] : (target as Record<string, unknown>)[key];
      }
      return structuredClone(target);
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]));
  };
  for (const entry of raw) {
    const trace = expand(entry) as Trace;
    cases.set(trace.id, trace);
  }
  return cases;
}

export const traces = loadTraces();
export const trace = (id: string): Trace => {
  const found = traces.get(id);
  if (!found) throw new Error('unknown trace ' + id);
  return found;
};

/** The frames a Studio socket observes: its own WS frames and every HTTP exchange. */
export const studioFrames = (source: Trace, socket = 'tab-1'): Frame[] =>
  source.frames.filter(
    (frame) =>
      (frame.from === 'studio' || frame.to === 'studio') &&
      (frame.socket === undefined || frame.socket === socket) &&
      (frame.client === undefined || frame.client === socket)
  );

/** A host HTTP response as the relay transport reports it. */
export function hostReply(wire: Wire): HostReply {
  const body = isObject(wire.body) ? wire.body : {};
  if (wire.status === 200 && body.success === true) return { kind: 'success', data: body.data };
  const details = isObject(body.details) ? body.details : {};
  return {
    kind: 'failure',
    status: Number(wire.status),
    ...(typeof body.code === 'string' ? { code: body.code } : {}),
    ...(typeof details.rpcCode === 'number' ? { rpcCode: details.rpcCode } : {}),
  };
}

const deepEqual = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);
/** Same members and values, whatever their order; a steer may leave its default `mode` out. */
const samePayload = (sent: Record<string, unknown>, traced: Record<string, unknown>): boolean => {
  const { mode = 'steer', ...rest } = traced;
  const expected: Record<string, unknown> = 'text' in traced ? { ...rest, mode } : traced;
  const keys = Object.keys(expected);
  return keys.length === Object.keys(sent).length && keys.every((key) => deepEqual(sent[key], expected[key]));
};

/** The action each request kind reports its reply with, as in the driver. */
const REPLIES = {
  discover: 'discovered',
  list: 'listed',
  events: 'eventsRead',
  write: 'written',
  lookup: 'lookedUp',
  questions: 'questionsRead',
  answer: 'answered',
} as const satisfies Record<RequestTag['kind'], ChildRecordsAction['type']>;

export type ReplayResult = {
  state: ChildRecordsState;
  /** Exchanges (or WS names) the fixture's Studio sent that the reducer did not ask for. */
  unsolicited: string[];
  /** Every action dispatched, in order. */
  actions: ChildRecordsAction[];
};

/**
 * Emulates the driver: consumes release/backoff needs like its timers, matches each
 * fixture request against the reducer's needs, and feeds each Host frame back. A write,
 * lookup or answer in a trace is the user's click: the model decides whether it is sent.
 */
export class Harness {
  state: ChildRecordsState;
  readonly unsolicited: string[] = [];
  readonly actions: ChildRecordsAction[] = [];
  /** Tags of the trace exchanges the model issued itself, by exchange label. */
  readonly exchanges = new Map<string, RequestTag>();

  constructor(start: ChildRecordsState | string) {
    this.state = typeof start === 'string' ? createChildRecordsState(start) : start;
  }

  dispatch(action: ChildRecordsAction): ChildRecordsState {
    this.actions.push(action);
    this.state = reduceChildRecords(this.state, action);
    return this.state;
  }

  /**
   * What the model asks for, without its confirmations read: most traces leave that
   * GET out, so `questionsDue` reports it separately.
   */
  needs(): ChildRecordsNeed[] {
    return selectChildRecordsNeeds(this.state).filter((need) => need.kind !== 'questions');
  }

  questionsDue(): boolean {
    return selectChildRecordsNeeds(this.state).some((need) => need.kind === 'questions');
  }

  /**
   * Run timers and fire-and-forget sends the way the driver would before the next request.
   * A release the trace does not show is allowed (`relay-sequence-gap` omits it).
   */
  settleTimers(): void {
    for (let step = 0; step < 16; step += 1) {
      const need = this.needs()[0];
      if (need?.kind === 'release') this.dispatch({ type: 'released' });
      else if (need?.kind === 'backoff') {
        this.dispatch({ type: 'backoffScheduled', attempt: need.attempt });
        this.dispatch({ type: 'retry', attempt: need.attempt });
      } else if (need?.kind === 'readBackoff') {
        const { epoch, childId, failures } = need;
        this.dispatch({ type: 'readBackoffScheduled', epoch, childId });
        this.dispatch({ type: 'readRetry', epoch, childId, failures });
      } else if (need?.kind === 'questionsBackoff') {
        this.dispatch({ type: 'questionsBackoffScheduled' });
        this.dispatch({ type: 'questionsRetry' });
      } else return;
    }
  }

  /** The user opens a child's records, which is what lets the model read it. */
  expand(childId: string, open = true): void {
    const child = this.state.children[childId];
    if (child && child.expanded !== open) this.dispatch({ type: 'expand', epoch: child.epoch, childId, open });
  }

  /** Answer an issued exchange with `reply` (a lost reply is `{kind:'failure', status: 0}`). */
  answer(exchange: string, reply: HostReply): void {
    const tag = this.exchanges.get(exchange);
    if (!tag) throw new Error('unknown exchange ' + exchange);
    this.dispatch({ type: REPLIES[tag.kind], tag, reply });
  }

  /** Take the model's own request of `kind` that `matches`, as the driver would. */
  private take(
    kind: RequestTag['kind'],
    matches: (need: ChildRecordsNeed) => boolean = () => true
  ): RequestTag | undefined {
    const need = selectChildRecordsNeeds(this.state).find((candidate) => candidate.kind === kind && matches(candidate));
    if (!need || !('tag' in need)) return undefined;
    this.dispatch({ type: 'requestStarted', tag: need.tag });
    return need.tag;
  }

  /** Read the open questions, asking first when the model has no read due (a reload or a second look). */
  readQuestions(): RequestTag {
    if (!this.questionsDue()) this.dispatch({ type: 'checkQuestions' });
    return this.take('questions')!;
  }

  /** The user's click on one option of a question; undefined when the model does not send it. */
  answerQuestion(questionId: string, optionId: string): RequestTag | undefined {
    this.dispatch({ type: 'answer', questionId, optionId });
    return this.take('answer', (need) => need.kind === 'answer' && need.body.msg_id === questionId);
  }

  /** The user's steer, stop or lookup, or the parent's wake; undefined when the model does not send it. */
  write(method: string, payload: Record<string, unknown>): RequestTag | undefined {
    const { requestId, epoch, childId, text } = payload as Record<string, string>;
    const kind = method.endsWith('/children/steer') ? 'steer' : method.endsWith('/children/stop') ? 'stop' : undefined;
    if (kind) {
      this.dispatch({ type: 'write', kind, requestId, epoch, childId, ...(kind === 'steer' ? { text } : {}) });
    } else if (method.endsWith('/requests/lookup')) {
      this.dispatch({ type: 'lookup', requestId });
      return this.take('lookup', (need) => need.kind === 'lookup' && samePayload(need.payload, payload));
    } else if (!method.endsWith('/children/notices')) return undefined;
    const write = kind ?? 'wake';
    return this.take(
      'write',
      (need) => need.kind === 'write' && need.write === write && samePayload(need.payload, payload)
    );
  }

  /**
   * Issue the reducer's own request for `kind`/`payload`, as a driver would. A read in
   * the trace means the user opened that child, so its child is expanded first.
   */
  start(kind: 'discover' | 'list' | 'events', payload?: Record<string, unknown>): RequestTag | undefined {
    if (kind === 'events' && typeof payload?.childId === 'string') this.expand(payload.childId);
    this.settleTimers();
    const need = this.needs().find(
      (candidate) =>
        candidate.kind === kind &&
        (kind === 'discover' || deepEqual((candidate as { payload: unknown }).payload, payload))
    ) as Extract<ChildRecordsNeed, { tag: RequestTag }> | undefined;
    if (!need) return undefined;
    this.dispatch({ type: 'requestStarted', tag: need.tag });
    return need.tag;
  }

  private request(frame: Frame): void {
    const wire = frame.wire;
    const path = String(wire.path ?? '');
    const label = frame.exchange ?? '';
    if (wire.http === 'GET') {
      if (path.endsWith('/messages')) return; // the ordinary history reads its own rows
      const tag = path.endsWith('/confirmations') ? this.readQuestions() : this.start('discover');
      if (tag) this.exchanges.set(label, tag);
      else this.unsolicited.push(label);
      return;
    }
    const body = isObject(wire.body) ? wire.body : {};
    if (path.endsWith('/confirm')) {
      const callId = decodeURIComponent(path.split('/').at(-2) ?? '');
      const asked = this.state.questions.find((question) => question.id === body.msg_id);
      const answer = asked?.callId === callId ? this.answerQuestion(asked.id, String(body.data)) : undefined;
      if (answer) this.exchanges.set(label, answer);
      else this.unsolicited.push(label);
      return;
    }
    const method = String(body.method ?? '');
    const kind = method.endsWith('/children/list') ? 'list' : method.endsWith('/children/events') ? 'events' : null;
    const payload = isObject(body.payload) ? body.payload : {};
    const tag = kind ? this.start(kind, payload) : this.write(method, payload);
    if (tag && tag.bindingId === body.bindingId) {
      this.exchanges.set(label, tag);
      return;
    }
    // Not requested by the reducer: recorded, and its reply is never applied.
    this.unsolicited.push(label);
  }

  private socket(frame: Frame): void {
    const name = frame.wire.name;
    if (name === 'conversation.unsubscribeAcpExtensions') {
      // A release the trace shows must be one the model asked for.
      if (this.needs()[0]?.kind === 'release') this.dispatch({ type: 'released' });
      else this.unsolicited.push(String(name));
      return;
    }
    this.settleTimers();
    if (name === 'conversation.subscribeAcpExtensions') {
      const need = this.needs().find((candidate) => candidate.kind === 'subscribe');
      if (need?.kind === 'subscribe') this.dispatch({ type: 'subscribeSent', attempt: need.attempt, sent: true });
      else this.unsolicited.push(String(name));
    }
  }

  /** Feed one Host-to-Studio frame. */
  receive(frame: Frame): void {
    const wire = frame.wire;
    if (frame.exchange !== undefined && 'status' in wire) {
      const tag = this.exchanges.get(frame.exchange);
      if (tag) this.dispatch({ type: REPLIES[tag.kind], tag, reply: hostReply(wire) });
      return;
    }
    const data = wire.data;
    switch (wire.name) {
      case 'conversation.acpExtensionsSubscribed':
        this.dispatch({ type: 'ack', data });
        return;
      case 'conversation.acpExtension':
        this.dispatch({ type: 'relay', data, bytes: new TextEncoder().encode(JSON.stringify(data)).length });
        return;
      case 'conversation.acpExtensionError':
        this.dispatch({ type: 'relayError', data });
        return;
      case 'message.stream':
        this.dispatch({ type: 'stream', data });
        return;
      case 'confirmation.remove':
        this.dispatch({ type: 'questionRemoved', data });
        return;
      default:
    }
  }

  /** Replay a trace's frames as one Studio socket sees them. */
  replay(source: Trace, options: { socket?: string; from?: number; until?: number } = {}): this {
    const frames = studioFrames(source, options.socket);
    for (const frame of frames) {
      const index = source.frames.indexOf(frame);
      if (options.from !== undefined && index < options.from) continue;
      if (options.until !== undefined && index > options.until) break;
      if (frame.from === 'studio') {
        if ('http' in frame.wire) this.request(frame);
        else this.socket(frame);
      } else {
        this.receive(frame);
      }
    }
    return this;
  }
}

/** The protected discovery reply of `h2-full`, under another binding if given. */
export function discoveryFor(bindingId = 'b-21'): Wire {
  const wire = structuredClone(trace('h2-full').frames[9].wire) as { body: { data: Record<string, unknown> } };
  wire.body.data.bindingId = bindingId;
  return wire as unknown as Wire;
}

type SeedOptions = {
  conversationId?: string;
  bindingId?: string;
  relaySeq?: number;
  /** The discovery reply to start from; every S3 operation by default. */
  discovery?: Wire;
  /** One complete `children/list` result. */
  list: Record<string, unknown>;
  /** Native-shaped `{event, data}` records per child, delivered as one page each. */
  events?: Record<string, Wire[]>;
};

/** Drive a fresh model to a ready snapshot with some records already shown. */
export function seedReady(options: SeedOptions): Harness {
  const conversationId = options.conversationId ?? 'c-17';
  const bindingId = options.bindingId ?? 'b-21';
  const harness = new Harness(conversationId);
  const discover = harness.start('discover')!;
  const discovery = options.discovery ?? discoveryFor(bindingId);
  harness.dispatch({ type: 'discovered', tag: discover, reply: hostReply(discovery) });
  harness.dispatch({ type: 'subscribeSent', attempt: harness.state.attempt, sent: true });
  harness.dispatch({ type: 'ack', data: { conversationId, bindingId, relaySeq: options.relaySeq ?? 0 } });
  // Nothing is pending yet: the read that follows every ACK.
  const none: HostReply = { kind: 'success', data: [] };
  harness.dispatch({ type: 'questionsRead', tag: harness.readQuestions(), reply: none });
  const list = harness.start('list', {})!;
  harness.dispatch({ type: 'listed', tag: list, reply: { kind: 'success', data: { result: options.list } } });
  for (const [childId, events] of Object.entries(options.events ?? {})) {
    harness.expand(childId);
    const need = harness
      .needs()
      .find((candidate) => candidate.kind === 'events' && candidate.payload.childId === childId);
    if (need?.kind !== 'events') throw new Error('no read due for ' + childId);
    harness.dispatch({ type: 'requestStarted', tag: need.tag });
    const last = Number((events[events.length - 1].data as { seq: number }).seq);
    const result = {
      epoch: String(options.list.epoch),
      events,
      nextSeq: last + 1,
      lowSeq: 1,
      gap: false,
      hasMore: false,
    };
    harness.dispatch({ type: 'eventsRead', tag: need.tag, reply: { kind: 'success', data: { result } } });
  }
  return harness;
}
