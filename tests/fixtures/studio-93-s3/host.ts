import type { IMessageAcpToolCall } from '@/common/chat/chatLib';
import type { ChildRecordsTransport, HostReply, RelayCallBody } from '@/renderer/services/runtime/ChildRecords';
import { discoveryFor, hostReply, trace, type Wire } from './index';

export const EPOCH = 'bb91de8c2a574845aefc7348cd6cf1ea';
export const NEW_EPOCH = '21b911dd903b4a0581ac4abe714ecb2f';
export const CONVERSATION = 'c-17';

const pageEvents = (index: number): Wire[] =>
  (trace('events-two-children').frames[index].wire.body as { data: { result: { events: Wire[] } } }).data.result
    .events as Wire[];
/** `events-two-children`: sub-a through seq 4 (one text) and sub-b through seq 6 (a text and tool t9). */
export const EVENTS: Record<string, Wire[]> = {
  'sub-a': [...pageEvents(5), ...pageEvents(11)],
  'sub-b': [...pageEvents(17), ...pageEvents(23), ...pageEvents(29)],
};

/** One row of the child list; running sub-a and sub-b by default. */
export const childRow = (id: string, extra: Wire = {}): Wire => ({
  id,
  parentToolCallId: 'call-1',
  profile: 'worker',
  state: 'running',
  end: null,
  seq: 4,
  lowSeq: 1,
  ...extra,
});
export const ROWS = [childRow('sub-a'), childRow('sub-b', { parentToolCallId: null, seq: 6 })];

export const ok = (result: unknown): HostReply => ({ kind: 'success', data: { result } });
export const fail = (status: number, code?: string): HostReply => ({
  kind: 'failure',
  status,
  ...(code ? { code } : {}),
});

type HostOptions = {
  discovery?: Wire;
  epoch?: string;
  rows?: Wire[];
  /** Side fields of the child list. */
  list?: Wire;
  events?: Record<string, Wire[]>;
  /** Answers to the first child reads. */
  failReads?: HostReply[];
};
/** Reply of a request the test settles itself; `undefined` keeps the Host's own answer. */
type Reply = HostReply | Promise<HostReply> | undefined;

/**
 * A Host for DOM tests. It answers discovery, the ACK, the list, every child read and the
 * pending confirmations at once. Its fields are live: a test changes what it lists, decides
 * what a write or answer gets, and delivers frames.
 */
