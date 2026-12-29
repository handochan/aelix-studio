/** Approval requests of Aelix chats that are not open in this window (Studio #193). */
import React from 'react';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IResponseMessage } from '@/common/adapter/ipcBridge';
import type { TConversationRuntimeSummary } from '@/common/config/storage';
import { CONVERSATION, createHost, questionFrame } from '../../../../fixtures/studio-93-s3/host';

type Runtime = Pick<TConversationRuntimeSummary, 'state' | 'has_task' | 'is_processing' | 'pending_confirmations'>;
type Chat = { id: string; name: string; type: string; extra: Record<string, unknown> };

/** The Host as this window sees it. */
const host = vi.hoisted(() => ({
  chats: [] as Chat[],
  /** The runtime of each chat, or the HTTP status its read fails with. */
  runtimes: new Map<string, Runtime | number>(),
  reads: [] as string[],
  /** Set to hold the answers back. */
  hold: null as Promise<void> | null,
  shown: [] as { body: string; conversation_id?: string }[],
  listeners: new Map<string, Set<(event: unknown) => void>>(),
  desktop: true,
  navigate: vi.fn(),
}));

vi.mock('@/common', async () => {
  const { BackendHttpError } = await import('@/common/adapter/httpBridge');
  const emitter = (name: string) => ({
    on: (run: (event: unknown) => void) => {
      const runs = host.listeners.get(name) ?? new Set();
      host.listeners.set(name, runs.add(run));
      return () => runs.delete(run);
    },
  });
  const read = async ({ id }: { id: string }) => {
    host.reads.push(id);
    await host.hold;
    const runtime = host.runtimes.get(id);
    if (typeof runtime === 'number') {
      throw new BackendHttpError({ method: 'GET', path: '/api/conversations/' + id, status: runtime, body: undefined });
    }
    return {
      id,
      runtime: runtime ?? { state: 'idle', has_task: false, is_processing: false, pending_confirmations: 0 },
    };
  };
  return {
    ipcBridge: {
      application: { writeRendererLog: { invoke: async () => {} } },
      database: { getUserConversations: { invoke: async () => ({ items: host.chats }) } },
      notification: { show: { invoke: async (shown: { body: string }) => void host.shown.push(shown) } },
      realtime: { reconnected: emitter('reconnected') },
      conversation: {
        get: { invoke: read },
        listChanged: emitter('listChanged'),
        turnCompleted: emitter('turnCompleted'),
        responseStream: emitter('stream'),
        confirmation: { remove: emitter('removed') },
      },
    },
  };
});
vi.mock('@/common/adapter/httpBridge', async (original) => ({
  ...(await original<typeof import('@/common/adapter/httpBridge')>()),
  wsEmitter: (name: string) => ({
    on: (run: (event: unknown) => void) => {
      const channel = name.replace('realtime.', '');
      const runs = host.listeners.get(channel) ?? new Set();
      host.listeners.set(channel, runs.add(run));
      return () => runs.delete(run);
    },
  }),
}));
vi.mock('@/renderer/utils/platform', () => ({ isElectronDesktop: () => host.desktop }));
vi.mock('@/common/config/configService', () => ({ configService: { get: () => true } }));
vi.mock('react-router-dom', () => ({ useNavigate: () => host.navigate }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, args?: { name?: string }) => (args?.name ? `${key}: ${args.name}` : key) }),
}));

const aelix = (id: string, extra: Record<string, unknown> = {}): Chat => ({
  id,
  name: 'Chat ' + id,
  type: 'acp',
  extra: { backend: 'aelix', ...extra },
});
const RUNNING: Runtime = { state: 'running', has_task: true, is_processing: true, pending_confirmations: 0 };
const asking = (count = 1): Runtime => ({ ...RUNNING, state: 'waiting_confirmation', pending_confirmations: count });
/** The parent is idle, and a background child keeps the session open. */
const childAsking: Runtime = { state: 'idle', has_task: true, is_processing: false, pending_confirmations: 1 };
const NAMED = 'settings.browserNotification.bodyConfirmationNamed: Chat ';

