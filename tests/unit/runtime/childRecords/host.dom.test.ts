import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as httpBridge from '@/common/adapter/httpBridge';
import * as sessionRefresh from '@/common/adapter/sessionRefresh';
import { S3_EVENTS, S3_METHODS, createHostChildRecordsTransport } from '@/renderer/services/runtime/ChildRecords';

const body = { bindingId: 'b-21', method: S3_METHODS.events, payload: { epoch: 'e', childId: 'sub-a' } };
const refusal = (status: number, code: string, headers: Record<string, string> = {}) =>
  Response.json({ success: false, code, error: 'refused' }, { status, headers });

describe('S3 host transport', () => {
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ['delta seconds', '2', 2000],
    ['a value above the 30 s ceiling', '120', 30_000],
  ])('reports the Retry-After of a rate-limited call given in %s', async (_name, value, retryAfterMs) => {
    fetchMock.mockResolvedValueOnce(refusal(429, 'EXT_RATE_LIMITED', { 'Retry-After': value }));
    const reply = await createHostChildRecordsTransport().call('c-17', body, new AbortController().signal);
    expect(reply).toEqual({ kind: 'failure', status: 429, code: 'EXT_RATE_LIMITED', retryAfterMs });
  });

  it('reports no delay when the Host gives none or the failure is not a rate limit', async () => {
    fetchMock
      .mockResolvedValueOnce(refusal(429, 'EXT_RATE_LIMITED'))
      .mockResolvedValueOnce(refusal(500, 'INTERNAL_ERROR', { 'Retry-After': '5' }));
    const transport = createHostChildRecordsTransport();
    const signal = new AbortController().signal;
    expect(await transport.call('c-17', body, signal)).toEqual({
      kind: 'failure',
      status: 429,
      code: 'EXT_RATE_LIMITED',
    });
    expect(await transport.call('c-17', body, signal)).toEqual({
      kind: 'failure',
      status: 500,
      code: 'INTERNAL_ERROR',
    });
  });

  it('answers one pending instance on the ordinary confirm route', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ success: true }));
    const answer = { msg_id: 'p-1', data: 'allow-once' };
    const reply = await createHostChildRecordsTransport().confirm('c-17', 'sub-b:t9', answer);
    expect(reply).toEqual({ kind: 'success', data: undefined });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toMatch(/\/api\/conversations\/c-17\/confirmations\/sub-b%3At9\/confirm$/);
    expect(init).toMatchObject({ method: 'POST', body: JSON.stringify(answer) });
  });

  it('sends the double-submit token with an answer and a relay write', async () => {
    vi.spyOn(httpBridge, 'resolveCoreCsrfToken').mockReturnValue('csrf-1');
    fetchMock.mockImplementation(async () => Response.json({ success: true, data: {} }));
    const transport = createHostChildRecordsTransport();
    await transport.confirm('c-17', 'sub-b:t9', { msg_id: 'p-1', data: 'allow-once' });
    await transport.call('c-17', { ...body, method: S3_METHODS.stop });
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.headers).toMatchObject({ 'x-csrf-token': 'csrf-1', 'content-type': 'application/json' });
    }
  });

  it('reads the pending confirmations as they are', async () => {
    const rows = [{ id: 'p-1', call_id: 'sub-b:t9' }];
    fetchMock.mockResolvedValueOnce(Response.json({ success: true, data: rows }));
    const reply = await createHostChildRecordsTransport().confirmations('c-17', new AbortController().signal);
    expect(reply).toEqual({ kind: 'success', data: rows });
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/api\/conversations\/c-17\/confirmations$/);
  });

  it('repeats a request the expired session kept from any handler, once', async () => {
    const refresh = vi.spyOn(sessionRefresh, 'refreshSession').mockResolvedValue(true);
    fetchMock.mockImplementation(async () => refusal(401, 'AUTH_REQUIRED'));
    const answer = { msg_id: 'p-1', data: 'allow-once' };
    const reply = await createHostChildRecordsTransport().confirm('c-17', 'sub-b:t9', answer);
    expect(reply).toEqual({ kind: 'failure', status: 401, code: 'AUTH_REQUIRED' });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['lost', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['uncertain', async () => refusal(502, 'EXT_OUTCOME_UNKNOWN')],
  ])('does not repeat a write whose reply is %s', async (_name, answer) => {
    fetchMock.mockImplementation(answer);
    await createHostChildRecordsTransport().call('c-17', { ...body, method: S3_METHODS.steer });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('logs no part of a private line, answer or refusal', async () => {
    const logs = (['debug', 'log', 'info', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {})
    );
    fetchMock.mockImplementation(async () =>
      Response.json({ success: false, code: 'BAD_REQUEST', error: 'S3_SYNTHETIC_SECRET' }, { status: 400 })
    );
    const transport = createHostChildRecordsTransport();
    const payload = { epoch: 'e', childId: 'sub-a', text: 'S3_SYNTHETIC_SECRET', requestId: 'r' };
    await transport.call('c-17', { bindingId: 'b-21', method: S3_METHODS.steer, payload });
    await transport.confirm('c-17', 'sub-b:t9', { msg_id: 'p-1', data: 'S3_SYNTHETIC_SECRET' });
    await transport.confirmations('c-17', new AbortController().signal);
    expect(JSON.stringify(logs.flatMap((log) => log.mock.calls))).not.toContain('S3_SYNTHETIC_SECRET');
  });

  it('sizes each relay frame by the UTF-8 bytes of the text that arrived', () => {
    let deliver: ((data: unknown, frame: string | undefined) => void) | undefined;
    vi.spyOn(httpBridge, 'wsFrameEmitter').mockImplementation(() => ({
      on: (callback) => {
        deliver = callback;
        return () => {};
      },
    }));
    const listener = vi.fn();
    createHostChildRecordsTransport().listen(S3_EVENTS.frame, listener);
    const data = { conversationId: 'c-17', bindingId: 'b-21', relaySeq: 1, payload: { text: '별' } };
    const text = JSON.stringify({ name: S3_EVENTS.frame, data }, null, 2);
    deliver?.(data, text);
    deliver?.(data, undefined);
    expect(listener.mock.calls).toEqual([
      [data, new TextEncoder().encode(text).length],
      [data, undefined],
    ]);
  });
});
