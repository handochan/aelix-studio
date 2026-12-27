import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createNativeResources,
  type ExtensionOverride,
  type ResourceResult,
} from '@/renderer/services/runtime/NativeResources';
import { postOf, vector, VECTOR_FILE, type Json } from './vectors';

vi.mock('@/common/adapter/httpBridge', () => ({ getBaseUrl: () => '', resolveCoreCsrfToken: () => 'fixture-csrf' }));

const fetcher = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
let owner: ReturnType<typeof createNativeResources>;
const session = () => owner.session('c-17');
const reply = (result: unknown) => Response.json({ success: true, data: { result } });
const http = (value: unknown) => {
  const { status, body } = value as { status: number; body: unknown };
  return Response.json(body, { status });
};
const lost = () => Response.json({ success: false, code: 'EXT_OUTCOME_UNKNOWN', error: 'x' }, { status: 504 });
const discovery = (requests = vector('discovery').withSnapshot, bindingId = 'b-21') =>
  Response.json({ success: true, data: { version: 1, bindingId, requests, notifications: [] } });
const enqueue = (...replies: Response[]) => replies.forEach((entry) => fetcher.mockResolvedValueOnce(entry));
const sent = () =>
  fetcher.mock.calls
    .filter(([, init]) => init.method === 'POST')
    .map(([, init]) => JSON.parse(String(init.body)) as { bindingId: string; method: string; payload: Json });
const dataOf = <T>(result: ResourceResult<T> | undefined): T => {
  if (result?.status !== 'success') throw new Error(JSON.stringify(result));
  return result.data;
};

async function attach() {
  enqueue(discovery());
  return dataOf(await session().discover());
}

/** Send the change a vector describes and answer it with that vector, then with a readable list. */
async function change(id: string, ...replies: Response[]) {
  const { payload } = postOf(id);
  enqueue(...replies, reply(vector('list').result));
  return session().setExtension('b-21', String(payload.extensionId), payload.value as ExtensionOverride);
}

beforeEach(() => {
  fetcher.mockReset();
  fetcher.mockRejectedValue(new Error('Unexpected fetch'));
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal('window', {});
  owner = createNativeResources();
});

afterEach(() => {
  owner.dispose();
  vi.unstubAllGlobals();
});

