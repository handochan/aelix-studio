import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TMessage } from '@/common/chat/chatLib';
import { ChildRecordsProvider, QuestionRows } from '@/renderer/pages/conversation/Messages/acp/SubagentProgress';
import MessageAcpPermission from '@/renderer/pages/conversation/Messages/acp/MessageAcpPermission';
import MessageToolGroupSummary from '@/renderer/pages/conversation/Messages/components/MessageToolGroupSummary';
import {
  MessageListProvider,
  useMessageList,
  useUpdateMessageList,
} from '@/renderer/pages/conversation/Messages/hooks';
import type { HostReply } from '@/renderer/services/runtime/ChildRecords';
import { CHAT_MESSAGE_JUMP_EVENT } from '@/renderer/utils/chat/chatMinimapEvents';
import type { Wire } from '../../../../fixtures/studio-93-s3';
import {
  CONVERSATION,
  EPOCH,
  EVENTS,
  NEW_EPOCH,
  approvalStep,
  card,
  childRow,
  createHost,
  fail,
  parentCard,
  questionFrame,
  questionRow,
  settled,
  toolCallOf,
} from '../../../../fixtures/studio-93-s3/host';

const { confirmMessage, renderImage, syncOpenQuestions } = vi.hoisted(() => ({
  confirmMessage: vi.fn(async () => undefined),
  renderImage: vi.fn(),
  syncOpenQuestions: vi.fn(),
}));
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
vi.mock('@/common/adapter/ipcBridge', () => ({ conversation: { confirmMessage: { invoke: confirmMessage } } }));
vi.mock('@/renderer/components/media/LocalImageView', () => ({
  default: () => {
    renderImage();
    return <img alt='tool output' />;
  },
}));
vi.mock('@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync', () => ({
  syncOpenQuestions,
  showAelixConversation: () => () => {},
}));

const APPROVAL = 'acp.subagents.approval.';
const CHILD_2 = 'acp.subagents.child(profile=worker,index=2)';

type Host = ReturnType<typeof createHost>;
let updateList: ReturnType<typeof useUpdateMessageList>;

const List: React.FC = () => {
  const list = useMessageList();
  updateList = useUpdateMessageList();
  const tools = list.filter((message) => message.type === 'acp_tool_call');
  return (
    <>
      <MessageToolGroupSummary messages={tools} />
      {list.map((message) =>
        message.type === 'acp_permission' ? <MessageAcpPermission key={message.id} message={message} /> : null
      )}
    </>
  );
};
const parent = (): TMessage =>
  parentCard('call-1', ['sub-a', 'sub-b'], undefined, { rawInput: { task: 'Check both tables' } });
const Chat: React.FC<{ host: Host; messages?: TMessage[] }> = ({ host, messages = [parent()] }) => (
  <MessageListProvider value={messages}>
    <ChildRecordsProvider conversationId={CONVERSATION} enabled transport={host.transport}>
      <QuestionRows />
      <List />
    </ChildRecordsProvider>
  </MessageListProvider>
);
/** A chat whose parent card launched sub-a and sub-b; sub-b is at seq 6. */
const createChatHost = (options: Parameters<typeof createHost>[0] = {}): Host =>
  createHost({ rows: [childRow('sub-a'), childRow('sub-b', { seq: 6 })], ...options });
const deliver = (frames: () => void = () => {}): Promise<void> =>
  act(async () => {
    frames();
    await settled();
  });
async function openChat(host: Host, messages?: TMessage[]): Promise<void> {
  render(<Chat host={host} messages={messages} />);
  await deliver();
}
const ask = (host: Host, id = 'p-1', change?: (data: Wire) => void): Promise<void> =>
  deliver(() => host.emit('message.stream', questionFrame(id, change)));
const remove = (host: Host, id = 'p-1'): Promise<void> =>
  deliver(() => host.emit('confirmation.remove', { conversation_id: CONVERSATION, bindingId: 'b-21', id }));

const cards = () => screen.queryAllByTestId('message-acp-permission-card');
const option = (id: string) => screen.getByTestId(`message-acp-permission-option-${id}`);
const result = () => screen.getByTestId('message-acp-permission-status');

