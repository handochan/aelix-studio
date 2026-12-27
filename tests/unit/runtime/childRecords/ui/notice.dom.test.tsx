import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TConversationRuntimeSummary } from '@/common/config/storage';
import { ChildRecordsProvider, NoticeBar } from '@/renderer/pages/conversation/Messages/acp/SubagentProgress';
import {
  hydrateStarted,
  hydrateSucceeded,
  localSendStarted,
  resetConversationRuntimeViewStoreForTest,
} from '@/renderer/pages/conversation/runtime/conversationRuntimeViewStore';
import type { HostReply } from '@/renderer/services/runtime/ChildRecords';
import { trace, type Wire } from '../../../../fixtures/studio-93-s3';
import { CONVERSATION, createHost, fail, ok, settled } from '../../../../fixtures/studio-93-s3/host';

const { stop, warning } = vi.hoisted(() => ({ stop: vi.fn(), warning: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en-US' }, t: (key: string) => key }),
}));
vi.mock('@/common', () => ({
  ipcBridge: { database: { getConversationMessage: { invoke: vi.fn() } }, conversation: { stop: { invoke: stop } } },
}));
vi.mock('@/renderer/components/media/LocalImageView', () => ({ default: () => null }));
vi.mock('@arco-design/web-react', async () => ({
  ...(await vi.importActual<typeof import('@arco-design/web-react')>('@arco-design/web-react')),
  Message: { warning },
}));

const NOTICE = 'acp.subagents.notice.';
const CHECK = 'acp.subagents.controls.lookup.check';
const STOP = 'acp.subagents.controls.stop.open';
const KEY = '019aa111-0000-7000-8000-000000000040';

type Host = ReturnType<typeof createHost>;

const runtime = (turn: string | null): TConversationRuntimeSummary => ({
  state: turn === null ? 'idle' : 'running',
  can_send_message: turn === null,
  has_task: true,
  is_processing: turn !== null,
  pending_confirmations: 0,
  turn_id: turn,
});
const deliver = (frames: () => void = () => {}): Promise<void> =>
  act(async () => {
    frames();
    await settled();
  });
/** The Host says whether the parent runs a turn. */
const parentTurn = (turn: string | null): Promise<void> => deliver(() => hydrateSucceeded(CONVERSATION, runtime(turn)));
/** A chat whose list names one waiting notice round. */
const createChatHost = (): Host => createHost({ list: { notice: { requestId: KEY } } });
async function openChat(host: Host, prepareRuntime?: () => Promise<unknown>): Promise<void> {
  render(
    <ChildRecordsProvider
      conversationId={CONVERSATION}
      enabled
      transport={host.transport}
      prepareRuntime={prepareRuntime}
    >
      <NoticeBar />
    </ChildRecordsProvider>
  );
  await deliver();
}
function held() {
  let resolve: (reply: HostReply) => void = () => {};
  const reply = new Promise<HostReply>((done) => {
    resolve = done;
  });
  return { reply, send: (value: HostReply) => deliver(() => resolve(value)) };
}
const bar = () => screen.getByTestId('child-notice');
const button = (name: string) => screen.queryByRole('button', { name });

