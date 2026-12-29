/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 *
 * A page in a browser that sleeps, for example on a locked phone. Its WebSocket can be dead then and still say OPEN.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (event: unknown) => void;

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static made: FakeWebSocket[] = [];
  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  private readonly listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {
    FakeWebSocket.made.push(this);
  }
  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  send(text: string): void {
    this.sent.push(JSON.parse(text).name);
  }
  /** A dead connection takes long to close, so the event comes by hand. */
  close(): void {
    this.readyState = FakeWebSocket.CLOSING;
  }
  opens(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.tell('open', {});
  }
  closes(code = 1006): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.tell('close', { code });
  }
  hears(name: string, data: unknown = {}): void {
    this.tell('message', { data: JSON.stringify({ name, data }) });
  }
  private tell(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const page = { visibility: 'visible', online: true };
const added: [EventTarget, string, EventListener][] = [];
const made = () => FakeWebSocket.made;
const look = (visibility: 'visible' | 'hidden') => {
  page.visibility = visibility;
  document.dispatchEvent(new Event('visibilitychange'));
};
const network = (online: boolean) => {
  page.online = online;
  window.dispatchEvent(new Event(online ? 'online' : 'offline'));
};
const away = (ms: number) => {
  look('hidden');
  vi.advanceTimersByTime(ms);
  look('visible');
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  FakeWebSocket.made = [];
  Object.assign(page, { visibility: 'visible', online: true });
  window.location.hash = '#/guid';
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('electronAPI', undefined);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => page.visibility as DocumentVisibilityState);
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => page.online);
  for (const method of ['debug', 'error', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  for (const target of [document, window]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((type: string, listener: unknown) => {
      added.push([target, type, listener as EventListener]);
      add(type, listener as EventListener);
    });
  }
});

