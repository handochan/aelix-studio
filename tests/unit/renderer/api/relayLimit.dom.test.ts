/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNativeResources } from '@/renderer/services/runtime/NativeResources';
import { createRunningInputClient } from '@/renderer/services/runtime/RunningInput';
import { requestRelay } from '@/renderer/services/runtime/RunningInput/transport';

const METHODS = [
  'profiles/list',
  'selections/list',
  'tools/set-active',
  'input/state',
  'input/steer',
  'requests/lookup',
].map((method) => '_aelix/session/' + method);
const pathOf = (conversationId: string) => `/api/conversations/${conversationId}/acp-extensions`;
const bodyOf = (method: string) =>
  JSON.stringify({ bindingId: 'binding', method: '_aelix/session/' + method, payload: {} });
const success = (data: unknown) => Response.json({ success: true, data });
const refusal = () =>
  Response.json(
    { success: false, code: 'EXT_RATE_LIMITED', error: 'limit reached' },
    { status: 429, headers: { 'Retry-After': '1' } }
  );
const discovery = () => success({ version: 1, bindingId: 'binding', notifications: [], requests: METHODS });
const toolList = { kind: 'tool', items: [], total: 0, nextCursor: null };

describe("the Host's limit for calls to one session", () => {
  type Held = { name: string; answer: (reply?: Response) => void };
  /** Calls that the fake Host has not answered yet, in the order they came. */
  let held: Held[];
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  const names = () => held.map(({ name }) => name);
  const answer = async (name: string) => {
    const [call] = held.splice(
      held.findIndex((entry) => entry.name === name),
      1
    );
    call.answer();
    await vi.waitFor(() => expect(held).not.toContain(call));
    await new Promise((resolve) => setTimeout(resolve));
  };
  const call = (method: string, conversationId = 'one', lifetime?: AbortSignal) =>
    requestRelay(pathOf(conversationId), bodyOf(method), lifetime);

  beforeEach(() => {
    held = [];
    fetchMock.mockReset().mockImplementation(
      (_url, { body }) =>
        new Promise((resolve) => {
          const name = body ? (JSON.parse(String(body)).method as string).replace('_aelix/session/', '') : 'discover';
          held.push({ name, answer: (reply = success({ result: {} })) => resolve(reply) });
        })
    );
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(async () => {
    while (held.length > 0) {
      held.pop()?.answer();
      // oxlint-disable-next-line no-await-in-loop -- an answer lets the next call start
      await new Promise((resolve) => setTimeout(resolve));
    }
    vi.unstubAllGlobals();
  });

  it('never has more than four calls open, and leaves one place to writes', async () => {
    for (const method of ['profiles/list', 'selections/list', 'extensions/overrides/list', 'children/list'])
      void call(method);
    expect(names()).toEqual(['profiles/list', 'selections/list', 'extensions/overrides/list']);
    void call('input/steer');
    void call('children/stop');
    expect(names()).toEqual(['profiles/list', 'selections/list', 'extensions/overrides/list', 'input/steer']);

    // The stop came last, but goes before the list that waits.
    await answer('profiles/list');
    expect(names()).toEqual(['selections/list', 'extensions/overrides/list', 'input/steer', 'children/stop']);
    await answer('selections/list');
    expect(names()).toEqual(['extensions/overrides/list', 'input/steer', 'children/stop', 'children/list']);
  });

  it('holds back neither another chat nor a discovery', () => {
    for (let index = 0; index < 5; index += 1) void call('children/notices');
    void call('input/state', 'two');
    void requestRelay(pathOf('one'));
    expect(names()).toEqual([...Array(4).fill('children/notices'), 'input/state', 'discover']);
  });

  it('gives the places of a closed chat to the next one', async () => {
    const closed = new AbortController();
    for (const method of ['profiles/list', 'selections/list', 'children/list']) void call(method, 'one', closed.signal);
    void call('input/state');
    expect(names()).not.toContain('input/state');
    closed.abort();
    await vi.waitFor(() => expect(names()).toContain('input/state'));
  });
});

describe('a call that the Host refused for its limit', () => {
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  const sent = () => fetchMock.mock.calls.map(([, { body }]) => (body ? JSON.parse(String(body)).method : 'discover'));

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('is sent again when it only reads, after the time that the Host names', async () => {
    fetchMock
      .mockResolvedValueOnce(refusal())
      .mockResolvedValueOnce(discovery())
      .mockResolvedValueOnce(refusal())
      .mockResolvedValueOnce(success({ result: toolList }));
    const resources = createNativeResources();
    const session = resources.session('one');
    const found = session.discover();
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await found).toMatchObject({ status: 'success' });

    void session.listSelections('tool');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent().slice(2)).toEqual(['_aelix/session/selections/list', '_aelix/session/selections/list']);
    resources.dispose();
  });

  it('is not sent again when it changes something, and says that it was not sent', async () => {
    fetchMock.mockResolvedValueOnce(discovery()).mockImplementation(async () => refusal());
    const resources = createNativeResources();
    const session = resources.session('one');
    await session.discover();
    const saving = session.setActiveTools('binding', ['read']);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await saving).toMatchObject({ outcome: { status: 'refused', reason: 'EXT_RATE_LIMITED' } });
    expect(sent().filter((method) => method === '_aelix/session/tools/set-active')).toHaveLength(1);
    resources.dispose();
  });

  it('is given up when nobody waits for it, or when the Host refuses it for too long', async () => {
    fetchMock.mockImplementation(async () => refusal());
    let isWanted = true;
    const read = () => requestRelay(pathOf('one'), bodyOf('input/state'), undefined, undefined, () => isWanted);
    const closed = read();
    await vi.advanceTimersByTimeAsync(500);
    isWanted = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(await closed).toMatchObject({ kind: 'failure', failure: { status: 429 } });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    isWanted = true;
    const refused = read();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await refused).toMatchObject({ kind: 'failure', failure: { status: 429 } });
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it('does not take running input away from a turn', async () => {
    fetchMock
      .mockResolvedValueOnce(refusal())
      .mockResolvedValueOnce(discovery())
      .mockResolvedValueOnce(refusal())
      .mockResolvedValueOnce(success({ result: { active: true, turnId: 'turn-1' } }));
    const client = createRunningInputClient('one');
    void client.refresh();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(client.getSnapshot().channel).toMatchObject({ status: 'ready', turn: { active: true } });
    client.dispose();
  });
});

describe('two windows on one chat', () => {
  it('both get their lists, although the Host counts their calls together', async () => {
    vi.useFakeTimers();
    let active = 0;
    let refused = 0;
    vi.stubGlobal('fetch', async (_url: string, { body }: RequestInit) => {
      if (!body) return discovery();
      if (active >= 4) {
        refused += 1;
        return refusal();
      }
      active += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return success({ result: { mark: JSON.parse(String(body)).method } });
    });
    const openWindow = async () => {
      vi.resetModules();
      const { requestRelay: request } = await import('@/renderer/services/runtime/RunningInput/transport');
      return ['profiles/list', 'selections/list', 'extensions/overrides/list', 'input/state', 'children/list'].map(
        (method) => request(pathOf('one'), bodyOf(method), undefined, undefined, () => true)
      );
    };
    const replies = Promise.all([...(await openWindow()), ...(await openWindow())]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await replies).map(({ kind }) => kind)).toEqual(Array(10).fill('success'));
    expect(refused).toBeGreaterThan(0);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
});