const INTERVAL = 10_000;
const pass = (ms = 0): Promise<unknown> => act(() => vi.advanceTimersByTimeAsync(ms));
const emit = (name: string, event?: unknown): void => act(() => host.listeners.get(name)?.forEach((run) => run(event)));
const stream = (conversation_id: string, message: Partial<IResponseMessage>): void =>
  emit('stream', { conversation_id, msg_id: 'm-1', turn_id: 'turn-1', data: {}, ...message });
/** The chat starts a turn, which every window of the user hears. */
const starts = (id: string, runtime: Runtime | number = RUNNING): void => {
  host.runtimes.set(id, runtime);
  stream(id, { type: 'start' });
};

/** A fresh window: the signed-in layout with its list and notifications, and the chats it shows. */
async function openWindow() {
  vi.resetModules();
  const { useConversationListSync } =
    await import('@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync');
  const { useDesktopTurnNotification } =
    await import('@/renderer/hooks/system/notification/useDesktopTurnNotification');
  const { useBrowserNotification } = await import('@/renderer/hooks/system/notification/useBrowserNotification');
  const { ChildRecordsProvider } =
    await import('@/renderer/pages/conversation/Messages/acp/SubagentProgress/ChildRecordsContext');
  const layout = renderHook(() => {
    useDesktopTurnNotification();
    useBrowserNotification();
    return useConversationListSync();
  });
  await pass();
  return {
    waits: (id: string): boolean => layout.result.current.isConversationWaitingConfirmation(id),
    signOut: layout.unmount,
    /** Show a chat; the result leaves it again. */
    show: async (id: string, transport = createHost().transport): Promise<() => void> => {
      const chat = render(
        <ChildRecordsProvider conversationId={id} enabled transport={transport}>
          {null}
        </ChildRecordsProvider>
      );
      await pass();
      return chat.unmount;
    },
  };
}
/** A window whose first look at the latest chats is over. */
async function settledWindow() {
  const window = await openWindow();
  await pass(INTERVAL);
  host.reads.length = 0;
  return window;
}

