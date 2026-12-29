/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 *
 * The side list and a Team page after a gap in the connection: what the Host pushed once in it is read again.
 */

import { act, renderHook } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { SWRConfig } from 'swr';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const bridge = await vi.hoisted(async () => (await import('../_helpers/recordedBridge')).createRecordedBridge());
vi.mock('@/common', () => ({ ipcBridge: bridge.at('') }));
vi.mock('@/common/adapter/httpBridge', async (original) => ({
  ...(await original<typeof import('@/common/adapter/httpBridge')>()),
  wsEmitter: (name: string) => bridge.at(name),
}));

import type { TTeam } from '@/common/types/team/teamTypes';
import { useConversationListSync } from '@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync';
import { useTeamSession } from '@/renderer/pages/team/hooks/useTeamSession';
import { useTeamWarmup } from '@/renderer/pages/team/hooks/useTeamWarmup';

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 10))));
const reconnect = async () => {
  await act(async () => bridge.emit('realtime.reconnected'));
  await settle();
};
const idle = { state: 'idle', is_processing: false, pending_confirmations: 0, turn_id: null };
const running = { ...idle, state: 'running', is_processing: true, turn_id: 'turn' };

const member = (slot_id: string) => ({ slot_id, conversation_id: 'chat-' + slot_id, status: 'idle' });
const work = (slot_id: string, state: string, blocked_reason: string | null = null) => ({
  slot_id,
  state,
  blocked_reason,
});

describe('the side list after a gap', () => {
  const runtimes = new Map<string, unknown>();
  let chats: string[] = [];
  const frame = (conversation_id: string, type: string, data: unknown = '') =>
    act(() =>
      bridge.emit('conversation.responseStream', { conversation_id, type, data, msg_id: 'm', turn_id: 'turn' })
    );
  const reads = () => bridge.asked('conversation.get').map((request) => (request as { id: string }).id);

  const open = async (...names: string[]) => {
    chats = names;
    const { result } = renderHook(() => useConversationListSync());
    act(() => bridge.emit('conversation.listChanged', { action: 'created', conversation_id: names[0] }));
    await settle();
    return result;
  };

  beforeEach(() => {
    bridge.reset();
    runtimes.clear();
    bridge.replies.set('database.getUserConversations', () => ({
      items: chats.map((id) => ({ id, name: id, type: 'acp', extra: { backend: 'claude' } })),
    }));
    bridge.replies.set('conversation.get', ({ id }: { id: string }) =>
      runtimes.has(id) ? { id, runtime: runtimes.get(id) } : Promise.reject(new Error('not asked for'))
    );
  });

  it('takes the busy mark from a chat that ended unheard, and only marked chats are read, once', async () => {
    const list = await open('a-ended', 'a-runs', 'a-still');
    frame('a-ended', 'start');
    frame('a-runs', 'start');
    runtimes.set('a-ended', idle);
    runtimes.set('a-runs', running);
    await reconnect();

    expect(list.current.isConversationGenerating('a-ended')).toBe(false);
    expect(list.current.hasCompletionUnread('a-ended')).toBe(true);
    expect(list.current.isConversationGenerating('a-runs')).toBe(true);
    expect(list.current.hasCompletionUnread('a-runs')).toBe(false);
    expect(reads().toSorted()).toEqual(['a-ended', 'a-runs']);
  });

  it('marks a chat that came to wait for the user, and unmarks one that was answered elsewhere', async () => {
    const list = await open('b-asks', 'b-answered');
    frame('b-asks', 'start');
    frame('b-answered', 'acp_permission', { tool_call: { tool_call_id: 'call' } });
    expect(list.current.isConversationWaitingConfirmation('b-answered')).toBe(true);
    runtimes.set('b-asks', { ...running, state: 'waiting_confirmation', pending_confirmations: 1 });
    runtimes.set('b-answered', running);
    await reconnect();

    expect(list.current.isConversationWaitingConfirmation('b-asks')).toBe(true);
    expect(list.current.isConversationWaitingConfirmation('b-answered')).toBe(false);
  });

  it('believes a frame that came after the reconnect more than an answer from before it', async () => {
    const list = await open('c-again');
    frame('c-again', 'start');
    let answer!: (conversation: unknown) => void;
    bridge.replies.set('conversation.get', () => new Promise((resolve) => (answer = resolve)));
    act(() => bridge.emit('realtime.reconnected'));
    frame('c-again', 'start');
    frame('c-again', 'ask', { request_id: 'question' });
    await act(async () => answer({ id: 'c-again', runtime: idle }));

    expect(list.current.isConversationGenerating('c-again')).toBe(true);
    expect(list.current.isConversationWaitingConfirmation('c-again')).toBe(true);
  });

  it('shows the chats that came in the gap, and keeps the list while the Host cannot be read', async () => {
    const list = await open('d-old');
    chats = ['d-new', 'd-old'];
    await reconnect();
    expect(list.current.conversations.map(({ id }) => id)).toEqual(['d-new', 'd-old']);

    vi.spyOn(console, 'error').mockImplementation(() => {});
    bridge.replies.set('database.getUserConversations', () => Promise.reject(new TypeError('Failed to fetch')));
    await reconnect();
    expect(list.current.conversations).toHaveLength(2);
  });
});

