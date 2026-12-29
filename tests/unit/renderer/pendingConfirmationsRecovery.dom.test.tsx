import type { IConfirmation, TMessage } from '@/common/chat/chatLib';
import type { TConversationRuntimeSummary } from '@/common/config/storage';
import { Message } from '@arco-design/web-react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import React, { useCallback, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IResponseMessage } from '@/common/adapter/ipcBridge';
import { BackendHttpError } from '@/common/adapter/httpBridge';
import {
  buildPendingConfirmationMessage,
  hasPermissionMessageForCallId,
  removePermissionMessage,
  usePendingConfirmationsRecovery,
  watchPendingConfirmations,
} from '@/renderer/pages/conversation/Messages/usePendingConfirmationsRecovery';
import AcpChat from '@/renderer/pages/conversation/platforms/acp/AcpChat';
import { useConversationListSync } from '@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync';
import { RestartRequiredNotice, useManualApprovalStop } from '@/renderer/pages/conversation/runtime/ManualApproval';
import { resetConversationRuntimeViewStoreForTest } from '@/renderer/pages/conversation/runtime/conversationRuntimeViewStore';
import { useConversationRuntimeView } from '@/renderer/pages/conversation/runtime/useConversationRuntimeView';
import { hostManualCard } from '../_helpers/manualApprovalCard';

const wire = vi.hoisted(() => ({
  pending: vi.fn<() => Promise<IConfirmation<unknown>[]>>(),
  confirm: vi.fn(),
  stop: vi.fn(),
  restart: vi.fn(),
  get: vi.fn(),
  removed: new Set<(event: { conversation_id: string; id: string }) => void>(),
  streamed: new Set<(event: IResponseMessage) => void>(),
  reconnected: new Set<() => void>(),
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    application: { writeRendererLog: { invoke: async () => {} } },
    realtime: { reconnected: { on: () => () => {} } },
    database: { getUserConversations: { invoke: () => new Promise(() => {}) } },
    conversation: {
      listChanged: { on: () => () => {} },
      turnCompleted: { on: () => () => {} },
      get: { invoke: wire.get },
      stop: { invoke: wire.stop },
      restartRuntime: { invoke: wire.restart },
      responseStream: {
        on: (run: (event: IResponseMessage) => void) => {
          wire.streamed.add(run);
          return () => wire.streamed.delete(run);
        },
      },
      confirmation: {
        list: { invoke: wire.pending },
        confirm: { invoke: wire.confirm },
        remove: {
          on: (run: (event: { conversation_id: string; id: string }) => void) => {
            wire.removed.add(run);
            return () => wire.removed.delete(run);
          },
        },
      },
    },
  },
}));

vi.mock('@/common/adapter/httpBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/common/adapter/httpBridge')>()),
  wsEmitter: () => ({
    on: (run: () => void) => {
      wire.reconnected.add(run);
      return () => wire.reconnected.delete(run);
    },
  }),
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/renderer/hooks/agent/useAcpConfigOptions', () => ({ revalidateAcpConfigOptions: async () => {} }));

// AcpChat is mounted for its wiring only: the composer is a probe and the message surface is empty.
vi.mock('@/renderer/pages/conversation/platforms/acp/AcpSendBox', () => ({
  default: ({ manualApprovalPending }: { manualApprovalPending?: boolean }) => (
    <output data-testid='composer'>{String(manualApprovalPending)}</output>
  ),
}));
vi.mock('@renderer/pages/conversation/Messages/hooks', () => {
  const Provider = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  const update = () => {};
  return {
    useMessageLstCache: () => {},
    useUpdateMessageList: () => update,
    MessageListProvider: Provider,
    MessageListLoadingProvider: Provider,
    MessagePaginationProvider: Provider,
  };
});
vi.mock('@renderer/pages/conversation/Messages/MessageList', () => ({ default: () => null }));
vi.mock('@renderer/pages/conversation/Messages/artifacts', () => ({
  ConversationArtifactProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@renderer/pages/conversation/Messages/acp/SubagentProgress', () => ({
  ChildRecordsProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  QuestionRows: () => null,
  NoticeBar: () => null,
}));
vi.mock('@renderer/pages/conversation/PlanBar/ConversationPlanBar', () => ({ default: () => null }));
vi.mock('@renderer/pages/conversation/PlanBar/usePlanRecovery', () => ({ usePlanRecovery: () => {} }));
vi.mock('@/renderer/pages/conversation/platforms/acp/AcpE2EStreamInjector', () => ({ default: () => null }));
vi.mock('@/renderer/pages/conversation/platforms/acp/SessionHolder', () => ({ default: () => null }));
vi.mock('@/renderer/pages/conversation/platforms/acp/useAcpMessage', () => ({ useAcpMessage: () => ({}) }));

