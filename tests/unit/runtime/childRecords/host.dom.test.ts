import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as httpBridge from '@/common/adapter/httpBridge';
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
