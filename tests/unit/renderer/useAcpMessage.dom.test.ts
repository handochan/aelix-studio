/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tokenUsageFromAcpUsage, useAcpMessage } from '@/renderer/pages/conversation/platforms/acp/useAcpMessage';
import { getConversationOrNull } from '@/renderer/pages/conversation/utils/conversationCache';
import { resetConversationTurnClockForTests } from '@/renderer/pages/conversation/utils/conversationTurnClock';
import { resetEnsureConversationRuntimeStateForTests } from '@/renderer/pages/conversation/utils/ensureConversationRuntime';
import { BackendHttpError } from '@/common/adapter/httpBridge';
import d16 from '@/renderer/services/runtime/NativeResources/studio-7-d16-v1.json';
import type { IResponseMessage } from '@/common/adapter/ipcBridge';
import contextControls from '../../fixtures/aelix-context-controls.json';
import { hostManualCard } from '../_helpers/manualApprovalCard';

const {
  addOrUpdateMessageMock,
  ensureRuntimeInvokeMock,
  getSlashCommandsInvokeMock,
  getUsageInvokeMock,
  responseStreamOnMock,
  responseStreamHandlerRef,
} = vi.hoisted(() => ({
  addOrUpdateMessageMock: vi.fn(),
  ensureRuntimeInvokeMock: vi.fn(),
  getSlashCommandsInvokeMock: vi.fn(),
  getUsageInvokeMock: vi.fn(),
  responseStreamOnMock: vi.fn(),
  responseStreamHandlerRef: {
    current: undefined as ((message: IResponseMessage) => void) | undefined,
  },
}));

vi.mock('@/renderer/pages/conversation/Messages/hooks', () => ({
  useAddOrUpdateMessage: () => addOrUpdateMessageMock,
  useMergeLiveMessage: () => addOrUpdateMessageMock,
}));