const confirmation: IConfirmation<string> = {
  id: 'tool-1',
  call_id: 'tool-1',
  title: 'Write file',
  description: 'Write /tmp/current_time.txt',
  command_type: 'edit',
  options: [{ label: 'Allow', value: 'allow_once' }],
};

describe('pending confirmations recovery', () => {
  it('lets a removal win over a delayed list and retrieves new pending cards after reconnect', async () => {
    const old = { ...confirmation, id: 'studio-manual-old', call_id: 'studio-manual-old' };
    let complete!: (rows: IConfirmation<unknown>[]) => void;
    wire.pending.mockReset().mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve;
      })
    );
    const list = vi.fn();
    const off = watchPendingConfirmations('conv-1', { list, arrive: vi.fn(), remove: vi.fn() });
    try {
      wire.removed.forEach((run) => run({ conversation_id: 'conv-1', id: old.id }));
      complete([old]);
      await vi.waitFor(() => expect(list).toHaveBeenCalledWith([], new Set()));
      const current = { ...old, id: 'studio-manual-new', call_id: 'studio-manual-new' };
      wire.pending.mockResolvedValueOnce([current]);
      wire.reconnected.forEach((run) => run());
      await vi.waitFor(() => expect(list).toHaveBeenLastCalledWith([current], new Set()));
      expect(wire.confirm).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it('delivers a live bound card for this conversation only and keeps it across a list that has not seen it', async () => {
    let complete!: (rows: IConfirmation<unknown>[]) => void;
    wire.pending.mockReset().mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve;
      })
    );
    const arrive = vi.fn();
    const list = vi.fn();
    const off = watchPendingConfirmations('conv-1', { list, arrive, remove: vi.fn() });
    try {
      const id = 'studio-manual-live';
      const card = { ...confirmation, id, call_id: id };
      const event = (conversation_id: string, msg_id: string) =>
        ({
          type: 'permission',
          conversation_id,
          msg_id,
          data: { ...card, id: msg_id, call_id: msg_id },
        }) as IResponseMessage;
      wire.streamed.forEach((run) => run(event('conv-2', id)));
      wire.streamed.forEach((run) => run(event('conv-1', 'tool-ordinary')));
      wire.streamed.forEach((run) => run(event('conv-1', id)));
      expect(arrive).toHaveBeenCalledTimes(1);
      expect(arrive).toHaveBeenCalledWith(expect.objectContaining({ id, call_id: id }));
      complete([]);
      await vi.waitFor(() => expect(list).toHaveBeenCalledWith([], new Set(['tool-ordinary', id])));
      expect(wire.confirm).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  describe('when the list cannot be read', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      wire.pending.mockReset().mockRejectedValue(new Error('offline'));
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const watch = () => {
      const list = vi.fn();
      return { list, off: watchPendingConfirmations('conv-1', { list, arrive: vi.fn(), remove: vi.fn() }) };
    };

    it('reads it again, less and less often, until a read succeeds', async () => {
      const { list, off } = watch();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(wire.pending).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(3_999);
      expect(wire.pending).toHaveBeenCalledTimes(2);
      wire.pending.mockResolvedValue([confirmation]);
      await vi.advanceTimersByTimeAsync(1);
      expect(list).toHaveBeenCalledExactlyOnceWith([confirmation], new Set());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(wire.pending).toHaveBeenCalledTimes(3);
      off();
    });

    it('stops once a reconnect has read it or the watcher is gone', async () => {
      const first = watch();
      await vi.advanceTimersByTimeAsync(0);
      wire.pending.mockResolvedValue([]);
      wire.reconnected.forEach((run) => run());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(first.list).toHaveBeenCalledOnce();
      first.off();

      wire.pending.mockReset().mockRejectedValue(new Error('offline'));
      const second = watch();
      await vi.advanceTimersByTimeAsync(0);
      second.off();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(wire.pending).toHaveBeenCalledOnce();
    });
  });

  it('builds a permission message with stable msg_id from confirmation id', () => {
    const message = buildPendingConfirmationMessage('conv-1', confirmation);

    expect(message.type).toBe('permission');
    expect(message.conversation_id).toBe('conv-1');
    expect(message.msg_id).toBe('confirmation:tool-1');
    expect(message.content.call_id).toBe('tool-1');
  });

  it('detects existing permission messages by call_id', () => {
    const list = [buildPendingConfirmationMessage('conv-1', confirmation)];

    expect(hasPermissionMessageForCallId(list, 'tool-1')).toBe(true);
    expect(hasPermissionMessageForCallId(list, 'tool-2')).toBe(false);
  });

  it('removes recovered permission messages by confirmation id or call_id', () => {
    const list = [
      buildPendingConfirmationMessage('conv-1', confirmation),
      { id: 'text-1', type: 'text', conversation_id: 'conv-1', content: { content: 'hello' } },
    ] as TMessage[];

    const result = removePermissionMessage(list, { id: 'tool-1', call_id: 'tool-1' });

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('text');
  });
});

