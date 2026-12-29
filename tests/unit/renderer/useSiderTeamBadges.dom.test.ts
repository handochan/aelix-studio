import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { SWRConfig } from 'swr';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The bridge: every event has one channel, every call is recorded. */
const bridge = vi.hoisted(() => {
  const handlers = new Map<string, Set<(event: unknown) => void>>();
  const replies = new Map<string, () => unknown>();
  const calls: string[] = [];
  const at = (path: string): unknown =>
    new Proxy(
      {},
      {
        get(_target, key) {
          if (typeof key !== 'string' || key === 'then') return undefined;
          if (key === 'on') {
            return (handler: (event: unknown) => void) => {
              handlers.set(path, (handlers.get(path) ?? new Set()).add(handler));
              return () => handlers.get(path)?.delete(handler);
            };
          }
          if (key === 'invoke') {
            return async () => {
              calls.push(path);
              return replies.get(path)?.();
            };
          }
          return at(path ? `${path}.${key}` : key);
        },
      }
    );
  const emit = (path: string, event: unknown = {}) => handlers.get(path)?.forEach((handler) => handler(event));
  return { at, emit, calls, handlers, replies };
});

vi.mock('@/common', () => ({ ipcBridge: bridge.at('') }));
vi.mock('@/common/adapter/httpBridge', () => ({ wsEmitter: (name: string) => bridge.at(name) }));
vi.mock('@renderer/hooks/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'user-1' } }) }));

type Requests = Record<string, number>;
const team = (id: string, requests: Requests) => ({
  id,
  name: id,
  assistants: Object.entries(requests).map(([conversation_id, pending_confirmations]) => ({
    slot_id: conversation_id,
    conversation_id,
    pending_confirmations,
  })),
});

const reads = () => bridge.calls.filter((path) => path === 'team.list').length;
const stream = (conversation_id: string, type: string, data: unknown = {}) =>
  act(() => bridge.emit('conversation.responseStream', { conversation_id, type, data, msg_id: 'message' }));
const ask = (conversation_id: string, call: string) =>
  stream(conversation_id, 'acp_permission', { tool_call: { tool_call_id: call } });
const toolUpdate = (conversation_id: string, call: string, status: string) =>
  stream(conversation_id, 'acp_tool_call', { update: { tool_call_id: call, status } });
const answer = (conversation_id: string, id: string) =>
  act(() => bridge.emit('conversation.confirmation.remove', { conversation_id, id }));

/** What the Host answers from now on, in number of requests per member. */
const hostLists = (...teams: ReturnType<typeof team>[]) =>
  bridge.replies.set('team.list', () => structuredClone(teams));

/** An event that makes the sidebar read the Team list again. */
const readAgain = async (event = 'team.renamed') => {
  const before = reads();
  act(() => bridge.emit(event));
  await waitFor(() => expect(reads()).toBeGreaterThan(before));
  await act(async () => {});
};

/** The sidebar of a window that shows another chat. */
const openSidebar = async () => {
  const { useSiderTeamBadges } = await import('@/renderer/pages/team/hooks/useSiderTeamBadges');
  const { useTeamList } = await import('@/renderer/pages/team/hooks/useTeamList');
  const { useConversationListSync } =
    await import('@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync');
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(SWRConfig, { value: { provider: () => new Map(), errorRetryInterval: 1 } }, children);
  const { result } = renderHook(
    () => {
      const { setActiveConversation } = useConversationListSync();
      const { teams } = useTeamList();
      return { badges: useSiderTeamBadges(teams), setActiveConversation, teams };
    },
    { wrapper }
  );
  await waitFor(() => expect(result.current.teams).not.toHaveLength(0));
  act(() => result.current.setActiveConversation('another-chat'));
  return { badge: (id = 'team') => result.current.badges.get(id), teams: () => result.current.teams };
};

beforeEach(() => {
  vi.resetModules();
  bridge.handlers.clear();
  bridge.calls.length = 0;
  hostLists(team('team', { lead: 0, mate: 0 }), team('other', { stranger: 0 }));
});

describe('badge of a Team in the sidebar while another chat is open', () => {
  it('counts a request of a member as it arrives', async () => {
    const { badge } = await openSidebar();

    ask('mate', 'write');

    expect(badge()).toBe(1);
    expect(badge('other')).toBe(0);
    expect(reads()).toBe(1);
  });

  it('counts the requests of two members at once and drops each with its own answer', async () => {
    const { badge } = await openSidebar();
    ask('lead', 'write');
    ask('mate', 'write');
    expect(badge()).toBe(2);

    answer('mate', 'write');
    expect(badge()).toBe(1);

    answer('lead', 'write');
    expect(badge()).toBe(0);
  });

  it('counts a request of an Aion member, which carries no tool call', async () => {
    const { badge } = await openSidebar();
    stream('mate', 'acp_permission', { id: 'request', call_id: 'call' });
    expect(badge()).toBe(1);

    answer('mate', 'request');
    expect(badge()).toBe(0);
  });

  it.each(['failed', 'completed'])('drops a request that nobody answered once its tool has %s', async (status) => {
    const { badge } = await openSidebar();
    ask('mate', 'write');
    toolUpdate('mate', 'read', status);
    toolUpdate('mate', 'write', 'in_progress');
    expect(badge()).toBe(1);

    toolUpdate('mate', 'write', status);
    expect(badge()).toBe(0);
  });

  it('ignores the answer to a request it never heard of', async () => {
    const { badge } = await openSidebar();
    answer('mate', 'unknown-to-this-window');
    expect(badge()).toBe(0);

    ask('mate', 'write');
    expect(badge()).toBe(1);
  });

  it.each([
    ['finish', {}],
    ['error', {}],
    ['agent_status', { status: 'disconnected' }],
  ])('drops all requests of a member whose run ends with %s', async (type, data) => {
    const { badge } = await openSidebar();
    ask('mate', 'write');
    ask('mate', 'edit');
    ask('lead', 'write');
    expect(badge()).toBe(3);

    stream('mate', type, data);
    expect(badge()).toBe(1);
  });

  it('forgets a deleted Team', async () => {
    const { badge, teams } = await openSidebar();
    ask('mate', 'write');

    hostLists(team('other', { stranger: 0 }));
    act(() => bridge.emit('conversation.listChanged', { conversation_id: 'mate', action: 'deleted' }));
    expect(badge()).toBe(0);
    await readAgain('team.removed');
    expect(teams()).toHaveLength(1);
    expect(badge()).toBeUndefined();
  });
});

describe('badge of a Team when the Team list is read', () => {
  it('starts with the requests from before the window opened, without asking for each chat', async () => {
    hostLists(team('team', { lead: 2, mate: 1 }));
    const { badge } = await openSidebar();
    toolUpdate('lead', 'read', 'failed');
    expect(badge()).toBe(3);

    answer('lead', 'unknown-to-this-window');
    expect(badge()).toBe(2);

    stream('lead', 'finish');
    expect(badge()).toBe(1);
    expect(bridge.calls).not.toContain('conversation.confirmation.list');
  });

  it('adds a new request to those from before the window opened', async () => {
    hostLists(team('team', { lead: 0, mate: 1 }));
    const { badge } = await openSidebar();

    ask('mate', 'write');
    expect(badge()).toBe(2);
    answer('mate', 'write');
    expect(badge()).toBe(1);
  });

  it('does not count a request twice', async () => {
    const { badge } = await openSidebar();
    ask('mate', 'write');

    hostLists(team('team', { lead: 0, mate: 1 }));
    await readAgain();
    expect(badge()).toBe(1);
  });

  it('does not take the summary of an opened member for a request of its own', async () => {
    const { badge } = await openSidebar();
    const { reconcileWaitingConfirmationFromRuntime } =
      await import('@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync');
    ask('mate', 'write');
    act(() => {
      reconcileWaitingConfirmationFromRuntime('mate', 1);
      reconcileWaitingConfirmationFromRuntime('lead', 1);
    });
    expect(badge()).toBe(1);

    hostLists(team('team', { lead: 1, mate: 1 }));
    await readAgain();
    expect(badge()).toBe(2);
  });

  it('does not bring back a request that was settled while the list was on its way', async () => {
    const { badge } = await openSidebar();
    ask('mate', 'write');
    answer('mate', 'write');

    hostLists(team('team', { lead: 0, mate: 1 }));
    await readAgain();
    expect(badge()).toBe(0);
  });

  it('follows a member that joins later, also when it asks before the list names it', async () => {
    const { badge } = await openSidebar();
    ask('newcomer', 'write');
    expect(badge()).toBe(0);

    hostLists(team('team', { lead: 0, mate: 0, newcomer: 1 }));
    await readAgain('team.agentSpawned');
    expect(badge()).toBe(1);
  });

  it('takes over what changed while the window was offline', async () => {
    const { badge } = await openSidebar();
    ask('lead', 'answered-meanwhile');

    // The same list as before the gap, so the hook gets no new data.
    await readAgain('realtime.reconnected');
    expect(badge()).toBe(0);

    hostLists(team('team', { lead: 0, mate: 1 }));
    await readAgain('realtime.reconnected');
    expect(badge()).toBe(1);
  });

  it('keeps the badge while the list cannot be read after a gap', async () => {
    const { badge } = await openSidebar();
    ask('lead', 'write');

    bridge.replies.set('team.list', () => Promise.reject(new Error('offline')));
    await readAgain('realtime.reconnected');
    expect(badge()).toBe(1);

    hostLists(team('team', { lead: 0, mate: 0 }));
    await waitFor(() => expect(badge()).toBe(0));
  });
});