describe('extension overrides over the session relay', () => {
  it('uses the same vectors as ACP, byte for byte', () => {
    expect(createHash('sha256').update(readFileSync(VECTOR_FILE)).digest('hex')).toBe(
      '4fd562c7ac9828cb0c03f26a635ebced500df6242ed751926cd5698c520bd637'
    );
  });

  it('offers the control only when the agent was started with an installed set', async () => {
    expect(await attach()).toMatchObject({ extensionsList: true, extensionsSet: true });
    enqueue(discovery(vector('discovery').withoutSnapshot));
    expect(dataOf(await session().discover())).toMatchObject({ extensionsList: false, extensionsSet: false });
    expect(await session().listExtensions()).toMatchObject({ status: 'unsupported' });
    expect((await session().setExtension('b-21', 'aelix-notes:notes', 'off')).outcome.status).toBe('unsupported');
    expect(sent()).toEqual([]);
  });

  it('reads every page into one list', async () => {
    await attach();
    enqueue(reply(vector('list-first').result), reply(vector('list-next').result));
    expect(dataOf(await session().listExtensions())).toEqual({
      source: 'session',
      conversationId: 'c-17',
      bindingId: 'b-21',
      generation: 'g00000012-feed',
      extensions: (vector('list').result as Json).extensions,
    });
    expect(sent().map(({ payload }) => payload)).toEqual([{ limit: 100 }, postOf('list-next').payload]);
  });

  it.each([
    ['a row whose fields disagree', (row: Json) => ({ ...row, desiredEnabled: !row.desiredEnabled })],
    ['a missing default on an installed row', (row: Json) => ({ ...row, defaultEnabled: null })],
    [
      'an installed state without a default',
      (row: Json) => ({ ...row, defaultEnabled: null, desiredEnabled: false, state: 'disabled' }),
    ],
    ['an unknown choice', (row: Json) => ({ ...row, override: 'default' })],
    ['an ID that is not one', (row: Json) => ({ ...row, extensionId: '../notes' })],
  ])('refuses a list with %s', async (_case, broken) => {
    await attach();
    const result = structuredClone(vector('list').result) as { extensions: Json[] };
    result.extensions[1] = broken(result.extensions[1]);
    enqueue(reply(result));
    expect(await session().listExtensions()).toMatchObject({ status: 'invalid-response' });
  });

  it('refuses pages that repeat a row or come from another installed set', async () => {
    await attach();
    enqueue(reply(vector('list-first').result), reply({ ...(vector('list-first').result as Json), nextCursor: null }));
    expect(await session().listExtensions()).toMatchObject({ status: 'invalid-response' });
    const other = { ...(vector('list-next').result as Json), generation: 'g00000013-beef' };
    enqueue(reply(vector('list-first').result), reply(other));
    expect(await session().listExtensions()).toMatchObject({ status: 'invalid-response' });
  });

  it.each(['set-off', 'set-on', 'set-inherit', 'set-unchanged', 'clear-not-installed'])(
    'sends one request for %s and reads the list again',
    async (id) => {
      await attach();
      const report = await change(id, reply(vector(id).result));
      expect(dataOf(report.outcome)).toEqual(vector(id).result);
      expect(dataOf(report.refresh).extensions).toHaveLength(3);
      const [write, read] = sent();
      const expected = postOf(id);
      expect(write).toEqual({
        ...expected,
        payload: { ...expected.payload, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) },
      });
      expect(read.method).toBe('_aelix/session/extensions/overrides/list');
    }
  );

  it.each([
    ['declined', { status: 'refused', reason: 'consent-required', cause: 'declined' }],
    ['cancelled', { status: 'refused', reason: 'consent-required', cause: 'cancelled' }],
    ['unanswered', { status: 'refused', reason: 'consent-required', cause: 'unanswered' }],
    ['busy', { status: 'refused', reason: 'busy', action: 'wait-idle' }],
    ['children-running', { status: 'refused', reason: 'busy', cause: 'children-running' }],
    ['profile-changed', { status: 'refused', reason: 'profile-changed' }],
    ['extension-unavailable', { status: 'refused', reason: 'extension-unavailable' }],
    ['dedup-capacity', { status: 'refused', reason: 'dedup-capacity' }],
    ['apply-failed', { reason: 'apply-failed', extension: { code: 'load_failed', recovered: true } }],
    ['retry-failed', { reason: 'apply-failed', extension: { code: 'load_failed', recovered: true } }],
    ['apply-stopped', { reason: 'apply-failed', extension: { code: 'cancelled', recovered: true } }],
    ['apply-closed', { reason: 'apply-failed', extension: { override: 'inherit', recovered: false } }],
  ])('reports %s as a definite outcome without sending again', async (id, expected) => {
    await attach();
    const { outcome } = await change(id, reply(vector(id).result));
    expect(outcome).toMatchObject({ ...expected, retryWrite: false });
    expect(sent().filter(({ method }) => method.endsWith('/set'))).toHaveLength(1);
  });

  it('treats a reply about another extension or choice as unknown', async () => {
    await attach();
    const { outcome } = await change('set-off', reply(vector('set-on').result), reply({ status: 'unavailable' }));
    expect(outcome).toMatchObject({ status: 'unknown', reason: 'invalid-response' });
  });

  it('settles a lost reply from its receipt', async () => {
    await attach();
    const report = await change('set-off', lost(), reply(vector('lookup-done').result));
    expect(report.receipt).toBe('completed');
    expect(dataOf(report.outcome)).toEqual(vector('set-off').result);
    const [write, lookup] = sent();
    expect(lookup.payload).toEqual({ requestId: write.payload.requestId });
  });

  describe('when the change outlasts its request', () => {
    const methods = () => sent().map(({ method }) => method.slice(method.lastIndexOf('/') + 1));
    const pending = () => reply({ status: 'pending' });
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('waits for the receipt, then reads the list, and sends the change only once', async () => {
      await attach();
      const report = change('set-off', lost(), pending(), pending(), reply(vector('lookup-done').result));
      await vi.advanceTimersByTimeAsync(3_999);
      expect(methods()).toEqual(['set', 'lookup', 'lookup']);
      await vi.advanceTimersByTimeAsync(1);
      expect(dataOf((await report).outcome)).toEqual(vector('set-off').result);
      expect(methods()).toEqual(['set', 'lookup', 'lookup', 'lookup', 'list']);
      const [write, ...lookups] = sent();
      expect(lookups[2].payload).toEqual({ requestId: write.payload.requestId });
    });

    it('says that it still runs after two minutes', async () => {
      await attach();
      fetcher.mockImplementation(async (_path, init) => {
        const { method } = JSON.parse(String(init.body)) as { method: string };
        if (method.endsWith('/set')) return lost();
        return method.endsWith('/lookup') ? pending() : reply(vector('list').result);
      });
      const report = session().setExtension('b-21', 'aelix-notes:notes', 'off');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await report).toMatchObject({ outcome: { status: 'unknown' }, receipt: 'pending' });
      expect(methods().filter((method) => method === 'lookup')).toHaveLength(60);
      expect(methods().filter((method) => method === 'set')).toHaveLength(1);
    });

    it('stops asking when the conversation is left', async () => {
      await attach();
      const report = change('set-off', lost(), pending(), pending());
      await vi.advanceTimersByTimeAsync(1_000);
      owner.dispose();
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await report).outcome.status).toBe('stale');
      expect(methods()).toEqual(['set', 'lookup']);
    });
  });

  it('stops reading a list whose pages never end', async () => {
    await attach();
    const [first] = (vector('list').result as { extensions: Json[] }).extensions;
    let page = 0;
    fetcher.mockImplementation(async () => {
      page += 1;
      const extensionId = `aelix-notes:n${String(page).padStart(3, '0')}`;
      return reply({ generation: 'g00000012-feed', extensions: [{ ...first, extensionId }], nextCursor: `o-${page}` });
    });
    expect((await session().listExtensions()).status).toBe('invalid-response');
    expect(page).toBe(25);
  });

  it.each([
    ['unreadable', { status: 'refused', reason: 'unreadable' }],
    ['cursor-stale', { status: 'stale', reason: 'cursor-stale' }],
  ])('reports a list refused as %s', async (id, expected) => {
    await attach();
    enqueue(reply(vector(id).result));
    expect(await session().listExtensions()).toMatchObject(expected);
  });

  it.each([
    ['rpc-binding', { status: 'refused', reason: 'rpc/-33102' }],
    ['rpc-params', { status: 'refused', reason: 'rpc/-32602' }],
    ['rpc-no-snapshot', { status: 'unsupported', reason: 'rpc/-32601' }],
  ])('maps the agent error of %s', async (id, expected) => {
    await attach();
    expect((await change('set-off', http(vector(id).http))).outcome).toMatchObject(expected);
  });

  it('never sends a change for a binding that was replaced, or an invalid choice', async () => {
    await attach();
    expect((await session().setExtension('b-retired', 'aelix-notes:notes', 'off')).outcome.status).toBe('stale');
    expect((await session().setExtension('b-21', '../notes', 'off')).outcome.status).toBe('invalid-input');
    expect(
      (await session().setExtension('b-21', 'aelix-notes:notes', 'default' as ExtensionOverride)).outcome.status
    ).toBe('invalid-input');
    expect(sent()).toEqual([]);
  });
});