describe('S3 approval card', () => {
  beforeEach(() => vi.clearAllMocks());

  it('names the child, the call that started it and the task it works on', async () => {
    const host = createChatHost();
    await openChat(host);
    await ask(host);
    const request = within(cards()[0]);
    expect(request.getByText(`${APPROVAL}from(child=${CHILD_2},parent=agent: Check both tables)`)).toBeInTheDocument();
    expect(request.getByText('bash')).toBeInTheDocument();
    expect(request.getByText('true')).toBeInTheDocument();
    expect([option('allow-once'), option('allow-always'), option('reject-once')].map((o) => o.textContent)).toEqual([
      APPROVAL + 'options.allowOnce',
      APPROVAL + 'options.allowAgent',
      APPROVAL + 'options.reject',
    ]);
  });

  it('names a child whose parent call is not loaded by its ID', async () => {
    const host = createChatHost();
    await openChat(host, []);
    await ask(host);
    expect(screen.getByText(`${APPROVAL}fromConversation(child=worker (sub-b))`)).toBeInTheDocument();
  });

  it('shows the file the child means and the labels of options it does not know', async () => {
    const host = createChatHost();
    await openChat(host);
    await ask(host, 'p-1', (data) => {
      toolCallOf(data).locations = [{ path: '/work/child/notes.md' }];
      (data.data as Wire).options = [{ option_id: 'later', name: 'Ask me later', kind: 'reject_once' }];
    });
    expect(screen.getByText('/work/child/notes.md')).toBeInTheDocument();
    expect(option('later')).toHaveTextContent('Ask me later');
  });

  it.each([
    ['reorder a command', 'rm notes\u202etxt.\u200b\u0007', 'rm notes\\u202etxt.\\u200b\\u0007'],
    ['render as nothing', 'rm a\u00ad\u3164\ufe0f\u{e0041}', 'rm a\\u00ad\\u3164\\ufe0f\\u{e0041}'],
  ])('makes characters that %s visible', async (_name, command, shown) => {
    const host = createChatHost();
    await openChat(host);
    await ask(host, 'p-1', (data) => {
      toolCallOf(data).raw_input = { command };
    });
    expect(screen.getByText(shown)).toBeInTheDocument();
  });

  it('leaves the joiners that Persian words are written with', async () => {
    const host = createChatHost();
    await openChat(host);
    const command = 'cat فایل\u200cها.txt';
    await ask(host, 'p-1', (data) => {
      toolCallOf(data).raw_input = { command };
    });
    expect(screen.getByText(command)).toBeInTheDocument();
  });

  it('does not serialize a whole input again for another child’s activity', async () => {
    const host = createChatHost();
    await openChat(host);
    const toJSON = vi.fn(() => 'a whole file');
    await ask(host, 'p-1', (data) => {
      toolCallOf(data).raw_input = { path: 'notes.md', content: { toJSON } };
    });
    expect(screen.getByText(/a whole file/)).toBeInTheDocument();
    toJSON.mockClear();
    await deliver(() =>
      host.notify('activity', { epoch: EPOCH, children: [{ id: 'sub-a', state: 'running', end: null, seq: 9 }] })
    );
    expect(toJSON).not.toHaveBeenCalled();
  });

  it('sends one answer for this instance and shows the choice', async () => {
    const host = createChatHost();
    let accept: (reply: HostReply) => void = () => {};
    host.onAnswer = () => new Promise((resolve) => (accept = resolve));
    await openChat(host);
    await ask(host);
    fireEvent.click(option('allow-once'));
    fireEvent.click(option('allow-once'));
    fireEvent.click(option('reject-once'));
    expect(host.answers).toEqual([{ callId: 'sub-b:t9', body: { msg_id: 'p-1', data: 'allow-once' } }]);
    expect(option('reject-once')).toBeDisabled();
    await deliver(() => accept({ kind: 'success', data: undefined }));
    expect(result()).toHaveTextContent(`${APPROVAL}result.answered(choice=${APPROVAL}options.allowOnce)`);
    expect(screen.queryByTestId('message-acp-permission-options')).toBeNull();
  });

  it('shows how a question answered in another window ended, in this one too', async () => {
    const host = createChatHost();
    await openChat(host);
    await ask(host);
    await remove(host);
    expect(result()).toHaveTextContent(APPROVAL + 'result.closed');
    host.events = { 'sub-b': [...EVENTS['sub-b'], approvalStep(7, 'asked'), approvalStep(8, 'allowed')] };
    await deliver(() =>
      host.notify('activity', { epoch: EPOCH, children: [{ id: 'sub-b', state: 'running', end: null, seq: 8 }] })
    );
    expect(result()).toHaveTextContent(APPROVAL + 'result.allowed');
    expect(host.answers).toEqual([]);
    // The records themselves stay closed until the user opens them.
    expect(screen.queryByText('Fixture progress B')).toBeNull();
  });

  it('takes no answer once its step was refused, because nobody answered in time', async () => {
    const host = createChatHost();
    await openChat(host);
    await ask(host);
    const callId = toolCallOf(questionFrame('p-1')).tool_call_id as string;
    const refused = parentCard(callId, []);
    if (refused.type === 'acp_tool_call') refused.content.update.status = 'failed';
    act(() => updateList((list) => [...list, refused]));
    expect(result()).toHaveAttribute('data-question-result', 'closed');
    expect(screen.queryByTestId('message-acp-permission-option-allow-once')).toBeNull();
  });

  it('says when an answer was not accepted, and offers the choice again', async () => {
    const host = createChatHost();
    host.onAnswer = () => fail(403, 'CSRF_INVALID');
    await openChat(host);
    await ask(host);
    fireEvent.click(option('allow-once'));
    await deliver();
    expect(screen.getByTestId('message-acp-permission-error')).toHaveTextContent(APPROVAL + 'notSent');
    expect(option('allow-once')).toBeEnabled();
    expect(host.answers).toHaveLength(1);
  });

  it('asks the Host what is still open after a lost reply instead of answering again', async () => {
    const host = createChatHost();
    host.onAnswer = () => fail(0);
    await openChat(host);
    await ask(host);
    host.pending = [questionRow('p-1')];
    fireEvent.click(option('allow-once'));
    await deliver();
    expect(host.answers).toHaveLength(1);
    expect(screen.getByTestId('message-acp-permission-error')).toHaveTextContent(APPROVAL + 'unconfirmed');
    expect(option('allow-once')).toBeEnabled();
  });

  it('shows the choice, unconfirmed, when the reply was lost and the question is gone', async () => {
    const host = createChatHost();
    host.onAnswer = () => fail(0);
    await openChat(host);
    // The parent's own question has no records that could say more.
    await ask(host, 'p-parent', (data) => {
      delete toolCallOf(data)._meta;
    });
    fireEvent.click(option('allow-once'));
    await deliver();
    expect(result()).toHaveTextContent(`${APPROVAL}result.unconfirmed(choice=${APPROVAL}options.allowOnce)`);
    expect(host.answers).toHaveLength(1);
  });

  it.each([
    ['its child has ended', { state: 'stopped', end: 'stopped' }, {}, 'ended'],
    ['the session takes no answers', {}, { childApprovals: false }, 'off'],
  ])('explains why there is no answer when %s', async (_name, child, list, reason) => {
    const host = createChatHost({ rows: [childRow('sub-a'), childRow('sub-b', { seq: 6, ...child })], list });
    await openChat(host);
    await ask(host);
    // On the button itself, so that it also looks disabled.
    expect(option('allow-once')).toHaveAttribute('disabled');
    expect(screen.getByText(APPROVAL + reason)).toBeInTheDocument();
  });

  it('shows the parent’s own question without a child', async () => {
    const host = createChatHost();
    await openChat(host);
    await ask(host, 'p-parent', (data) => {
      delete toolCallOf(data)._meta;
    });
    expect(cards()).toHaveLength(1);
    expect(document.querySelector('[data-question-origin]')).toBeNull();
    // "For this agent" would be wrong here, so the original label stays.
    expect(option('allow-always')).toHaveTextContent('Allow for this agent');
  });

  it('marks the waiting child and leads to its request', async () => {
    const host = createChatHost();
    await openChat(host);
    await ask(host);
    const jump = vi.fn();
    window.addEventListener(CHAT_MESSAGE_JUMP_EVENT, jump);
    const waiting = screen
      .getAllByRole('listitem')
      .filter((element) => element.querySelector('[data-child-waiting="p-1"]'));
    expect(waiting.map((element) => element.getAttribute('data-subagent-id'))).toEqual(['sub-b']);
    fireEvent.click(within(waiting[0]).getByRole('button', { name: APPROVAL + 'show' }));
    window.removeEventListener(CHAT_MESSAGE_JUMP_EVENT, jump);
    expect((jump.mock.calls[0][0] as CustomEvent).detail).toMatchObject({
      conversation_id: CONVERSATION,
      msgId: 'p-1',
    });
    // The card, not a button in it: Enter must not answer by accident.
    expect(cards()[0]).toHaveFocus();
    await remove(host);
    expect(document.querySelector('[data-child-waiting]')).toBeNull();
  });

  it('marks the child that asks, not an earlier one with the same ID', async () => {
    const host = createChatHost();
    await openChat(host);
    host.epoch = NEW_EPOCH;
    await deliver(() => host.notify('activity', { epoch: NEW_EPOCH, resync: true }));
    await ask(host, 'p-1', (data) => {
      (toolCallOf(data)._meta as Record<string, Wire>)['aelix/child'].epoch = NEW_EPOCH;
    });
    const rows = screen.getAllByRole('listitem').filter((item) => item.getAttribute('data-subagent-id') === 'sub-b');
    expect(rows.map((item) => item.querySelector('[data-child-waiting="p-1"]') !== null)).toEqual([false, true]);
  });
});

