import { describe, expect, it } from 'vitest';
import {
  isChildCard,
  presentCardChildren,
  readCardChild,
} from '@/renderer/pages/conversation/Messages/acp/SubagentProgress/cardChildren';
import type { HostReply, RequestTag } from '@/renderer/services/runtime/ChildRecords';
import { Harness, type Wire } from '../../../fixtures/studio-93-s3';
import { CONVERSATION } from '../../../fixtures/studio-93-s3/host';
import captured from '../../../fixtures/studio-93-s3/acp-native.json';

/**
 * What ACP and a released worker really answered (see `acp-native.json` in the fixture README).
 * The Host passes these payloads through unchanged; only its envelopes are added here.
 */
type Exchange = { request: string; payload: Wire; result?: Wire; error?: { code: number } };
type Permission = {
  sessionId: string;
  toolCall: { toolCallId: string; rawInput: Wire; locations: Wire[]; _meta: Wire } & Wire;
  options: { optionId: string; name: string; kind: string }[];
};
const recorded = captured.exchanges as unknown as (Partial<Exchange> & { permission?: Permission })[];
const exchanges = recorded.filter((entry): entry is Exchange => entry.request !== undefined);
const permission = recorded.find((entry) => entry.permission)!.permission!;
const all = (request: string): Exchange[] => exchanges.filter((entry) => entry.request === request);
const lists = all('children/list').map(({ result }) => result as Wire);
const bindingId = captured.echo.bindingId;
const { epoch } = lists[0] as { epoch: string };
/** The child that is stopped later, and the one that asks before it writes a file. */
const [stopped, writer] = lists[0].children as { id: string; parentToolCallId: string }[];

const replyOf = ({ result, error }: Exchange): HostReply =>
  result
    ? { kind: 'success', data: { result } }
    : { kind: 'failure', status: 422, code: 'EXT_AGENT_ERROR', rpcCode: error?.code };
const eventsOf = (childId: string): Exchange[] =>
  all('children/events').filter(({ payload }) => payload.childId === childId);
type Recorded = { event: string; data: Wire & { seq: number } };
const eventsIn = ({ result }: Exchange): Recorded[] => (result as { events: Recorded[] }).events;
/** Deliver what the runtime pushed to this binding. */
const push = (harness: Harness, frames: { method: string; payload: unknown }[]): void => {
  for (const { method, payload } of frames) {
    const relaySeq = harness.state.relaySeq + 1;
    harness.dispatch({
      type: 'relay',
      bytes: 128,
      data: { conversationId: CONVERSATION, bindingId, relaySeq, method, payload },
    });
  }
};
const list = (harness: Harness, result: Wire): void => {
  const tag = harness.start('list', {});
  if (!tag) throw new Error('no list due');
  harness.dispatch({ type: 'listed', tag, reply: { kind: 'success', data: { result } } });
};
/** The runtime asks for a new list, and gets `result`. */
const relist = (harness: Harness, result: Wire): void => {
  push(harness, [{ method: '_aelix/session/children/activity', payload: { epoch, resync: true } }]);
  list(harness, result);
};
/** A chat on the captured binding, with the first list applied. */
function open(first: Wire = lists[0]): Harness {
  const harness = new Harness(CONVERSATION);
  const data = { version: 1, ...captured.echo };
  harness.dispatch({ type: 'discovered', tag: harness.start('discover')!, reply: { kind: 'success', data } });
  harness.dispatch({ type: 'subscribeSent', attempt: harness.state.attempt, sent: true });
  harness.dispatch({ type: 'ack', data: { conversationId: CONVERSATION, bindingId, relaySeq: 0 } });
  list(harness, first);
  return harness;
}
const read = (harness: Harness, page: Exchange): void => {
  const need = harness.needs().find((candidate) => candidate.kind === 'events');
  if (need?.kind !== 'events') throw new Error('no read due');
  harness.dispatch({ type: 'requestStarted', tag: need.tag });
  harness.dispatch({ type: 'eventsRead', tag: need.tag, reply: replyOf(page) });
};

/** Read the writing child's records: first what it had when it asked, then everything. */
const readWriter = (harness: Harness): void => {
  const [early, complete] = eventsOf(writer.id);
  read(harness, early);
  push(harness, captured.pushed);
  const events = eventsIn(complete).filter(({ data }) => data.seq > 5);
  read(harness, { ...complete, result: { ...complete.result, events } });
};