const CARD = 'studio-manual-live';
const arrive = (id = CARD, conversation_id = 'conv-1') =>
  act(() => {
    const data = { ...hostManualCard('profile', id), id, call_id: id };
    const event = { type: 'permission', conversation_id, turn_id: '', msg_id: id, data } as IResponseMessage;
    wire.streamed.forEach((run) => run(event));
  });
const withdraw = (id = CARD, conversation_id = 'conv-1') =>
  act(() => wire.removed.forEach((run) => run({ conversation_id, id })));

const IDLE: TConversationRuntimeSummary = {
  state: 'idle',
  can_send_message: true,
  has_task: true,
  is_processing: false,
  pending_confirmations: 0,
  turn_id: null,
};
const WAITING: TConversationRuntimeSummary = {
  ...IDLE,
  state: 'waiting_confirmation',
  can_send_message: false,
  is_processing: true,
  pending_confirmations: 1,
};
const RESTARTING: TConversationRuntimeSummary = {
  ...IDLE,
  state: 'restarting',
  can_send_message: false,
  has_task: false,
  is_processing: true,
};
/** Host `runtime_summary_for` after an unconfirmed idle Stop: idle, but Send is not advertised. */
const REFUSING: TConversationRuntimeSummary = { ...IDLE, can_send_message: false };

describe('a waiting manual approval card', () => {
  beforeEach(() => {
    wire.pending.mockReset().mockResolvedValue([]);
  });
  afterEach(cleanup);

  it('is reported from its live arrival until the Host removes it', async () => {
    const { result } = renderHook(() => usePendingConfirmationsRecovery('conv-1'));
    expect(result.current).toBeUndefined();
    await act(async () => {});
    expect(result.current).toBe(false);
    arrive();
    arrive('studio-manual-other', 'conv-2');
    expect(result.current).toBe(true);
    withdraw('studio-manual-other');
    expect(result.current).toBe(true);
    withdraw();
    expect(result.current).toBe(false);
  });

  it('follows the Host list after a reconnect and ignores ordinary permission cards', async () => {
    wire.pending.mockResolvedValue([confirmation, hostManualCard('project', CARD)]);
    const { result } = renderHook(() => usePendingConfirmationsRecovery('conv-1'));
    await waitFor(() => expect(result.current).toBe(true));
    wire.pending.mockResolvedValue([confirmation]);
    act(() => wire.reconnected.forEach((run) => run()));
    await waitFor(() => expect(result.current).toBe(false));
  });

  it('is not known while the Host list cannot be read, until a live card arrives', async () => {
    wire.pending.mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => usePendingConfirmationsRecovery('conv-1'));
    await act(async () => {});
    expect(result.current).toBeUndefined();
    arrive();
    expect(result.current).toBe(true);
  });

  it('reaches the composer of its own conversation', async () => {
    render(<AcpChat conversation_id='conv-1' backend='aelix' />);
    await act(async () => {});
    expect(screen.getByTestId('composer')).toHaveTextContent('false');
    arrive();
    expect(screen.getByTestId('composer')).toHaveTextContent('true');
    withdraw();
    expect(screen.getByTestId('composer')).toHaveTextContent('false');
  });
});