vi.mock('@/renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: vi.fn(),
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    acpConversation: {
      responseStream: {
        on: responseStreamOnMock.mockImplementation((handler: (message: IResponseMessage) => void) => {
          responseStreamHandlerRef.current = handler;
          return vi.fn();
        }),
      },
    },
    conversation: {
      ensureRuntime: {
        invoke: ensureRuntimeInvokeMock,
      },
      getSlashCommands: {
        invoke: getSlashCommandsInvokeMock,
      },
      getUsage: {
        invoke: getUsageInvokeMock,
      },
    },
  },
}));

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useAcpMessage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetConversationTurnClockForTests();
    resetEnsureConversationRuntimeStateForTests();
    ensureRuntimeInvokeMock.mockResolvedValue({ recovered: false, config_options: [], runtime: null });
    getSlashCommandsInvokeMock.mockResolvedValue([]);
    getUsageInvokeMock.mockResolvedValue(null);
    responseStreamHandlerRef.current = undefined;
  });

  it.each(['finish', 'error'] as const)('logs request %s without stream data', async (type) => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);
    const { result } = renderHook(() => useAcpMessage('conv-1'));
    await waitFor(() => expect(result.current.hasHydratedRunningState).toBe(true));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const envelope = { msg_id: 'msg-1', conversation_id: 'conv-1' };
    try {
      act(() => {
        responseStreamHandlerRef.current?.({
          ...envelope,
          type: 'request_trace',
          data: { timestamp: Date.now(), model_id: 'private model path', prompt: 'private prompt' },
        });
        responseStreamHandlerRef.current?.({ ...envelope, type, data: 'private error detail' });
      });
      expect(log.mock.calls).toEqual([
        ['[RequestTrace] START'],
        [`[RequestTrace] ${type.toUpperCase()}`, { durationMs: expect.any(Number) }],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('adds the startup refusal from HTTP ensure even when no live error arrives', async () => {
    const fixture = d16.find(({ id }) => id === 'load-profile-missing')!.response!.error!;
    const code = 'USER_AGENT_OPERATION_REFUSED';
    ensureRuntimeInvokeMock.mockRejectedValue(
      new BackendHttpError({
        method: 'POST',
        path: '/api/conversations/conv-1/runtime/ensure',
        status: 502,
        body: {
          success: false,
          code,
          error: fixture.message,
          details: { code, protocol_code: fixture.code, data: fixture.data },
        },
      })
    );
    vi.mocked(getConversationOrNull).mockResolvedValue(null);
    renderHook(() => useAcpMessage('conv-1'));
    await waitFor(() =>
      expect(addOrUpdateMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'tips',
          content: expect.objectContaining({
            error: expect.objectContaining({ code, protocol_code: -32004, data: fixture.data }),
          }),
        })
      )
    );
  });

  it('leaves an untethered manual load approval to confirmation recovery without starting a turn', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);
    const { result } = renderHook(() => useAcpMessage('conv-1'));
    await waitFor(() => expect(result.current.hasHydratedRunningState).toBe(true));
    const id = 'studio-manual-profile-fixture';
    const data = hostManualCard('profile', id);
    act(() =>
      responseStreamHandlerRef.current?.({
        type: 'permission',
        conversation_id: 'conv-1',
        turn_id: '',
        msg_id: id,
        data,
      })
    );
    expect(addOrUpdateMessageMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'permission', content: data })
    );
    expect(result.current.running).toBe(false);
  });

  it('leaves a scoped question to the S3 model: no card, no running turn, no finished thinking', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);
    const { result } = renderHook(() => useAcpMessage('conv-1'));
    await waitFor(() => expect(result.current.hasHydratedRunningState).toBe(true));
    const question = {
      type: 'acp_permission',
      conversation_id: 'conv-1',
      msg_id: 'p-1',
      turn_id: '',
      data: { options: [], tool_call: { tool_call_id: 'sub-b:t9' } },
    };
    addOrUpdateMessageMock.mockClear();
    act(() => responseStreamHandlerRef.current?.({ ...question, bindingId: 'b-21' }));
    expect(addOrUpdateMessageMock).not.toHaveBeenCalled();
    expect(result.current.running).toBe(false);
    act(() => {
      const thinking = { type: 'thinking', conversation_id: 'conv-1', msg_id: 'think-1', data: { content: 'Hm' } };
      responseStreamHandlerRef.current?.(thinking);
    });
    addOrUpdateMessageMock.mockClear();
    act(() => responseStreamHandlerRef.current?.({ ...question, bindingId: 'b-21' }));
    expect(addOrUpdateMessageMock).not.toHaveBeenCalled();
    // Without a binding it is the ordinary card.
    act(() => responseStreamHandlerRef.current?.(question));
    expect(addOrUpdateMessageMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'acp_permission' }));
  });

  it('completes hydration when the conversation lookup fails', async () => {
    vi.mocked(getConversationOrNull).mockRejectedValue(new TypeError('Failed to fetch'));

    const { result } = renderHook(() => useAcpMessage('conv-1'));

    await waitFor(() => {
      expect(result.current.hasHydratedRunningState).toBe(true);
    });

    expect(result.current.running).toBe(false);
    expect(result.current.aiProcessing).toBe(false);
  });

  it('emits a synthetic thinking done update on finish when the stream never sends one', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);

    const now = Date.now();
    renderHook(() => useAcpMessage('conv-1'));

    expect(responseStreamHandlerRef.current).toBeTypeOf('function');

    responseStreamHandlerRef.current?.({
      type: 'request_trace',
      data: {
        timestamp: now - 4200,
        backend: 'claude',
        model_id: 'model-1',
      },
      msg_id: 'msg-1',
      conversation_id: 'conv-1',
    });

    responseStreamHandlerRef.current?.({
      type: 'thinking',
      data: {
        content: 'alpha',
        status: 'thinking',
      },
      msg_id: 'msg-1',
      conversation_id: 'conv-1',
    });

    responseStreamHandlerRef.current?.({
      type: 'finish',
      data: null,
      msg_id: 'msg-1',
      conversation_id: 'conv-1',
    });

    expect(addOrUpdateMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'thinking',
        msg_id: 'msg-1',
        conversation_id: 'conv-1',
        content: expect.objectContaining({
          status: 'done',
          duration: expect.any(Number),
        }),
      })
    );
  });

  it('completes thinking as soon as the first non-thinking message arrives', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);

    renderHook(() => useAcpMessage('conv-1'));

    responseStreamHandlerRef.current?.({
      type: 'thinking',
      data: {
        content: 'alpha',
        status: 'thinking',
      },
      msg_id: 'msg-1',
      conversation_id: 'conv-1',
      created_at: 1_000,
    });

    responseStreamHandlerRef.current?.({
      type: 'text',
      data: 'beta',
      msg_id: 'msg-1',
      conversation_id: 'conv-1',
      created_at: 4_200,
    });

    expect(addOrUpdateMessageMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        type: 'thinking',
        msg_id: 'msg-1',
        content: expect.objectContaining({
          status: 'thinking',
        }),
      })
    );
    expect(addOrUpdateMessageMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: 'thinking',
        msg_id: 'msg-1',
        content: expect.objectContaining({
          status: 'done',
          duration: 3200,
        }),
      })
    );
    expect(addOrUpdateMessageMock).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        type: 'text',
        msg_id: 'msg-1',
      })
    );
  });

  it('preserves slash-command metadata from available_commands stream updates', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);

    const { result } = renderHook(() => useAcpMessage('conv-1'));

    act(() => {
      responseStreamHandlerRef.current?.({
        type: 'available_commands',
        data: {
          commands: [
            {
              name: 'review',
              description: 'Review the current diff',
              input: {
                hint: '⌘R',
              },
              _meta: {
                completion_behavior: 'neutral_tip_on_empty',
                empty_turn_tip_code: 'acp.empty_turn.choose_command',
                empty_turn_tip_params: {
                  command_count: 1,
                },
              },
            },
          ],
        },
        msg_id: 'cmd-1',
        conversation_id: 'conv-1',
      });
    });

    await waitFor(() => {
      expect(result.current.slashCommands).toEqual([
        {
          name: 'review',
          description: 'Review the current diff',
          hint: '⌘R',
          kind: 'template',
          source: 'acp',
          selectionBehavior: 'insert',
          completionBehavior: 'neutral_tip_on_empty',
          emptyTurnTipCode: 'acp.empty_turn.choose_command',
          emptyTurnTipParams: {
            command_count: 1,
          },
        },
      ]);
    });
  });

  it('loads initial slash commands after runtime ensure without legacy warmup', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);
    getSlashCommandsInvokeMock.mockResolvedValue([
      {
        command: 'review',
        description: 'Review the current diff',
        completion_behavior: 'neutral_tip_on_empty',
      },
    ]);

    const { result } = renderHook(() => useAcpMessage('conv-1'));

    await waitFor(() => {
      expect(ensureRuntimeInvokeMock).toHaveBeenCalledWith({ conversation_id: 'conv-1' });
      expect(getSlashCommandsInvokeMock).toHaveBeenCalledWith({ conversation_id: 'conv-1' });
    });
    await waitFor(() => {
      expect(result.current.slashCommands).toEqual([
        {
          name: 'review',
          description: 'Review the current diff',
          kind: 'template',
          source: 'acp',
          selectionBehavior: 'insert',
          completionBehavior: 'neutral_tip_on_empty',
        },
      ]);
    });
  });

  it('uses injected runtime preparation for initial slash commands in team mode', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);
    const prepareRuntime = vi.fn().mockResolvedValue(undefined);
    getSlashCommandsInvokeMock.mockResolvedValue([
      {
        command: 'review',
        description: 'Review the current diff',
      },
    ]);

    const { result } = renderHook(() => useAcpMessage('conv-1', { prepareRuntime }));

    await waitFor(() => {
      expect(prepareRuntime).toHaveBeenCalled();
      expect(getSlashCommandsInvokeMock).toHaveBeenCalledWith({ conversation_id: 'conv-1' });
    });
    expect(ensureRuntimeInvokeMock).not.toHaveBeenCalled();

    act(() => {
      result.current.fetchSlashCommands();
    });

    await waitFor(() => {
      expect(prepareRuntime).toHaveBeenCalledTimes(2);
    });
    expect(ensureRuntimeInvokeMock).not.toHaveBeenCalled();
  });

  it('deduplicates slash command fetches while a request is in flight', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);
    const slashCommandsDeferred = deferred<
      Array<{
        command: string;
        description: string;
      }>
    >();
    getSlashCommandsInvokeMock.mockReturnValue(slashCommandsDeferred.promise);

    const { result } = renderHook(() => useAcpMessage('conv-1'));

    await waitFor(() => {
      expect(getSlashCommandsInvokeMock).toHaveBeenCalledTimes(1);
    });

    act(() => {
      result.current.fetchSlashCommands();
    });

    await waitFor(() => {
      expect(getSlashCommandsInvokeMock).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      slashCommandsDeferred.resolve([
        {
          command: 'review',
          description: 'Review the current diff',
        },
      ]);
      await slashCommandsDeferred.promise;
    });

    await waitFor(() => {
      expect(result.current.slashCommands).toEqual([
        {
          name: 'review',
          description: 'Review the current diff',
          kind: 'template',
          source: 'acp',
          selectionBehavior: 'insert',
        },
      ]);
    });
  });

  it('normalizes team teammate messages before inserting them into the message list', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);

    renderHook(() => useAcpMessage('leader-conversation-1'));

    act(() => {
      responseStreamHandlerRef.current?.({
        type: 'teammate_message',
        data: {
          id: 'projected-message-1',
          type: 'text',
          msg_id: 'projected-message-1',
          conversation_id: 'leader-conversation-1',
          position: 'left',
          status: 'finish',
          content: {
            content: '[Codex Assistant] idle',
            teammate_message: true,
            sender_name: 'Codex Assistant',
            sender_backend: 'codex',
            sender_conversation_id: 'teammate-conversation-1',
          },
        },
        msg_id: 'projected-message-1',
        conversation_id: 'leader-conversation-1',
      } as unknown as IResponseMessage);
    });

    expect(addOrUpdateMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'text',
        msg_id: 'projected-message-1',
        conversation_id: 'leader-conversation-1',
        content: {
          content: '[Codex Assistant] idle',
          teammateMessage: true,
          senderName: 'Codex Assistant',
          senderAgentType: 'codex',
          senderConversationId: 'teammate-conversation-1',
        },
      })
    );
  });

  it('renders an advisory tips notice without lighting the running timer', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);

    const { result } = renderHook(() => useAcpMessage('conv-1'));

    await waitFor(() => {
      expect(result.current.hasHydratedRunningState).toBe(true);
    });
    expect(result.current.running).toBe(false);

    // A backend Notice (a rejected mode/model/effort switch, or a codex out-of-turn
    // warning) arrives as a `tips` frame while the conversation is idle. It must merge
    // for display but must NOT set running — falling through to the `default` arm's
    // setRunning(true) would light a spurious timer bar with no terminal to clear it.
    act(() => {
      responseStreamHandlerRef.current?.({
        type: 'tips',
        data: {
          content: 'set effort: rejected by agent',
          type: 'warning',
        },
        msg_id: 'msg-tip-1',
        conversation_id: 'conv-1',
      } as unknown as IResponseMessage);
    });

    expect(addOrUpdateMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tips',
        msg_id: 'msg-tip-1',
        conversation_id: 'conv-1',
        content: expect.objectContaining({
          content: 'set effort: rejected by agent',
          type: 'warning',
        }),
      })
    );
    expect(result.current.running).toBe(false);
  });

  it('hydrates the context-usage indicator from the backend snapshot after runtime ensure', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);
    getUsageInvokeMock.mockResolvedValue({ used: 52_000, size: 1_048_576 });

    const { result } = renderHook(() => useAcpMessage('conv-1'));

    await waitFor(() => {
      expect(result.current.tokenUsage).toEqual({ total_tokens: 52_000 });
    });
    expect(result.current.context_limit).toBe(1_048_576);
  });

  it('keeps the indicator hidden when the backend has no usage snapshot yet', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);
    getUsageInvokeMock.mockResolvedValue(null);

    const { result } = renderHook(() => useAcpMessage('conv-1'));

    await waitFor(() => {
      expect(getUsageInvokeMock).toHaveBeenCalledWith({ conversation_id: 'conv-1' });
    });
    expect(result.current.tokenUsage).toBeNull();
    expect(result.current.context_limit).toBe(0);
  });

  it('does not clobber live stream usage with a slower HTTP snapshot', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);
    const usageDeferred = deferred<{ used: number; size: number }>();
    getUsageInvokeMock.mockReturnValue(usageDeferred.promise);

    const { result } = renderHook(() => useAcpMessage('conv-1'));

    await waitFor(() => {
      expect(getUsageInvokeMock).toHaveBeenCalledTimes(1);
    });

    // A live acp_context_usage frame lands before the HTTP snapshot resolves.
    act(() => {
      responseStreamHandlerRef.current?.({
        type: 'acp_context_usage',
        data: { used: 90_000, size: 0 },
        msg_id: 'usage-1',
        conversation_id: 'conv-1',
      } as unknown as IResponseMessage);
    });

    await act(async () => {
      usageDeferred.resolve({ used: 50, size: 200_000 });
      await usageDeferred.promise;
    });

    await waitFor(() => {
      // The stale snapshot must not overwrite the live counter, but it may
      // still fill in the context window the live frame did not carry.
      expect(result.current.context_limit).toBe(200_000);
    });
    expect(result.current.tokenUsage).toEqual({ total_tokens: 90_000 });
  });

  it('survives a failing usage snapshot request without touching indicator state', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);
    getUsageInvokeMock.mockRejectedValue(new Error('no active task'));

    const { result } = renderHook(() => useAcpMessage('conv-1'));

    await waitFor(() => {
      expect(result.current.hasHydratedRunningState).toBe(true);
    });
    expect(result.current.tokenUsage).toBeNull();
    expect(result.current.context_limit).toBe(0);
  });

  it('clears pre-compaction usage and ignores an older in-flight snapshot', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);
    const snapshot = deferred<{ used: number; size: number }>();
    getUsageInvokeMock.mockReturnValue(snapshot.promise);
    const { result } = renderHook(() => useAcpMessage('conv-1'));
    await waitFor(() => expect(getUsageInvokeMock).toHaveBeenCalledTimes(1));
    const notify = (data: unknown) =>
      act(() =>
        responseStreamHandlerRef.current?.({
          type: 'acp_context_usage',
          data,
          msg_id: 'usage',
          conversation_id: 'conv-1',
        })
      );

    notify(contextControls.knownUsage);
    expect(result.current.tokenUsage?.total_tokens).toBe(18_432);
    notify(contextControls.unknownUsage);
    await act(async () => snapshot.resolve(contextControls.knownUsage));
    expect(result.current.tokenUsage).toBeNull();
    expect(result.current.context_limit).toBe(0);

    notify({ ...contextControls.knownUsage, used: 897 });
    expect(result.current.tokenUsage?.total_tokens).toBe(897);
  });

  it('suppresses historical usage carried in an unknown snapshot on reload', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);
    getUsageInvokeMock.mockResolvedValue(contextControls.unknownUsage);
    const { result } = renderHook(() => useAcpMessage('conv-1'));
    await waitFor(() => expect(getUsageInvokeMock).toHaveBeenCalledTimes(1));
    expect(result.current.tokenUsage).toBeNull();
  });

  it('keeps Stop unavailable from manual compaction progress until the turn ends', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);
    const { result } = renderHook(() => useAcpMessage('conv-1'));
    await waitFor(() => expect(result.current.hasHydratedRunningState).toBe(true));
    act(() =>
      responseStreamHandlerRef.current?.({
        type: 'acp_tool_call',
        data: { _meta: contextControls.manualCompactionStarted._meta },
        msg_id: 'compact',
        conversation_id: 'conv-1',
      })
    );
    expect(result.current.manualCompactionRunning).toBe(true);

    act(() =>
      responseStreamHandlerRef.current?.({
        type: 'finish',
        data: {},
        msg_id: 'compact',
        conversation_id: 'conv-1',
      })
    );
    expect(result.current.manualCompactionRunning).toBe(false);
  });

  it('preserves the turn start timestamp when switching away and back to a running conversation', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);

    const { result, rerender } = renderHook(({ id }) => useAcpMessage(id), {
      initialProps: { id: 'conv-1' },
    });
    await waitFor(() => {
      expect(result.current.hasHydratedRunningState).toBe(true);
    });
    expect(result.current.turnStartedAtMs).toBeNull();

    // User sends a message at t=100s — the send box flips aiProcessing on.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    act(() => {
      result.current.setAiProcessing(true);
    });
    expect(result.current.turnStartedAtMs).toBe(100_000);

    // Switch to another conversation while the backend keeps processing conv-1.
    vi.mocked(getConversationOrNull).mockImplementation((id: string) =>
      Promise.resolve(id === 'conv-1' ? ({ runtime: { is_processing: true } } as never) : null)
    );
    nowSpy.mockReturnValue(200_000);
    rerender({ id: 'conv-2' });
    await waitFor(() => {
      expect(result.current.hasHydratedRunningState).toBe(true);
    });
    expect(result.current.turnStartedAtMs).toBeNull();

    // Switch back — hydration restores processing state with the ORIGINAL start
    // time, so the elapsed indicator does not restart from zero.
    rerender({ id: 'conv-1' });
    await waitFor(() => {
      expect(result.current.aiProcessing).toBe(true);
    });
    expect(result.current.turnStartedAtMs).toBe(100_000);
    nowSpy.mockRestore();
  });

  it('clears the turn start timestamp when the turn finishes', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);

    const { result } = renderHook(() => useAcpMessage('conv-1'));
    await waitFor(() => {
      expect(result.current.hasHydratedRunningState).toBe(true);
    });

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    act(() => {
      result.current.setAiProcessing(true);
    });
    expect(result.current.turnStartedAtMs).toBe(100_000);

    act(() => {
      responseStreamHandlerRef.current?.({
        type: 'finish',
        data: null,
        msg_id: 'msg-1',
        conversation_id: 'conv-1',
      });
    });
    expect(result.current.turnStartedAtMs).toBeNull();

    // The next turn gets a fresh origin instead of inheriting the stale one.
    nowSpy.mockReturnValue(300_000);
    act(() => {
      result.current.setAiProcessing(true);
    });
    expect(result.current.turnStartedAtMs).toBe(300_000);
    nowSpy.mockRestore();
  });

  it.each([null, 'turn-1'])('shows a restarting agent as work only while a turn runs (turn: %s)', async (turn_id) => {
    // The Host still puts the agent away when the user comes straight back to the chat.
    vi.mocked(getConversationOrNull).mockResolvedValue({
      runtime: { state: 'restarting', turn_id, is_processing: true },
    } as never);
    const { result } = renderHook(() => useAcpMessage('conv-1'));

    await waitFor(() => expect(result.current.hasHydratedRunningState).toBe(true));
    expect(result.current.aiProcessing).toBe(turn_id !== null);
    expect(result.current.running).toBe(turn_id !== null);
  });

  it('drops a stale turn start timestamp when hydration reports the conversation idle', async () => {
    vi.mocked(getConversationOrNull).mockResolvedValue(null);

    const { result, rerender } = renderHook(({ id }) => useAcpMessage(id), {
      initialProps: { id: 'conv-1' },
    });
    await waitFor(() => {
      expect(result.current.hasHydratedRunningState).toBe(true);
    });

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    act(() => {
      result.current.setAiProcessing(true);
    });
    expect(result.current.turnStartedAtMs).toBe(100_000);
    nowSpy.mockRestore();

    // Turn ends while the user is on another conversation: switching back finds
    // the backend idle, so the recorded origin must be discarded.
    rerender({ id: 'conv-2' });
    await waitFor(() => {
      expect(result.current.hasHydratedRunningState).toBe(true);
    });
    rerender({ id: 'conv-1' });
    await waitFor(() => {
      expect(result.current.hasHydratedRunningState).toBe(true);
    });
    expect(result.current.aiProcessing).toBe(false);
    expect(result.current.turnStartedAtMs).toBeNull();

    // A later turn starts from its own send time, not the stale origin.
    const nowSpy2 = vi.spyOn(Date, 'now').mockReturnValue(500_000);
    act(() => {
      result.current.setAiProcessing(true);
    });
    expect(result.current.turnStartedAtMs).toBe(500_000);
    nowSpy2.mockRestore();
  });
});

describe('tokenUsageFromAcpUsage', () => {
  it('maps used, cost, and _meta breakdown from a UsageUpdate payload', () => {
    const usage = tokenUsageFromAcpUsage({
      used: 14_118,
      cost: { amount: 0.42, currency: 'USD' },
      _meta: {
        input_tokens: 14_088,
        output_tokens: 30,
        cached_read_tokens: 14_080,
        not_a_counter: 'ignore-me',
      },
    });

    expect(usage.total_tokens).toBe(14_118);
    expect(usage.cost).toEqual({ amount: 0.42, currency: 'USD' });
    expect(usage.breakdown).toEqual({
      input_tokens: 14_088,
      output_tokens: 30,
      cached_read_tokens: 14_080,
    });
  });

  it('omits cost and breakdown when the payload carries neither', () => {
    const usage = tokenUsageFromAcpUsage({ used: 12_600 });
    expect(usage).toEqual({ total_tokens: 12_600 });
  });

  it('drops a zero-amount cost as unreported', () => {
    const usage = tokenUsageFromAcpUsage({ used: 10, cost: { amount: 0, currency: 'USD' } });
    expect(usage.cost).toBeUndefined();
  });
});