describe('S3 question rows', () => {
  beforeEach(() => vi.clearAllMocks());

  it('keeps one row per question, also when the history is loaded again', async () => {
    const host = createChatHost();
    await openChat(host);
    await ask(host, 'p-1');
    await ask(host, 'p-2');
    await ask(host, 'p-1');
    const ids = () => cards().map((element) => element.getAttribute('data-question-id'));
    expect(ids()).toEqual(['p-1', 'p-2']);
    act(() => updateList([parent()]));
    expect(ids()).toEqual(['p-1', 'p-2']);
  });

  it('does not bring back an answered question when the history is loaded again', async () => {
    const host = createChatHost();
    await openChat(host);
    await ask(host, 'p-1');
    await ask(host, 'p-2');
    await remove(host, 'p-1');
    const ids = () => cards().map((element) => element.getAttribute('data-question-id'));
    expect(ids()).toEqual(['p-1', 'p-2']);
    act(() => updateList([parent()]));
    expect(ids()).toEqual(['p-2']);
  });

  it('leaves the ordinary permission card and its answer as they are', async () => {
    const ordinary = {
      id: 'message-7',
      msg_id: 'message-7',
      type: 'acp_permission',
      position: 'left',
      conversation_id: CONVERSATION,
      content: {
        session_id: 's-1',
        options: [{ option_id: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
        tool_call: { tool_call_id: 'call-9', title: 'write' },
      },
    } as unknown as TMessage;
    await openChat(createChatHost(), [ordinary]);
    fireEvent.click(option('allow-once'));
    expect(confirmMessage).toHaveBeenCalledWith({
      confirm_key: 'allow-once',
      msg_id: 'message-7',
      conversation_id: CONVERSATION,
      call_id: 'call-9',
    });
  });

  it('tells the sidebar while a question waits, and when none does', async () => {
    const host = createChatHost();
    let list: (reply: HostReply) => void = () => {};
    host.pending = new Promise((resolve) => (list = resolve));
    await openChat(host);
    expect(syncOpenQuestions).not.toHaveBeenCalled();
    await deliver(() => list({ kind: 'success', data: [] }));
    expect(syncOpenQuestions).toHaveBeenLastCalledWith(CONVERSATION, false);
    await ask(host);
    expect(syncOpenQuestions).toHaveBeenLastCalledWith(CONVERSATION, true);
    await remove(host);
    expect(syncOpenQuestions).toHaveBeenLastCalledWith(CONVERSATION, false);
  });
});

describe('S3 approval card after a reconnect', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  /** A chat with one open question whose socket was just replaced. */
  const reconnected = async (pending: Host['pending']): Promise<Host> => {
    const host = createChatHost();
    render(<Chat host={host} />);
    await pass(0);
    await act(async () => host.emit('message.stream', questionFrame('p-1')));
    host.pending = pending;
    await act(async () => host.emit('realtime.reconnected'));
    return host;
  };

  it('offers no answer until the Host lists the question again', async () => {
    const host = await reconnected([questionRow('p-1')]);
    expect(option('allow-once')).toBeDisabled();
    expect(screen.getByText(APPROVAL + 'reconnecting')).toBeInTheDocument();
    fireEvent.click(option('allow-once'));
    expect(host.answers).toEqual([]);
    await pass(2000);
    expect(option('allow-once')).toBeEnabled();
    expect(cards()).toHaveLength(1);
  });

  it('closes a question the Host no longer lists', async () => {
    await reconnected([]);
    await pass(2000);
    expect(result()).toHaveTextContent(APPROVAL + 'result.closed');
  });

  it('lets the user ask again once the retries ran out', async () => {
    const host = await reconnected(fail(503));
    await pass(2000);
    expect(screen.getByText(APPROVAL + 'reconnecting')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'acp.subagents.controls.lookup.check' })).toBeNull();
    await pass(120_000);
    expect(screen.getByText(APPROVAL + 'checkFailed')).toBeInTheDocument();
    host.pending = [questionRow('p-1')];
    fireEvent.click(screen.getByRole('button', { name: 'acp.subagents.controls.lookup.check' }));
    await pass(0);
    expect(option('allow-once')).toBeEnabled();
  });
});