describe('a manual approval without a turn in the sidebar', () => {
  const sidebar = () => {
    const { result } = renderHook(() => useConversationListSync());
    return (id: string) => ({
      generating: result.current.isConversationGenerating(id),
      waiting: result.current.isConversationWaitingConfirmation(id),
    });
  };
  const open = async (id: string, runtime: TConversationRuntimeSummary) => {
    wire.get.mockReset().mockResolvedValue({ id, runtime });
    renderHook(() => useConversationRuntimeView(id));
    await act(async () => {});
  };
  beforeEach(resetConversationRuntimeViewStoreForTest);
  afterEach(cleanup);

  it('waits for the user while the card is shown and leaves nothing behind', () => {
    const shown = sidebar();
    arrive(CARD, 'conv-live');
    expect(shown('conv-live')).toEqual({ generating: false, waiting: true });
    withdraw(CARD, 'conv-live');
    expect(shown('conv-live')).toEqual({ generating: false, waiting: false });
  });

  it('leaves nothing behind when the conversation was opened while the card waited', async () => {
    const shown = sidebar();
    await open('conv-opened', WAITING);
    expect(shown('conv-opened')).toEqual({ generating: false, waiting: true });
    withdraw(CARD, 'conv-opened');
    expect(shown('conv-opened')).toEqual({ generating: false, waiting: false });
  });

  it('marks a turn that waits for an approval, but not a restart', async () => {
    const shown = sidebar();
    await open('conv-turn', { ...WAITING, turn_id: 'turn-1' });
    expect(shown('conv-turn')).toEqual({ generating: true, waiting: true });
    await open('conv-restart', RESTARTING);
    expect(shown('conv-restart')).toEqual({ generating: false, waiting: false });
  });
});

