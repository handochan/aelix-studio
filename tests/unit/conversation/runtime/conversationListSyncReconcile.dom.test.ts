/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Reconcile wiring: `reconcileGeneratingFromRuntime` lets an authoritative
 * runtime summary (hydrate / send-accepted) relight the sidebar spinner when a
 * WS stream frame was missed (window reload/reconnect race). It must only
 * ever turn the flag ON — clearing stays exclusively with terminal stream
 * frames / turn.completed.
 */

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { IResponseMessage } from '@/common/adapter/ipcBridge';

type Handlers = {
  stream: ((message: IResponseMessage) => void) | undefined;
  list: ((event: { conversation_id: string; action: string }) => void) | undefined;
};
const on = vi.hoisted((): Handlers => ({ stream: undefined, list: undefined }));
vi.mock('@/common', () => ({
  ipcBridge: {
    database: {
      getUserConversations: { invoke: vi.fn(() => new Promise(() => {})) },
    },
    conversation: {
      listChanged: { on: (run: Handlers['list']) => ((on.list = run), () => {}) },
      responseStream: { on: (run: Handlers['stream']) => ((on.stream = run), () => {}) },
      turnCompleted: { on: () => () => {} },
      confirmation: { remove: { on: () => () => {} } },
    },
    application: {
      writeRendererLog: { invoke: vi.fn().mockResolvedValue(undefined) },
    },
    realtime: { reconnected: { on: () => () => {} } },
  },
}));

vi.mock('@/renderer/utils/emitter', () => ({ addEventListener: () => () => {} }));

import {
  reconcileGeneratingFromRuntime,
  reconcileWaitingConfirmationFromRuntime,
  syncOpenQuestions,
  useConversationListSync,
} from '@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync';

describe('reconcileGeneratingFromRuntime', () => {
  // Each test uses a distinct conversation id (conv-a/b/c/d) since the store
  // backing this hook is module-level and persists across tests in this file.

  it('marks a conversation generating when isProcessing is true', () => {
    const { result } = renderHook(() => useConversationListSync());

    act(() => {
      reconcileGeneratingFromRuntime('conv-a', true);
    });

    expect(result.current.isConversationGenerating('conv-a')).toBe(true);
  });

  it('does not touch other conversations when reconciling one id', () => {
    const { result } = renderHook(() => useConversationListSync());

    act(() => {
      reconcileGeneratingFromRuntime('conv-b', true);
    });

    expect(result.current.isConversationGenerating('conv-b')).toBe(true);
    expect(result.current.isConversationGenerating('conv-c')).toBe(false);
  });

  it('leaves the generating state unchanged when isProcessing is false', () => {
    const { result } = renderHook(() => useConversationListSync());

    act(() => {
      reconcileGeneratingFromRuntime('conv-d', false);
    });

    expect(result.current.isConversationGenerating('conv-d')).toBe(false);
  });
});

// The store is module-level, so every test uses its own conversation.
const open = () => renderHook(() => useConversationListSync()).result;
const stream = (conversation_id: string, message: Partial<IResponseMessage>): void =>
  act(() => on.stream?.({ conversation_id, msg_id: 'm-1', type: 'content', data: {}, ...message }));
const ordinary = { type: 'acp_permission', data: { tool_call: { tool_call_id: 'call-9' } } };

/**
 * Scoped questions of an S3 chat (Studio #93). Their frames reach only the windows subscribed
 * to that chat, so its model reports them through `syncOpenQuestions`.
 */
describe('syncOpenQuestions', () => {
  it('keeps a chat waiting past the end of the parent’s turn until its model says otherwise', () => {
    const store = open();
    act(() => syncOpenQuestions('conv-a', true));
    expect(store.current.isConversationWaitingConfirmation('conv-a')).toBe(true);
    stream('conv-a', { type: 'finish', turn_id: 'turn-1' });
    expect(store.current.isConversationWaitingConfirmation('conv-a')).toBe(true);
    act(() => syncOpenQuestions('conv-a', false));
    expect(store.current.isConversationWaitingConfirmation('conv-a')).toBe(false);
  });

  it('does not take a scoped question from the stream, where its removal may never arrive', () => {
    const store = open();
    stream('conv-b', { ...ordinary, bindingId: 'b-21', turn_id: 'turn-1' });
    expect(store.current.isConversationWaitingConfirmation('conv-b')).toBe(false);
    stream('conv-b', { ...ordinary, turn_id: 'turn-1' });
    expect(store.current.isConversationWaitingConfirmation('conv-b')).toBe(true);
  });

  it('does not show the parent as running for output outside its turns', () => {
    const store = open();
    const nested = { type: 'acp_tool_call', bindingId: 'b-21' };
    stream('conv-c', { ...ordinary, bindingId: 'b-21', turn_id: '' });
    stream('conv-c', { ...nested, turn_id: '' });
    expect(store.current.isConversationGenerating('conv-c')).toBe(false);
    stream('conv-c', { ...nested, turn_id: 'turn-notice-1' });
    expect(store.current.isConversationGenerating('conv-c')).toBe(true);
  });

  it('replaces the runtime’s count with what the model has read', () => {
    const store = open();
    act(() => reconcileWaitingConfirmationFromRuntime('conv-d', 1));
    expect(store.current.isConversationWaitingConfirmation('conv-d')).toBe(true);
    act(() => syncOpenQuestions('conv-d', false));
    expect(store.current.isConversationWaitingConfirmation('conv-d')).toBe(false);
  });

  it('keeps the runtime’s count for a chat without S3, and forgets what an earlier session reported', () => {
    const store = open();
    act(() => syncOpenQuestions('conv-e', true));
    act(() => syncOpenQuestions('conv-e', null));
    expect(store.current.isConversationWaitingConfirmation('conv-e')).toBe(false);
    act(() => reconcileWaitingConfirmationFromRuntime('conv-e', 1));
    act(() => syncOpenQuestions('conv-e', null));
    expect(store.current.isConversationWaitingConfirmation('conv-e')).toBe(true);
  });

  it('forgets a deleted chat', () => {
    const store = open();
    act(() => syncOpenQuestions('conv-f', true));
    act(() => on.list?.({ conversation_id: 'conv-f', action: 'deleted' }));
    expect(store.current.isConversationWaitingConfirmation('conv-f')).toBe(false);
  });
});