afterEach(() => {
  // Each test loads the modules anew, and the page would still tell the ones of the last test.
  for (const [target, type, listener] of added.splice(0)) target.removeEventListener(type, listener);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the connection for the events of the app', () => {
  const connect = async () => {
    const { wsEmitter } = await import('@/common/adapter/httpBridge');
    const heard: string[] = [];
    wsEmitter('realtime.reconnected').on(() => heard.push('reconnected'));
    wsEmitter<string>('message.stream').on((word) => heard.push(word));
    made()[0].opens();
    return heard;
  };

  it('is made anew once when the page returns after 10 s, and everything is read again', async () => {
    const heard = await connect();
    look('hidden');
    vi.advanceTimersByTime(10_000);
    expect(made()).toHaveLength(1);
    look('visible');
    expect(made()).toHaveLength(2);

    // The old one may be alive. Until the new one is open, its words count.
    made()[0].hears('message.stream', 'one');
    made()[1].opens();
    expect(made()[0].readyState).toBe(FakeWebSocket.CLOSING);
    made()[0].hears('message.stream', 'twice');
    made()[1].hears('message.stream', 'two');
    expect(heard).toEqual(['one', 'reconnected', 'two']);

    // The end of the old one starts nothing.
    made()[0].closes();
    vi.advanceTimersByTime(120_000);
    expect(made()).toHaveLength(2);
  });

  it('stays when it answers before the new one is open, and then nothing is read again', async () => {
    const heard = await connect();
    const { wsSend } = await import('@/common/adapter/httpBridge');
    away(15_000);
    expect(made()).toHaveLength(2);
    expect(made()[0].sent).toEqual(['studio.still-there']);
    // A word that arrives proves nothing: it can have waited in the browser since before the page slept.
    made()[0].hears('message.stream', 'one');
    // What the page sends meanwhile goes to the only open connection.
    expect(wsSend('fs', {})).toBe(true);
    expect(made()[0].sent).toEqual(['studio.still-there', 'fs']);

    made()[0].hears('realtime.error', { code: 'REALTIME_UNSUPPORTED_MESSAGE', recoverable: true });
    expect(made()[1].readyState).toBe(FakeWebSocket.CLOSING);
    made()[1].opens();
    made()[1].hears('message.stream', 'twice');
    made()[1].closes();
    made()[0].hears('message.stream', 'two');
    vi.advanceTimersByTime(120_000);
    expect(heard).toEqual(['one', 'two']);
    expect(made()).toHaveLength(2);

    // It is still watched: its end leads to a new connection, and so does the next return.
    away(15_000);
    expect(made()).toHaveLength(3);
    made()[2].opens();
    expect(heard).toEqual(['one', 'two', 'reconnected']);
  });

  it('stays after a short absence, and after ten of them', async () => {
    const heard = await connect();
    away(3_000);
    for (let turn = 0; turn < 10; turn += 1) away(500);
    vi.advanceTimersByTime(60_000);
    expect(made()).toHaveLength(1);
    expect(heard).toEqual([]);
  });

  it('is made anew when the network returns, but only once for a return of both', async () => {
    await connect();
    network(false);
    network(true);
    expect(made()).toHaveLength(2);
    made()[1].opens();

    away(20_000);
    network(true);
    expect(made()).toHaveLength(3);
    // The page slept while these two were on their way.
    const heardLate = () => {
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
    };
    heardLate();
    expect(made()).toHaveLength(3);
    // Later they tell of another break, which a busy page has heard of too late.
    made()[2].opens();
    vi.advanceTimersByTime(10_000);
    heardLate();
    expect(made()).toHaveLength(4);
  });

  it('waits until the page is looked at and the network is there', async () => {
    await connect();
    look('hidden');
    network(false);
    network(true);
    expect(made()).toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    look('visible');
    expect(made()).toHaveLength(2);
    made()[1].opens();

    look('hidden');
    page.online = false;
    vi.advanceTimersByTime(60_000);
    look('visible');
    expect(made()).toHaveLength(2);
    network(true);
    expect(made()).toHaveLength(3);
  });

  it('does not wait for a late retry, and begins again with short waits while the server is away', async () => {
    await connect();
    for (const wait of [1, 2, 4, 8]) {
      made().at(-1)!.closes();
      vi.advanceTimersByTime(wait * 1_000);
    }
    made().at(-1)!.closes();
    look('hidden');
    vi.advanceTimersByTime(12_000);
    const before = made().length;
    look('visible');
    expect(made()).toHaveLength(before + 1);
    made().at(-1)!.closes();
    vi.advanceTimersByTime(999);
    expect(made()).toHaveLength(before + 1);
    vi.advanceTimersByTime(1);
    expect(made()).toHaveLength(before + 2);
    // The retry that waited before the return is gone.
    made().at(-1)!.opens();
    vi.advanceTimersByTime(120_000);
    expect(made()).toHaveLength(before + 2);
  });

  it('is left alone on the sign-in page', async () => {
    await connect();
    window.location.hash = '#/login';
    away(60_000);
    network(true);
    expect(made()).toHaveLength(1);
  });

  it('is left alone in the desktop app', async () => {
    vi.stubGlobal('__backendPort', 13400);
    await connect();
    away(60_000);
    network(true);
    expect(made()).toHaveLength(1);
  });
});

describe('the connection that tells the end of the session', () => {
  it('is made anew as well, and its old one starts nothing', async () => {
    await import('@/common/adapter/browser');
    made()[0].opens();
    away(3_000);
    expect(made()).toHaveLength(1);
    away(15_000);
    expect(made()).toHaveLength(2);
    expect(made()[0].readyState).toBe(FakeWebSocket.CLOSING);
    made()[1].opens();
    made()[0].closes();
    vi.advanceTimersByTime(120_000);
    expect(made()).toHaveLength(2);
  });

  it('is left alone once the session has ended', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 401 })));
    const { bridge } = await import('@/common/platform/bridge');
    await import('@/common/adapter/browser');
    bridge.buildEmitter('any').on(() => {});
    made()[0].opens();
    made()[0].hears('realtime.error', { code: 'REALTIME_AUTH_EXPIRED', recoverable: false });
    made()[0].closes(1008);
    away(60_000);
    expect(made()).toHaveLength(1);
  });
});