describe('S3 nested child tools', () => {
  const nested = (id = 'sub-b:t9', epoch = EPOCH, update: Wire = {}): TMessage =>
    card(
      id,
      { parentToolCallId: 'call-1', 'aelix/child': { id: 'sub-b', epoch, seq: 5, event: 'tool_start' } },
      { title: 'write notes', ...update }
    );
  const steps = () => document.querySelector('.tool-group-summary__label');

  it('shows a child’s own tool in its records only', async () => {
    await openChat(createChatHost(), [parent(), nested()]);
    expect(screen.queryByText('write notes')).toBeNull();
    expect(steps()).toHaveTextContent('messages.viewSteps · 1');
  });

  it('keeps the row for a child whose records this chat does not have', async () => {
    await openChat(createChatHost(), [parent(), nested('sub-b:t9', 'an-older-epoch')]);
    expect(screen.getByText('write notes')).toBeInTheDocument();
  });

  it('keeps a row that shows an image', async () => {
    const image = { rawOutput: { image: { path: '/work/child/chart.png' } } };
    await openChat(createChatHost(), [parent(), nested('sub-b:t9', EPOCH, image)]);
    expect(screen.getByAltText('tool output')).toBeInTheDocument();
    expect(steps()).toHaveTextContent('messages.viewSteps · 2');
  });

  it('does not render a step group again for a hint that changes none of its rows', async () => {
    const host = createChatHost();
    const image = { rawOutput: { image: { path: '/work/child/chart.png' } } };
    await openChat(host, [parent(), nested('sub-b:t9', EPOCH, image)]);
    renderImage.mockClear();
    await deliver(() =>
      host.notify('activity', { epoch: EPOCH, children: [{ id: 'sub-a', state: 'done', end: 'completed', seq: 5 }] })
    );
    expect(screen.queryByRole('button', { name: /stop\.label\(name=.*index=1/ })).toBeNull();
    expect(renderImage).not.toHaveBeenCalled();
  });

  it('leaves no empty group behind', async () => {
    await openChat(createChatHost(), [nested()]);
    expect(steps()).toBeNull();
  });
});
