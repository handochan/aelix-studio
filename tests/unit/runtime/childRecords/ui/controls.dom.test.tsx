import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ChildRecordsProvider } from '@/renderer/pages/conversation/Messages/acp/SubagentProgress';
import MessageToolGroupSummary from '@/renderer/pages/conversation/Messages/components/MessageToolGroupSummary';
import { notifyConversationRuntimeReady } from '@/renderer/pages/conversation/utils/ensureConversationRuntime';
import type { HostReply } from '@/renderer/services/runtime/ChildRecords';
import { discoveryFor, hostReply, trace } from '../../../../fixtures/studio-93-s3';
import {
  CONVERSATION,
  EPOCH,
  NEW_EPOCH,
  childRow,
  createHost,
  fail,
  ok,
  parentCard,
  settled,
} from '../../../../fixtures/studio-93-s3/host';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en-US' },
    t: (key: string, args?: Record<string, unknown>) =>
      args && Object.keys(args).length > 0
        ? `${key}(${Object.entries(args)
            .map(([name, value]) => `${name}=${String(value)}`)
            .join(',')})`
        : key,
  }),
}));
vi.mock('@/common', () => ({ ipcBridge: { database: { getConversationMessage: { invoke: vi.fn() } } } }));
vi.mock('@/renderer/components/media/LocalImageView', () => ({ default: () => null }));

const CONTROLS = 'acp.subagents.controls.';
const BOTH = [childRow('sub-a'), childRow('sub-b')];

type Host = ReturnType<typeof createHost>;

/** A chat with one parent card that launched sub-a and sub-b. */
async function openChat(host: Host): Promise<void> {
  render(
    <ChildRecordsProvider conversationId={CONVERSATION} enabled transport={host.transport}>
      <MessageToolGroupSummary messages={[parentCard('call-1', ['sub-a', 'sub-b'])]} />
    </ChildRecordsProvider>
  );
  await waitFor(() => expect(screen.getAllByRole('button', { name: /records\.show/ })).toHaveLength(2));
}
const row = (id: string) =>
  within(screen.getAllByRole('listitem').find((element) => element.getAttribute('data-subagent-id') === id)!);
const steerButton = (id: string) => row(id).queryByRole('button', { name: /controls\.steer\.label/ });
const stopButton = (id: string) => row(id).queryByRole('button', { name: /controls\.stop\.label/ });
const editor = (id: string) => row(id).queryByRole('textbox') as HTMLTextAreaElement | null;
const sendButton = (id: string) => row(id).getByRole('button', { name: 'common.send' });
const type = (id: string, text: string): void => {
  if (!editor(id)) fireEvent.click(steerButton(id)!);
  fireEvent.change(editor(id)!, { target: { value: text } });
};
const pressEnter = (id: string): void => {
  fireEvent.keyDown(editor(id)!, { key: 'Enter' });
};
/** Deliver frames, or let settled replies reach the page. */
const deliver = (frames: () => void = () => {}): Promise<void> =>
  act(async () => {
    frames();
    await settled();
  });
/** A reply the test sends when it likes. */
function held() {
  let resolve: (reply: HostReply) => void = () => {};
  const reply = new Promise<HostReply>((done) => {
    resolve = done;
  });
  return { reply, send: (value: HostReply) => deliver(() => resolve(value)) };
}