beforeEach(() => {
  vi.useFakeTimers();
  host.chats = [aelix('a'), aelix('b'), aelix(CONVERSATION)];
  host.runtimes.clear();
  host.reads.length = 0;
  host.hold = null;
  host.shown.length = 0;
  host.listeners.clear();
  host.desktop = true;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('an approval request of a chat that is not open', () => {
  it('is marked and announced once when the parent of a running chat asks', async () => {
    const window = await settledWindow();
    starts('a');
    await pass(INTERVAL);
    expect([window.waits('a'), host.shown]).toEqual([false, []]);
    host.runtimes.set('a', asking());
    await pass(INTERVAL);
    expect(window.waits('a')).toBe(true);
    await pass(3 * INTERVAL);
    expect(host.shown).toEqual([{ title: 'login.brand', body: NAMED + 'a', conversation_id: 'a' }]);
  });

  it('is marked and announced when a background child asks after the chat was left', async () => {
    const window = await settledWindow();
    const leave = await window.show(CONVERSATION);
    leave();
    host.runtimes.set(CONVERSATION, childAsking);
    await pass(INTERVAL);
    expect(window.waits(CONVERSATION)).toBe(true);
    expect(host.shown.map(({ body }) => body)).toEqual([NAMED + CONVERSATION]);
    // The end of a turn says nothing about a child.
    stream(CONVERSATION, { type: 'finish' });
    expect(window.waits(CONVERSATION)).toBe(true);
  });

  it('loses its mark within one interval after an answer in another window', async () => {
    const window = await settledWindow();
    starts('a', asking());
    await pass(INTERVAL);
    host.runtimes.set('a', RUNNING);
    await pass(INTERVAL);
    expect(window.waits('a')).toBe(false);
  });

  it('is noticed in the new chat of a schedule, whose only frame comes before the list has it', async () => {
    const window = await settledWindow();
    host.chats = [...host.chats, aelix('new')];
    starts('new', asking());
    await pass(INTERVAL);
    expect(window.waits('new')).toBe(true);
  });

  it('is announced again only for a further request', async () => {
    await settledWindow();
    starts('a', asking(1));
    await pass(INTERVAL);
    for (const count of [2, 1, 2]) {
      host.runtimes.set('a', asking(count));
      await pass(INTERVAL);
    }
    expect(host.shown).toHaveLength(3);
  });

  it('is not announced when it was already on screen, and stays marked until it is over', async () => {
    const window = await settledWindow();
    const s3 = createHost();
    const leave = await window.show(CONVERSATION, s3.transport);
    act(() => s3.emit('message.stream', questionFrame('p-1')));
    leave();
    host.runtimes.set(CONVERSATION, childAsking);
    await pass(INTERVAL);
    expect([window.waits(CONVERSATION), host.shown]).toEqual([true, []]);
    host.runtimes.set(CONVERSATION, { ...childAsking, pending_confirmations: 0 });
    await pass(INTERVAL);
    expect(window.waits(CONVERSATION)).toBe(false);
  });

  it('changes nothing where the Host still sends it to every window', async () => {
    const window = await settledWindow();
    starts('a', asking());
    stream('a', { type: 'acp_permission', msg_id: 'p-1', data: { tool_call: { tool_call_id: 'call-1' } } });
    await pass(2 * INTERVAL);
    expect([window.waits('a'), host.shown.length]).toEqual([true, 1]);
    emit('removed', { conversation_id: 'a', id: 'call-1' });
    expect(window.waits('a')).toBe(false);
  });

  it('reaches a hidden browser tab, where a click opens the chat', async () => {
    host.desktop = false;
    const shown: { body: string; onclick: () => void }[] = [];
    const Notification = vi.fn(function (this: { onclick: () => void }, _title: string, { body }: { body: string }) {
      shown.push(Object.assign(this, { body, close: () => {} }));
    });
    vi.stubGlobal('Notification', Object.assign(Notification, { permission: 'granted' }));
    vi.stubGlobal('isSecureContext', true);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    vi.spyOn(window, 'focus').mockImplementation(() => {});
    await settledWindow();
    starts('a', asking());
    await pass(INTERVAL);
    expect(shown.map(({ body }) => body)).toEqual([NAMED + 'a']);
    shown[0].onclick();
    expect(host.navigate).toHaveBeenCalledWith('/conversation/a');
  });
});

describe('the reads for chats that are not open', () => {
  it('end once no agent is left, and start again with the next turn', async () => {
    await settledWindow();
    starts('a');
    await pass(2 * INTERVAL);
    host.runtimes.delete('a');
    await pass(3 * INTERVAL);
    expect(host.reads).toEqual(['a', 'a', 'a']);
    starts('a');
    await pass(INTERVAL);
    expect(host.reads).toHaveLength(4);
  });

  it('leave an open chat to its own subscription', async () => {
    const window = await settledWindow();
    starts(CONVERSATION);
    await window.show(CONVERSATION);
    stream(CONVERSATION, { type: 'content' });
    await pass(3 * INTERVAL);
    expect(host.reads).toEqual([]);
  });

  it('end for a deleted chat', async () => {
    const window = await settledWindow();
    starts('a', asking());
    await pass(INTERVAL);
    emit('listChanged', { action: 'deleted', conversation_id: 'a' });
    await pass(3 * INTERVAL);
    expect([window.waits('a'), host.reads]).toEqual([false, ['a']]);
  });

  it('end at the sign-out, also for the chat that closes with it', async () => {
    const window = await settledWindow();
    const leave = await window.show(CONVERSATION);
    starts('a');
    window.signOut();
    leave();
    stream('b', { type: 'content' });
    await pass(3 * INTERVAL);
    expect(host.reads).toEqual([]);
  });

  it('end when the session has expired', async () => {
    await settledWindow();
    starts('a', 401);
    starts('b');
    await pass(5 * INTERVAL);
    expect(host.reads).toEqual(['a']);
  });

  it('leave out team chats and other agents, which ask every window themselves', async () => {
    host.chats = [aelix('team', { team_id: 't-1' }), { ...aelix('other'), extra: { backend: 'claude' } }];
    await openWindow();
    starts('team', asking());
    starts('other', asking());
    await pass(3 * INTERVAL);
    expect([host.reads, host.shown]).toEqual([[], []]);
  });

  it('say nothing about a chat that was opened before the answer came', async () => {
    const window = await settledWindow();
    let answer: () => void = () => {};
    host.hold = new Promise((resolve) => (answer = resolve));
    starts(CONVERSATION, asking());
    await pass(INTERVAL);
    await window.show(CONVERSATION);
    answer();
    await pass(3 * INTERVAL);
    expect([window.waits(CONVERSATION), host.shown, host.reads]).toEqual([false, [], [CONVERSATION]]);
  });

  it('cover at most 20 chats, and none is lost to a chat that needs no read', async () => {
    const running = Array.from({ length: 25 }, (_, index) => aelix('r' + index));
    const others = Array.from({ length: 40 }, (_, index) =>
      index % 2 ? aelix('t' + index, { team_id: 't-1' }) : { ...aelix('o' + index), extra: { backend: 'claude' } }
    );
    host.chats = [...running, ...others];
    await settledWindow();
    running.forEach(({ id }) => starts(id));
    others.forEach(({ id }) => starts(id));
    await pass(INTERVAL);
    expect(host.reads).toEqual(running.slice(5).map(({ id }) => id));
  });

  it('go out one at a time', async () => {
    await settledWindow();
    let answer: () => void = () => {};
    host.hold = new Promise((resolve) => (answer = resolve));
    starts('a');
    starts('b');
    await pass(3 * INTERVAL);
    expect(host.reads).toEqual(['a']);
    answer();
    await pass();
    expect(host.reads).toEqual(['a', 'b']);
  });

  it('slow down while the Host refuses them, and recover', async () => {
    const window = await settledWindow();
    starts('a', 429);
    // After 10, 30, 70 and 150 s, then every 120 s.
    await pass(400_000);
    expect(host.reads).toHaveLength(6);
    host.runtimes.set('a', asking());
    await pass(120_000);
    expect(window.waits('a')).toBe(true);
    host.reads.length = 0;
    await pass(3 * INTERVAL);
    expect(host.reads).toHaveLength(3);
  });

  it('go back to their pace as soon as the connection is back', async () => {
    const window = await settledWindow();
    starts('a', 503);
    // The next read would be 80 s away.
    await pass(75_000);
    host.runtimes.set('a', asking());
    emit('reconnected');
    await pass(INTERVAL);
    expect(window.waits('a')).toBe(true);
  });

  it('are not held up by one chat that always fails', async () => {
    const window = await settledWindow();
    starts('a', 500);
    starts('b', asking());
    await pass(3 * INTERVAL);
    expect(window.waits('b')).toBe(true);
    host.reads.length = 0;
    await pass(3 * INTERVAL);
    expect(host.reads.filter((id) => id === 'b')).toHaveLength(3);
  });

  it('look at the latest chats once in a new window, and again after a reconnect', async () => {
    host.chats = Array.from({ length: 12 }, (_, index) => aelix('c' + index));
    host.runtimes.set('c3', asking());
    const window = await openWindow();
    await pass(INTERVAL);
    expect(host.reads).toEqual(host.chats.slice(0, 10).map(({ id }) => id));
    expect(window.waits('c3')).toBe(true);
    host.reads.length = 0;
    await pass(INTERVAL);
    expect(host.reads).toEqual(['c3']);
    emit('reconnected');
    await pass(INTERVAL);
    expect(host.reads).toHaveLength(11);
  });
});