describe('real ACP replies', () => {
  it('lists each child on the card ACP opened, however long that card’s ID is', () => {
    const harness = open();
    expect(harness.state).toMatchObject({ phase: 'ready', childApprovals: true, conflicts: 0 });
    for (const { id, parentToolCallId } of [stopped, writer]) {
      expect(parentToolCallId.length).toBeGreaterThan(256);
      const card = captured.cards.find(({ toolCallId, _meta }) => toolCallId === parentToolCallId && _meta)!;
      expect(isChildCard(card.toolCallId, card._meta)).toBe(true);
      const { byId, extra } = presentCardChildren(
        harness.state,
        card.toolCallId,
        [id],
        readCardChild(card._meta).epoch
      );
      expect(byId[id]).toMatchObject({ id, profile: 'worker', state: 'running', end: null, live: true });
      expect(extra).toEqual([]);
    }
  });

  it('takes a record without an end for a running child, and its hashed parent for no conflict', () => {
    const harness = open();
    harness.expand(writer.id);
    const states = eventsIn(eventsOf(writer.id)[0]).filter(({ event }) => event === 'state');
    expect(states.map(({ data }) => ['end' in data, String(data.parentToolCallId).slice(0, 2)])).toEqual(
      states.map(() => [false, 'h:'])
    );
    read(harness, eventsOf(writer.id)[0]);
    expect(harness.state.children[writer.id]).toMatchObject({
      cursor: 5,
      state: 'running',
      end: null,
      cardId: writer.parentToolCallId,
    });
    relist(harness, lists[0]);
    expect(harness.state.conflicts).toBe(0);
  });

  it('does not drop a page over a call ID a provider chose freely, or a child without a name', () => {
    const nameless = structuredClone(lists[0]) as { children: Wire[] };
    for (const row of nameless.children) row.profile = '';
    const harness = open(nameless);
    expect(harness.state.children[writer.id]).toMatchObject({ profile: null, live: true });
    harness.expand(writer.id);
    const spoken = JSON.stringify(eventsOf(writer.id)[0]).replaceAll('call_write_3', 'call 쓰기 3');
    read(harness, JSON.parse(spoken) as Exchange);
    expect(harness.state.children[writer.id]).toMatchObject({ cursor: 5, read: 'open' });
  });

  it('shows the finished child’s tool, approval, text and end', () => {
    const harness = open();
    harness.expand(writer.id);
    readWriter(harness);
    relist(harness, lists[1]);
    expect(harness.state.conflicts).toBe(0);
    const child = presentCardChildren(harness.state, writer.parentToolCallId, [writer.id]).byId[writer.id];
    expect(child).toMatchObject({ state: 'done', end: 'completed' });
    expect(child.items.filter(({ kind }) => kind !== 'state')).toEqual([
      expect.objectContaining({ kind: 'tool', name: 'write', args: 'child.txt', status: 'ok' }),
      expect.objectContaining({ kind: 'approval', toolName: 'write', step: 'asked' }),
      expect.objectContaining({ kind: 'approval', toolName: 'write', step: 'allowed' }),
      expect.objectContaining({ kind: 'text', text: 'CHILD_DONE wrote' }),
    ]);
  });

  it('shows the child’s question with its card and file, and reads how it ended', () => {
    const harness = open();
    const { toolCallId, rawInput, ...call } = permission.toolCall;
    const options = permission.options.map(({ optionId, ...option }) => ({ option_id: optionId, ...option }));
    // The Host's own spelling of the same request, as the `allow-once` example pairs them.
    const data = {
      session_id: permission.sessionId,
      tool_call: { tool_call_id: toolCallId, raw_input: rawInput, ...call },
      options,
    };
    const frame = {
      conversation_id: CONVERSATION,
      bindingId,
      msg_id: 'p-1',
      turn_id: '',
      type: 'acp_permission',
      data,
    };
    push(
      harness,
      captured.pushed.filter(({ payload }) => payload.children?.every(({ seq }) => seq <= 5))
    );
    harness.dispatch({ type: 'stream', data: frame });
    expect(harness.state.questions).toEqual([
      expect.objectContaining({
        child: { id: writer.id, epoch, profile: 'worker' },
        parentCardId: writer.parentToolCallId,
        paths: ['/workspace/child.txt'],
        input: { path: 'child.txt', content: 'child' },
        status: 'open',
      }),
    ]);
    expect(harness.state.questions[0].options.map(({ id }) => id)).toEqual([
      'allow-once',
      'allow-always',
      'reject-once',
    ]);
    harness.dispatch({ type: 'questionRemoved', data: { conversation_id: CONVERSATION, bindingId, id: 'p-1' } });
    readWriter(harness);
    expect(harness.state.questions[0]).toMatchObject({ status: 'settled', result: 'allowed' });
  });

  const REQUEST = '019aa111-0000-7000-8000-0000000000b1';
  const write = (harness: Harness, name: string): RequestTag => {
    const line = name === 'steer' ? { text: 'Only check the table' } : {};
    const payload = { epoch, childId: stopped.id, requestId: REQUEST, ...line };
    const tag = harness.write('_aelix/session/children/' + name, payload);
    if (!tag) throw new Error('nothing was sent');
    return tag;
  };
  it.each([
    ['steer', 0, 'accepted', null],
    ['steer', 1, 'refused', 'stale'],
    ['stop', 0, 'accepted', null],
    ['stop', 1, 'refused', 'ended'],
    ['stop', 2, 'refused', 'unavailable'],
  ])('settles its %s reply %i as %s (%s)', (name, index, status, reason) => {
    const harness = open();
    harness.dispatch({ type: 'written', tag: write(harness, name), reply: replyOf(all('children/' + name)[index]) });
    expect(harness.state.receipts).toEqual([expect.objectContaining({ kind: name, status, reason })]);
  });

  it.each([
    [0, { status: 'accepted', lookup: 'idle' }],
    [1, { status: 'unknown', lookup: 'unconfirmed' }],
  ])('settles an uncertain steer from its lookup reply %i', (index, settled) => {
    const harness = open();
    harness.dispatch({ type: 'written', tag: write(harness, 'steer'), reply: { kind: 'failure', status: 0 } });
    const tag = harness.write('_aelix/session/requests/lookup', { requestId: REQUEST })!;
    harness.dispatch({ type: 'lookedUp', tag, reply: replyOf(all('requests/lookup')[index]) });
    expect(harness.state.receipts).toEqual([expect.objectContaining(settled)]);
  });

  it('wakes the idle parent once with the key ACP announced', () => {
    const harness = open();
    harness.dispatch({ type: 'parent', idle: true });
    push(harness, captured.pushed);
    const [wake] = all('children/notices');
    const tag = harness.write('_aelix/session/children/notices', wake.payload)!;
    harness.dispatch({ type: 'written', tag, reply: replyOf(wake) });
    list(harness, lists.at(-1)!);
    expect(harness.state).toMatchObject({ wake: null, usedWakes: [wake.payload.requestId], receipts: [] });
    expect(harness.needs()).toEqual([]);
  });
});