describe('S3 child controls', () => {
  it.each([
    ['write-fence-unproven', [false, false]],
    ['write-fence-stop-only', [false, true]],
    ['h2-full', [true, true]],
  ])('%s: shows only the operations discovery advertises', async (id, shown) => {
    await openChat(createHost({ discovery: trace(id).frames[9].wire, rows: BOTH }));
    expect([steerButton('sub-a') !== null, stopButton('sub-a') !== null]).toEqual(shown);
  });

  it('shows no stop where only messages are offered', async () => {
    const discovery = discoveryFor();
    const offer = (discovery.body as { data: { requests: string[] } }).data;
    offer.requests = offer.requests.filter((name) => !name.endsWith('/children/stop'));
    await openChat(createHost({ discovery, rows: BOTH }));
    expect([steerButton('sub-a') !== null, stopButton('sub-a') !== null]).toEqual([true, false]);
  });

  it('has no control for a child that has ended', async () => {
    await openChat(createHost({ rows: [childRow('sub-a', { state: 'done', end: 'completed' }), childRow('sub-b')] }));
    expect([steerButton('sub-a'), stopButton('sub-a')]).toEqual([null, null]);
    expect(stopButton('sub-b')).toBeEnabled();
  });

  it('says why a starting child takes no message, and still lets the user stop it', async () => {
    const host = createHost({ rows: [childRow('sub-a', { state: 'starting' }), childRow('sub-b')] });
    await openChat(host);
    expect(steerButton('sub-a')).toBeDisabled();
    expect(row('sub-a').getByText(CONTROLS + 'starting')).toBeInTheDocument();
    fireEvent.click(stopButton('sub-a')!);
    expect(host.sent('stop')).toHaveLength(1);
  });

  it('sends one message to the child it was written for and closes the editor once it is queued', async () => {
    const host = createHost({ rows: BOTH });
    const reply = held();
    host.onWrite = () => reply.reply;
    await openChat(host);
    type('sub-a', 'Check the table only');
    pressEnter('sub-a');
    pressEnter('sub-a');
    fireEvent.click(sendButton('sub-a'));
    expect(host.sent('steer')).toEqual([
      { epoch: EPOCH, childId: 'sub-a', text: 'Check the table only', mode: 'steer', requestId: expect.any(String) },
    ]);
    expect(editor('sub-a')).toHaveAttribute('readonly');
    expect(row('sub-a').getByText(CONTROLS + 'steer.sending')).toBeInTheDocument();
    await reply.send(ok({ outcome: 'queued' }));
    expect(editor('sub-a')).toBeNull();
    expect(row('sub-a').getByText(CONTROLS + 'steer.accepted')).toBeInTheDocument();
    expect(row('sub-b').queryByText(/controls\.steer\.(sending|accepted)/)).toBeNull();
  });

  it('does not send while an input method is composing, and Shift+Enter only breaks the line', async () => {
    const host = createHost({ rows: BOTH });
    await openChat(host);
    type('sub-a', '표만 확인');
    fireEvent.compositionStart(editor('sub-a')!);
    pressEnter('sub-a');
    fireEvent.compositionEnd(editor('sub-a')!);
    fireEvent.keyDown(editor('sub-a')!, { key: 'Enter', shiftKey: true });
    expect(host.sent('steer')).toEqual([]);
    pressEnter('sub-a');
    expect(host.sent('steer')).toHaveLength(1);
  });

  it('keeps the text when native did not send it, and a second try is a new request', async () => {
    const host = createHost({ rows: BOTH });
    host.onWrite = () => ok({ outcome: 'not_sent', reason: null });
    await openChat(host);
    type('sub-a', 'Check the table only');
    pressEnter('sub-a');
    await deliver();
    expect(editor('sub-a')).toHaveValue('Check the table only');
    expect(row('sub-a').getByText(`${CONTROLS}steer.refused(reason=${CONTROLS}reasons.notSent)`)).toBeInTheDocument();
    pressEnter('sub-a');
    const [first, second] = host.sent('steer');
    expect(second.requestId).not.toBe(first.requestId);
  });

  it('never repeats a message with an uncertain outcome; the user can only look it up', async () => {
    const host = createHost({ rows: BOTH });
    host.onWrite = (body) =>
      body.method.endsWith('/lookup') ? ok({ status: 'unknown' }) : fail(504, 'EXT_OUTCOME_UNKNOWN');
    await openChat(host);
    type('sub-a', 'Check the table only');
    pressEnter('sub-a');
    await deliver();
    expect(row('sub-a').getByText(CONTROLS + 'steer.unknown')).toBeInTheDocument();
    expect(editor('sub-a')).toHaveValue('Check the table only');
    expect(host.sent('lookup')).toEqual([]);
    fireEvent.click(row('sub-a').getByRole('button', { name: CONTROLS + 'lookup.check' }));
    await deliver();
    const [{ requestId }] = host.sent('steer');
    expect(host.sent('lookup')).toEqual([{ requestId }]);
    expect(host.sent('steer')).toHaveLength(1);
    // The answer is final: checking again could not say more.
    expect(row('sub-a').getByText(new RegExp(CONTROLS + 'lookup.unconfirmed'))).toBeInTheDocument();
    expect(row('sub-a').queryByRole('button', { name: CONTROLS + 'lookup.check' })).toBeNull();
  });

  it.each([
    ['closes the editor', 'Check the table only', null],
    ['keeps what was typed since then', 'Check the list as well', 'Check the list as well'],
  ])('%s when a lookup says that an uncertain message was queued', async (_name, typed, kept) => {
    const host = createHost({ rows: BOTH });
    host.onWrite = (body) =>
      body.method.endsWith('/lookup') ? ok({ status: 'completed', result: { outcome: 'queued' } }) : fail(0);
    await openChat(host);
    type('sub-a', 'Check the table only');
    pressEnter('sub-a');
    await deliver();
    type('sub-a', typed);
    fireEvent.click(row('sub-a').getByRole('button', { name: CONTROLS + 'lookup.check' }));
    await deliver();
    expect(row('sub-a').getByText(CONTROLS + 'steer.accepted')).toBeInTheDocument();
    expect(editor('sub-a')?.value ?? null).toBe(kept);
    expect(host.sent('steer')).toHaveLength(1);
  });

  it('explains a refusal while a command runs in the session, and takes both requests once it is over', async () => {
    const host = createHost({ rows: BOTH });
    host.onWrite = () => ok({ accepted: false, reason: 'session-changing' });
    await openChat(host);
    type('sub-a', 'Check the table only');
    pressEnter('sub-a');
    fireEvent.click(stopButton('sub-b')!);
    await deliver();
    const because = `(reason=${CONTROLS}reasons.changing)`;
    expect(row('sub-a').getByText(`${CONTROLS}steer.refused${because}`)).toBeInTheDocument();
    expect(row('sub-b').getByText(`${CONTROLS}stop.refused${because}`)).toBeInTheDocument();
    host.onWrite = () => undefined;
    // ACP asks for another list once the command is over.
    await deliver(() => host.notify('activity', { epoch: EPOCH, resync: true }));
    expect(editor('sub-a')).toHaveValue('Check the table only');
    pressEnter('sub-a');
    fireEvent.click(stopButton('sub-b')!);
    await deliver();
    expect(row('sub-a').getByText(CONTROLS + 'steer.accepted')).toBeInTheDocument();
    expect(row('sub-b').getByText(CONTROLS + 'stop.accepted')).toBeInTheDocument();
  });

  it.each([
    ['cancelled', () => fireEvent.click(row('sub-a').getByRole('button', { name: 'common.cancel' }))],
    ['sent', () => pressEnter('sub-a')],
  ])('hands the focus back to the button that opened the editor when it is %s', async (_name, finish) => {
    await openChat(createHost({ rows: BOTH }));
    type('sub-a', 'Check the table only');
    expect(editor('sub-a')).toHaveFocus();
    finish();
    await deliver();
    expect(steerButton('sub-a')).toHaveFocus();
  });

  it('does not take the focus from where the user went while the message was on its way', async () => {
    const host = createHost({ rows: BOTH });
    const reply = held();
    host.onWrite = () => reply.reply;
    await openChat(host);
    type('sub-a', 'Check the table only');
    pressEnter('sub-a');
    act(() => stopButton('sub-b')!.focus());
    await reply.send(ok({ outcome: 'queued' }));
    expect(editor('sub-a')).toBeNull();
    expect(stopButton('sub-b')).toHaveFocus();
  });

  it('settles an uncertain stop from its lookup', async () => {
    const host = createHost({ rows: BOTH });
    host.onWrite = (body) =>
      body.method.endsWith('/lookup') ? ok({ status: 'completed', result: { state: 'stopped' } }) : fail(0);
    await openChat(host);
    fireEvent.click(stopButton('sub-b')!);
    await deliver();
    expect(row('sub-b').getByText(CONTROLS + 'stop.unknown')).toBeInTheDocument();
    fireEvent.click(row('sub-b').getByRole('button', { name: CONTROLS + 'lookup.check' }));
    await deliver();
    expect(row('sub-b').getByText(CONTROLS + 'stop.accepted')).toBeInTheDocument();
    expect(host.sent('stop')).toHaveLength(1);
  });

  it('stops one child once, leaves its sibling alone and shows the end the child reports', async () => {
    const host = createHost({ rows: BOTH });
    await openChat(host);
    fireEvent.click(stopButton('sub-b')!);
    fireEvent.click(stopButton('sub-b')!);
    await deliver();
    expect(host.sent('stop')).toEqual([{ epoch: EPOCH, childId: 'sub-b', requestId: expect.any(String) }]);
    expect(row('sub-b').getByText(CONTROLS + 'stop.accepted')).toBeInTheDocument();
    expect([steerButton('sub-b'), stopButton('sub-b')].map((button) => button?.hasAttribute('disabled'))).toEqual([
      true,
      true,
    ]);
    expect([steerButton('sub-a'), stopButton('sub-a')].map((button) => button?.hasAttribute('disabled'))).toEqual([
      false,
      false,
    ]);
    await deliver(() =>
      host.notify('activity', { epoch: EPOCH, children: [{ id: 'sub-b', state: 'stopped', end: 'stopped', seq: 9 }] })
    );
    expect([steerButton('sub-b'), stopButton('sub-b')]).toEqual([null, null]);
    expect(row('sub-b').queryByText(/controls\.stop\./)).toBeNull();
  });

  it('takes no write while the session is reconnecting', async () => {
    const host = createHost({ rows: BOTH });
    await openChat(host);
    const discovery = held();
    host.onDiscover = () => discovery.reply;
    await deliver(() => host.emit('realtime.reconnected'));
    expect(steerButton('sub-a')).toBeDisabled();
    expect(stopButton('sub-a')).toBeDisabled();
    expect(row('sub-a').getByText(CONTROLS + 'reconnecting')).toBeInTheDocument();
    fireEvent.click(stopButton('sub-a')!);
    expect(host.sent('stop')).toEqual([]);
  });

  it('leaves the children of a restarted runtime behind, although no frame says that it was replaced', async () => {
    const host = createHost({ rows: BOTH });
    await openChat(host);
    host.onDiscover = () => hostReply(discoveryFor('b-22'));
    host.epoch = NEW_EPOCH;
    host.rows = [];
    await deliver(() => notifyConversationRuntimeReady(CONVERSATION));
    expect([steerButton('sub-a'), stopButton('sub-a')]).toEqual([null, null]);
    expect(row('sub-a').getByText('acp.subagents.records.lastConfirmed')).toBeInTheDocument();
  });

  it('keeps the controls while it checks a runtime that turns out to be the same', async () => {
    const host = createHost({ rows: BOTH });
    await openChat(host);
    const discovery = held();
    host.onDiscover = () => discovery.reply;
    await deliver(() => notifyConversationRuntimeReady(CONVERSATION));
    expect(host.discoveries).toBe(2);
    expect(stopButton('sub-a')).toBeEnabled();
    await discovery.send(hostReply(discoveryFor()));
    expect(stopButton('sub-a')).toBeEnabled();
    expect(host.sent('list')).toHaveLength(1);
  });

  it('does not deliver a draft to the child that reuses the ID after a reload', async () => {
    const host = createHost({ rows: BOTH });
    await openChat(host);
    type('sub-a', 'Check the table only');
    host.epoch = NEW_EPOCH;
    await deliver(() => host.notify('activity', { epoch: NEW_EPOCH, resync: true }));
    const drafted = document.querySelector<HTMLElement>('[data-child-steer-editor]')!;
    expect(within(drafted).getByRole('button', { name: 'common.send' })).toBeDisabled();
    expect(within(drafted).getByRole('alert')).toHaveTextContent(CONTROLS + 'gone');
    expect(within(drafted).getByRole('textbox')).toHaveValue('Check the table only');
    fireEvent.keyDown(within(drafted).getByRole('textbox'), { key: 'Enter' });
    expect(host.sent('steer')).toEqual([]);
  });

  it('leaves a receipt on the child it is for when another one takes over the ID', async () => {
    const host = createHost({ rows: BOTH });
    host.onWrite = () => fail(0);
    await openChat(host);
    fireEvent.click(stopButton('sub-b')!);
    await deliver();
    host.epoch = NEW_EPOCH;
    await deliver(() => host.notify('activity', { epoch: NEW_EPOCH, resync: true }));
    const rows = screen.getAllByRole('listitem').filter((item) => item.getAttribute('data-subagent-id') === 'sub-b');
    expect(rows.map((item) => within(item).queryByText(/controls\.stop\.unknown/) !== null)).toEqual([true, false]);
  });

  it('explains a message it cannot send', async () => {
    const host = createHost({ rows: BOTH });
    await openChat(host);
    type('sub-a', '별'.repeat(22_000));
    pressEnter('sub-a');
    expect(row('sub-a').getByRole('alert')).toHaveTextContent(CONTROLS + 'tooLarge');
    expect(host.sent('steer')).toEqual([]);
    type('sub-a', 'short');
    expect(row('sub-a').queryByRole('alert')).toBeNull();
  });

  it('forgets a finished receipt when dismissed', async () => {
    const host = createHost({ rows: BOTH });
    host.onWrite = () => fail(429, 'EXT_RATE_LIMITED');
    await openChat(host);
    fireEvent.click(stopButton('sub-b')!);
    await deliver();
    expect(row('sub-b').getByText(`${CONTROLS}stop.refused(reason=${CONTROLS}reasons.busy)`)).toBeInTheDocument();
    fireEvent.click(row('sub-b').getByRole('button', { name: CONTROLS + 'dismiss' }));
    expect(row('sub-b').queryByText(/controls\.stop\.refused/)).toBeNull();
    expect(stopButton('sub-b')).toBeEnabled();
  });
});