export function createHost(options: HostOptions = {}) {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const failures = [...(options.failReads ?? [])];
  const host = {
    epoch: options.epoch ?? EPOCH,
    rows: options.rows ?? ROWS,
    list: options.list ?? {},
    /** Every child's own events. */
    events: options.events ?? EVENTS,
    /** Rows of the confirmations GET, or another reply to it. */
    pending: [] as Wire[] | HostReply | Promise<HostReply>,
    discoveries: 0,
    /** Relay calls in order. */
    calls: [] as RelayCallBody[],
    /** Children whose records were read. */
    reads: [] as string[],
    /** Confirmations POSTed. */
    answers: [] as { callId: string; body: { msg_id: string; data: string } }[],
    onDiscover: (): Reply => undefined,
    onWrite: (_body: RelayCallBody): Reply => undefined,
    onAnswer: (): Reply => undefined,
    /** Deliver one WebSocket frame. */
    emit: (name: string, data?: unknown): void => {
      listeners.get(name)?.forEach((listener) => listener(data));
    },
    /** Relay writes and lookups of `method`, by its last name. */
    sent: (method: string): Wire[] =>
      host.calls.filter((call) => call.method.endsWith('/' + method)).map((call) => call.payload),
    relaySeq: 0,
    /** Deliver one relay notification. */
    notify: (method: 'activity' | 'notice', payload: Wire): void => {
      host.relaySeq += 1;
      host.emit('conversation.acpExtension', {
        conversationId: CONVERSATION,
        bindingId: 'b-21',
        relaySeq: host.relaySeq,
        method: '_aelix/session/children/' + method,
        payload,
      });
    },
  };
  const read = (payload: Record<string, unknown>): HostReply => {
    const id = String(payload.childId);
    host.reads.push(id);
    const failure = failures.shift();
    if (failure) return failure;
    const own = host.events[id] ?? [];
    const { epoch } = host;
    const after = Number(payload.afterSeq ?? 0);
    const rest = own
      .map((event) => ({ ...event, data: { ...(event.data as Wire), epoch } }))
      .filter((event) => Number((event.data as Wire).seq) > after);
    return ok({ epoch, events: rest, nextSeq: own.length + 1, lowSeq: 1, gap: false, hasMore: false });
  };
  const transport: ChildRecordsTransport = {
    discover: async () => {
      host.discoveries += 1;
      return host.onDiscover() ?? hostReply(options.discovery ?? discoveryFor());
    },
    call: async (_conversationId, body) => {
      host.calls.push(body);
      const { method, payload } = body;
      if (method.endsWith('/children/list')) {
        const { epoch, rows } = host;
        return ok({ epoch, children: rows, nextPage: null, childApprovals: true, notice: null, ...host.list });
      }
      if (method.endsWith('/children/events')) return read(payload);
      const own = method.endsWith('/steer') ? ok({ outcome: 'queued' }) : ok({ state: 'running' });
      return host.onWrite(body) ?? own;
    },
    confirmations: async () =>
      Array.isArray(host.pending) ? { kind: 'success', data: structuredClone(host.pending) } : host.pending,
    confirm: async (_conversationId, callId, body) => {
      host.answers.push({ callId, body });
      return host.onAnswer() ?? { kind: 'success', data: undefined };
    },
    send: (name, data) => {
      if (name === 'conversation.subscribeAcpExtensions') {
        queueMicrotask(() =>
          host.emit('conversation.acpExtensionsSubscribed', { ...(data as Wire), relaySeq: host.relaySeq })
        );
      }
      return true;
    },
    listen: (name, listener) => {
      const set = listeners.get(name) ?? new Set();
      set.add(listener);
      listeners.set(name, set);
      return () => set.delete(listener);
    },
  };
  return Object.assign(host, { transport });
}

export const card = (id: string, meta: Record<string, unknown>, update: Wire = {}): IMessageAcpToolCall =>
  ({
    id,
    type: 'acp_tool_call',
    conversation_id: CONVERSATION,
    msg_id: id,
    content: {
      session_id: 's-42',
      _meta: meta,
      update: {
        sessionUpdate: 'tool_call_update',
        tool_call_id: id,
        title: 'agent',
        kind: 'execute',
        status: 'completed',
        content: [],
        ...update,
      },
    },
  }) as IMessageAcpToolCall;

const progress = (ids: string[]) => ({
  version: 1,
  children: ids.map((id) => ({ id, profile: 'worker', state: 'running' })),
});

/** The parent's `agent` call that launched `ids`. */
export const parentCard = (
  id = 'call-1',
  ids = ['sub-a'],
  child: Record<string, unknown> = { id: 'sub-a', epoch: EPOCH, seq: 1, event: 'state' },
  update: Wire = {}
): IMessageAcpToolCall => card(id, { 'aelix/subagents': progress(ids), 'aelix/child': child }, update);

/** ACP's own card for sub-b, which no parent call launched. */
export const childCard = card(
  'aelix-child:sub-b',
  { 'aelix/child': { id: 'sub-b', epoch: EPOCH, seq: 1, event: 'state' } },
  { title: 'agent worker' }
);

/** The live frame of sub-b's question in the `allow-once` trace, as instance `id`. */
export function questionFrame(id: string, change: (data: Wire) => void = () => {}): Wire {
  const frame = structuredClone(trace('allow-once').frames[2].wire.data) as Wire;
  frame.msg_id = id;
  change(frame);
  return frame;
}
/** The same question as the confirmations GET lists it. */
export const questionRow = (id: string): Wire => ({
  ...(trace('allow-once').frames[4].wire.body as { data: Wire[] }).data[0],
  id,
});
/** A question's tool call, to change what it asks for. */
export const toolCallOf = (frame: Wire): Wire => (frame.data as { tool_call: Wire }).tool_call;
/** One approval record of sub-b's call t9. */
export const approvalStep = (seq: number, step: string): Wire => ({
  event: 'approval',
  data: { id: 'sub-b', seq, epoch: EPOCH, callId: 't9', toolName: 'bash', step },
});

/** Run every microtask and zero-delay timer that is due. */
export const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