describe('a Team page after a gap', () => {
  const team = {
    id: 'team',
    assistants: ['busy', 'done', 'broken', 'heard'].map(member),
  } as never as TTeam;
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(SWRConfig, { value: { provider: () => new Map(), dedupingInterval: 0 } }, children);
  const push = (slot_id: string, status: string) =>
    act(() => bridge.emit('team.agentStatusChanged', { team_id: 'team', slot_id, status }));

  beforeEach(() => bridge.reset());

  it('reads its members and what each of them does, once', async () => {
    bridge.replies.set('team.get', () => team);
    const { result } = renderHook(() => useTeamSession(team), { wrapper });
    await settle();
    for (const id of ['done', 'broken', 'heard']) push(id, 'working');
    const before = bridge.asked('team.get').length;
    let answer!: (state: unknown) => void;
    bridge.replies.set('team.getRunState', () => new Promise((resolve) => (answer = resolve)));

    act(() => bridge.emit('realtime.reconnected'));
    push('heard', 'completed');
    await act(async () =>
      answer({
        slot_work: [
          work('busy', 'running'),
          work('done', 'idle'),
          work('broken', 'blocked', 'runtime_failed'),
          work('heard', 'running'),
        ],
      })
    );

    const status = Object.fromEntries([...result.current.statusMap].map(([id, info]) => [id, info.status]));
    expect(status).toEqual({ busy: 'active', done: 'idle', broken: 'failed', heard: 'completed' });
    expect(bridge.asked('team.get')).toHaveLength(before + 1);
    expect(bridge.asked('team.getRunState')).toHaveLength(1);
  });

  it('shows nobody at work when the session has ended in the gap', async () => {
    const { result } = renderHook(() => useTeamSession(team), { wrapper });
    await settle();
    push('busy', 'working');
    push('done', 'completed');
    bridge.replies.set('team.getRunState', () => ({ session_generation: null, active_run: null, slot_work: [] }));
    await reconnect();
    expect(result.current.statusMap.get('busy')?.status).toBe('idle');
    expect(result.current.statusMap.get('done')?.status).toBe('completed');
  });

  it('forgets how its members started, unless the start of the Team has failed', async () => {
    const { result } = renderHook(() => useTeamWarmup('team'), { wrapper });
    await settle();
    const starts = (status: string) =>
      act(() => bridge.emit('team.agentRuntimeStatusChanged', { team_id: 'team', slot_id: 'm', status }));
    starts('pending');
    await reconnect();
    // The Team that is read again tells what the member does now.
    expect(result.current.runtimeStatus.size).toBe(0);
    expect(bridge.asked('team.ensureSession')).toHaveLength(1);

    starts('failed');
    act(() => bridge.emit('team.sessionStatusChanged', { team_id: 'team', status: 'failed' }));
    await reconnect();
    expect(result.current.runtimeStatus.get('m')?.status).toBe('failed');
    expect(bridge.asked('team.ensureSession')).toHaveLength(1);
  });
});