describe('S3 parent notice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stop.mockResolvedValue({});
    resetConversationRuntimeViewStoreForTest();
  });

  it('waits for the running turn, then adds the results once by itself', async () => {
    const host = createChatHost();
    await parentTurn('turn-1');
    await openChat(host);
    expect(bar()).toHaveTextContent(NOTICE + 'waiting');
    expect(button(NOTICE + 'addNow')).toBeNull();
    expect(host.sent('notices')).toEqual([]);
    const reply = held();
    host.onWrite = () => reply.reply;
    await parentTurn(null);
    expect(host.sent('notices')).toEqual([{ requestId: KEY }]);
    expect(bar()).toHaveTextContent(NOTICE + 'running');
    host.list = { notice: null };
    await reply.send(ok({ started: true, placed: 1, placedInTurn: 1, reason: null, remaining: 0 }));
    expect(bar()).toBeEmptyDOMElement();
    expect(host.sent('notices')).toHaveLength(1);
  });

  const idle = (change: Partial<TConversationRuntimeSummary> = {}) =>
    hydrateSucceeded(CONVERSATION, { ...runtime(null), ...change });
  it.each<[string, () => void]>([
    ['the Host has not said', () => {}],
    ['it has no runtime', () => hydrateSucceeded(CONVERSATION, null)],
    ['its state is being read again', () => (idle(), hydrateStarted(CONVERSATION))],
    ['a message was just sent', () => (idle(), localSendStarted(CONVERSATION))],
    ['it waits for a confirmation', () => idle({ state: 'waiting_confirmation' })],
    ['a turn is named', () => idle({ turn_id: 'turn-1' })],
    ['it is processing', () => idle({ is_processing: true })],
    ['it takes no message', () => idle({ can_send_message: false })],
  ])('does not take the parent for idle when %s', async (_name, prepare) => {
    prepare();
    const host = createChatHost();
    await openChat(host);
    expect(host.sent('notices')).toEqual([]);
    expect(bar()).toHaveTextContent(NOTICE + 'waiting');
  });

  it('stops the notice turn, before and after its output names the turn', async () => {
    const host = createChatHost();
    host.onWrite = () => held().reply;
    await parentTurn(null);
    await openChat(host);
    stop.mockRejectedValueOnce(new Error('lost'));
    await deliver(() => fireEvent.click(button(STOP)!));
    expect(stop).toHaveBeenLastCalledWith({ conversation_id: CONVERSATION, turn_id: '' });
    expect(warning).toHaveBeenCalledWith(NOTICE + 'stopFailed');
    await deliver(() => host.emit('message.stream', trace('notice-outlives-http').frames[5].wire.data as Wire));
    await deliver(() => fireEvent.click(button(STOP)!));
    expect(stop).toHaveBeenLastCalledWith({ conversation_id: CONVERSATION, turn_id: 'turn-notice-139' });
  });

  it('leaves the stopping to the composer while a message of the user waits behind the notice turn', async () => {
    const host = createChatHost();
    host.onWrite = () => held().reply;
    await parentTurn(null);
    await openChat(host);
    expect(button(STOP)).toBeInTheDocument();
    await parentTurn('turn-1');
    expect(bar()).toHaveTextContent(NOTICE + 'running');
    expect(button(STOP)).toBeNull();
  });

  it('can still stop a notice turn whose HTTP reply timed out, and says nothing once it ended', async () => {
    const host = createChatHost();
    host.onWrite = () => {
      host.list = { notice: null };
      return fail(504, 'EXT_OUTCOME_UNKNOWN');
    };
    await parentTurn(null);
    await openChat(host);
    expect(bar()).toHaveTextContent(NOTICE + 'unknown');
    const output = trace('notice-outlives-http').frames[5].wire.data as Wire;
    await deliver(() => host.emit('message.stream', output));
    expect(bar()).toHaveTextContent(NOTICE + 'running');
    await deliver(() => fireEvent.click(button(STOP)!));
    expect(stop).toHaveBeenLastCalledWith({ conversation_id: CONVERSATION, turn_id: 'turn-notice-139' });
    await deliver(() => host.emit('message.stream', { ...output, type: 'finish' }));
    expect(bar()).toBeEmptyDOMElement();
  });

  it('keeps a key the parent was too busy for, and adds it when the user says so', async () => {
    const host = createChatHost();
    host.onWrite = () => ok({ accepted: false, reason: 'busy' });
    await parentTurn(null);
    await openChat(host);
    expect(bar()).toHaveTextContent(NOTICE + 'held');
    expect(host.sent('notices')).toHaveLength(1);
    host.onWrite = () => held().reply;
    await deliver(() => fireEvent.click(button(NOTICE + 'addNow')!));
    expect(host.sent('notices')).toHaveLength(2);
    expect(bar()).toHaveTextContent(NOTICE + 'running');
  });

  it.each([
    ['held', { started: false, reason: 'held', remaining: 1 }, 'kept'],
    ['cancelled', { stopReason: 'cancelled' }, 'cancelled'],
  ])('says what became of the results when the turn was %s', async (_name, result, said) => {
    const host = createChatHost();
    host.onWrite = () => {
      host.list = { notice: null };
      return ok(result);
    };
    await parentTurn(null);
    await openChat(host);
    expect(bar()).toHaveTextContent(NOTICE + said);
    fireEvent.click(button('acp.subagents.controls.dismiss')!);
    expect(bar()).toBeEmptyDOMElement();
    expect(host.sent('notices')).toHaveLength(1);
  });

  it('looks up a wake whose outcome is unknown, and never repeats it', async () => {
    const host = createChatHost();
    host.onWrite = (body) => {
      host.list = { notice: null };
      return body.method.endsWith('/lookup') ? ok({ status: 'pending' }) : fail(504, 'EXT_OUTCOME_UNKNOWN');
    };
    await parentTurn(null);
    await openChat(host);
    expect(bar()).toHaveTextContent(NOTICE + 'unknown');
    await deliver(() => fireEvent.click(button(CHECK)!));
    expect(host.sent('lookup')).toEqual([{ requestId: KEY }]);
    expect(bar()).toHaveTextContent('acp.subagents.controls.lookup.pending');
    expect(host.sent('notices')).toHaveLength(1);
  });

  it('says nothing without a waiting result', async () => {
    await parentTurn(null);
    await openChat(createHost());
    expect(bar()).toBeEmptyDOMElement();
  });
});

describe('S3 chat opened before its runtime is up', () => {
  it('finds the children once the runtime is ready', async () => {
    resetConversationRuntimeViewStoreForTest();
    const host = createChatHost();
    host.onDiscover = () => fail(409, 'EXT_NO_LIVE_TASK');
    let ready: () => void = () => {};
    await openChat(host, () => new Promise<void>((resolve) => (ready = resolve)));
    expect(host.calls).toEqual([]);
    host.onDiscover = () => undefined;
    await deliver(() => ready());
    expect(host.discoveries).toBe(2);
    expect(host.sent('list')).toHaveLength(1);
  });

  it('does not ask again when the runtime could not start', async () => {
    const host = createChatHost();
    host.onDiscover = () => fail(409, 'EXT_NO_LIVE_TASK');
    await openChat(host, () => Promise.reject(new Error('held by another window')));
    expect(host.discoveries).toBe(1);
  });
});