describe('Stop for a manual approval against the Host', () => {
  let summary: TConversationRuntimeSummary;
  let stop: () => Promise<'done' | 'failed'>;

  const Composer = () => {
    const cardPending = usePendingConfirmationsRecovery('conv-1');
    const runtimeView = useConversationRuntimeView('conv-1');
    const approval = useManualApprovalStop({ conversation_id: 'conv-1', enabled: true, cardPending, runtimeView });
    const input = useRef<HTMLTextAreaElement>(null);
    const focusInput = useCallback(() => input.current?.focus(), []);
    stop = approval.stop;
    return (
      <>
        <output data-testid='busy'>{String(approval.pending || runtimeView.isProcessing)}</output>
        <output data-testid='can-send'>{String(runtimeView.canSendMessage)}</output>
        <RestartRequiredNotice conversation_id='conv-1' required={approval.restartRequired} returnFocus={focusInput} />
        <textarea ref={input} />
      </>
    );
  };
  const mount = async () => {
    render(<Composer />);
    await act(async () => {});
  };
  const later = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const busy = () => screen.getByTestId('busy').textContent === 'true';
  const canSend = () => screen.getByTestId('can-send').textContent === 'true';
  const notice = () => screen.queryByTestId('agent-restart-required');

  beforeEach(() => {
    resetConversationRuntimeViewStoreForTest();
    summary = IDLE;
    wire.pending.mockReset().mockResolvedValue([]);
    wire.get.mockReset().mockImplementation(async () => ({ id: 'conv-1', runtime: summary }));
    wire.stop.mockReset();
    wire.restart.mockReset();
    vi.spyOn(Message, 'success').mockImplementation(() => () => {});
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('returns to idle with the summary of a settled Stop', async () => {
    await mount();
    arrive();
    expect(screen.getByTestId('busy')).toHaveTextContent('true');
    wire.stop.mockImplementation(async () => {
      withdraw();
      return { runtime: IDLE };
    });
    await act(async () => expect(await stop()).toBe('done'));
    expect(wire.stop).toHaveBeenCalledExactlyOnceWith({ conversation_id: 'conv-1', turn_id: '' });
    expect(screen.getByTestId('busy')).toHaveTextContent('false');
    expect(screen.queryByTestId('agent-restart-required')).toBeNull();
  });

  it('finds out that the Host refuses prompts after a 409, and recovers through a restart', async () => {
    await mount();
    arrive();
    wire.stop.mockImplementation(async () => {
      withdraw();
      // The Host changes its summary without pushing it.
      summary = REFUSING;
      throw new BackendHttpError({
        method: 'POST',
        path: '/api/conversations/conv-1/cancel',
        status: 409,
        body: { success: false, code: 'CONFLICT', error: 'Previous protected session cancellation is unconfirmed' },
      });
    });
    await act(async () => expect(await stop()).toBe('failed'));
    expect(await screen.findByTestId('agent-restart-required')).toBeInTheDocument();
    expect(screen.getByTestId('can-send')).toHaveTextContent('false');

    wire.restart.mockImplementation(async () => {
      summary = IDLE;
      return { runtime: IDLE };
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'agent.runtimeRestart.tooltip' }));
    });
    expect(wire.restart).toHaveBeenCalledExactlyOnceWith({ conversation_id: 'conv-1' });
    await waitFor(() => expect(screen.queryByTestId('agent-restart-required')).toBeNull());
    expect(screen.getByTestId('can-send')).toHaveTextContent('true');
  });

  it('shows the restart when a conversation is opened after the Stop failed', async () => {
    summary = REFUSING;
    await mount();
    expect(await screen.findByTestId('agent-restart-required')).toBeInTheDocument();
  });

  it('does not stay busy after a card that was already waiting when the conversation was opened', async () => {
    summary = WAITING;
    wire.pending.mockResolvedValue([hostManualCard('profile', CARD)]);
    await mount();
    expect(screen.getByTestId('busy')).toHaveTextContent('true');
    summary = IDLE;
    withdraw();
    await waitFor(() => expect(screen.getByTestId('busy')).toHaveTextContent('false'));
  });

  it('is free after a Stop during a restart that another window started', async () => {
    await mount();
    arrive();
    wire.stop.mockImplementation(async () => {
      withdraw();
      return { runtime: RESTARTING };
    });
    await act(async () => expect(await stop()).toBe('done'));
    expect(busy()).toBe(false);
    expect(canSend()).toBe(true);
  });

  it('notices the end of a restart that was already running when the conversation was opened', async () => {
    vi.useFakeTimers();
    summary = RESTARTING;
    wire.pending.mockResolvedValue([hostManualCard('profile', CARD)]);
    await mount();
    wire.stop.mockImplementation(async () => {
      withdraw();
      return { runtime: RESTARTING };
    });
    await act(async () => expect(await stop()).toBe('done'));
    expect(busy()).toBe(true);
    summary = { ...IDLE, has_task: false };
    await later(2_000);
    expect(busy()).toBe(false);
    const reads = wire.get.mock.calls.length;
    await later(60_000);
    expect(wire.get).toHaveBeenCalledTimes(reads);
  });

  it('drops a card that ended unseen although the first list read after the reconnect failed', async () => {
    vi.useFakeTimers();
    await mount();
    arrive();
    wire.pending.mockRejectedValue(new Error('offline'));
    act(() => wire.reconnected.forEach((run) => run()));
    wire.stop.mockResolvedValue({ runtime: IDLE });
    await act(async () => expect(await stop()).toBe('done'));
    expect(busy()).toBe(true);
    wire.pending.mockResolvedValue([]);
    await later(2_000);
    expect(busy()).toBe(false);
  });

  it('reads the runtime again when the first answer was older than the end of the card', async () => {
    vi.useFakeTimers();
    summary = WAITING;
    wire.pending.mockResolvedValue([hostManualCard('profile', CARD)]);
    await mount();
    // Another surface of this window mounts and reads while the card still waits.
    let answer!: (value: unknown) => void;
    wire.get.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    renderHook(() => useConversationRuntimeView('conv-1'));
    summary = IDLE;
    withdraw();
    await act(async () => answer({ id: 'conv-1', runtime: WAITING }));
    expect(busy()).toBe(true);
    await later(2_000);
    expect(busy()).toBe(false);
  });

  it('offers the restart for an unconfirmed Stop only, and otherwise waits for the Host', async () => {
    vi.useFakeTimers();
    summary = { ...REFUSING, send_blocked_reason: 'stop_unconfirmed' };
    await mount();
    expect(notice()).toBeInTheDocument();
    summary = { ...REFUSING, send_blocked_reason: 'something_new' };
    await later(2_000);
    expect(notice()).toBeNull();
    expect(canSend()).toBe(false);
    summary = IDLE;
    await later(4_000);
    expect(canSend()).toBe(true);
  });

  it('shows the progress of the restart, keeps the focus and then hands it to the input', async () => {
    summary = REFUSING;
    await mount();
    const button = screen.getByRole('button', { name: 'agent.runtimeRestart.tooltip' });
    let finish!: (value: unknown) => void;
    wire.restart.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    button.focus();
    await act(async () => fireEvent.click(button));
    expect(button).toHaveClass('arco-btn-loading');
    expect(button).toHaveFocus();
    summary = IDLE;
    await act(async () => finish({ runtime: IDLE }));
    expect(notice()).toBeNull();
    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  it('keeps the restart on offer when it fails while the Host still refuses', async () => {
    vi.spyOn(Message, 'error').mockImplementation(() => () => {});
    summary = REFUSING;
    await mount();
    const button = screen.getByRole('button', { name: 'agent.runtimeRestart.tooltip' });
    wire.restart.mockRejectedValue(new Error('restart failed'));
    button.focus();
    await act(async () => fireEvent.click(button));
    expect(button).toBeInTheDocument();
    expect(button).not.toHaveClass('arco-btn-loading');
    expect(button).toHaveFocus();
  });
});
