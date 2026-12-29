/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

// The page may be unable to read the cookie at an IPv6 address: here it never is in `document.cookie`.
// @vitest-environment-options { "url": "http://[::1]:25982/" }

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STUDIO_CSRF_COOKIE_NAME, STUDIO_CSRF_ROUTE } from '@aionui/web-host/webui-cookies';
import { httpRequest, resolveCoreCsrfToken } from '@/common/adapter/httpBridge';
import { conversation } from '@/common/adapter/ipcBridge';
import { refreshSession } from '@/common/adapter/sessionRefresh';
import { uploadFileViaHttp } from '@/renderer/services/FileService';
import { requestRelay } from '@/renderer/services/runtime/RunningInput/transport';
import { downloadFileFromRef } from '@/renderer/utils/file/download';

/** The value of the cookie that the browser sends, as the server sees it. */
let sent: string;
/** Every other request with the token in its header. */
let received: [string, string | null][];
let answerToken: () => Promise<Response>;
const server = vi.fn(async (url: string, init: RequestInit = {}) => {
  if (url === STUDIO_CSRF_ROUTE) return answerToken();
  received.push([url, new Headers(init.headers).get('x-csrf-token')]);
  if (url === '/api/system/info') {
    const data = { platform: 'darwin', arch: 'arm64', file_content_binary_post: true };
    return Response.json({ success: true, data });
  }
  if (url === '/api/fs/content') {
    return new Response('file', { headers: { 'Content-Type': 'application/octet-stream' } });
  }
  return Response.json({ success: true, data: null });
});
const asked = () => server.mock.calls.filter(([url]) => url === STUDIO_CSRF_ROUTE).length;

class Upload extends EventTarget {
  upload = new EventTarget();
  status = 200;
  responseText = JSON.stringify({ success: true, data: '/uploads/a.png' });
  private url = '';
  private token: string | null = null;
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    if (name === 'x-csrf-token') this.token = value;
  }
  send() {
    received.push([this.url, this.token]);
    this.dispatchEvent(new Event('load'));
  }
}

beforeEach(() => {
  sent = 'first';
  received = [];
  answerToken = async () => Response.json({ token: sent });
  server.mockClear();
  vi.stubGlobal('fetch', server);
  vi.stubGlobal('XMLHttpRequest', Upload);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.cookie = `${STUDIO_CSRF_COOKIE_NAME}=; path=/; max-age=0`;
  delete window.__backendPort;
});

describe('the token at an IPv6 address', () => {
  it('runs at such an address', () => {
    expect(window.location.origin).toBe('http://[::1]:25982');
  });

  it.each<[string, string, () => Promise<unknown>]>([
    ['the session refresh', '/api/auth/refresh', () => refreshSession()],
    [
      'an approval',
      '/api/conversations/c-1/confirmations/studio-manual-1/confirm',
      () =>
        conversation.confirmation.confirm.invoke({
          conversation_id: 'c-1',
          call_id: 'studio-manual-1',
          msg_id: 'studio-manual-1',
          data: { value: 'allow-once' },
        }),
    ],
    [
      'a call to the agent',
      '/api/conversations/c-1/acp-extensions',
      () => requestRelay('/api/conversations/c-1/acp-extensions', JSON.stringify({ method: 'steer' })),
    ],
    [
      'an upload',
      '/api/fs/upload',
      () => uploadFileViaHttp(new File(['a'], 'a.png'), 'c-1', undefined, undefined, { csrf: true }),
    ],
    [
      'a download',
      '/api/fs/content',
      () => {
        vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:a', revokeObjectURL: () => {} }));
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        return downloadFileFromRef({ kind: 'upload', path: '/uploads/a.png' }, 'a.png');
      },
    ],
  ])('goes with %s', async (_what, url, send) => {
    await send();
    expect(received.at(-1)).toEqual([url, 'first']);
    expect(server).toHaveBeenCalledWith(
      STUDIO_CSRF_ROUTE,
      expect.objectContaining({ method: 'POST', credentials: 'same-origin', cache: 'no-store' })
    );
  });

  it('is asked for again each time, so that no earlier value stays', async () => {
    const send = () => httpRequest('POST', '/api/a', {}, { csrf: true });
    await send();
    sent = 'second';
    await send();
    sent = '';
    await send();
    expect(received.map(([, token]) => token)).toEqual(['first', 'second', null]);
    expect(asked()).toBe(3);
  });

  it('holds up only the call that asked', async () => {
    const answers: ((token: string) => void)[] = [];
    answerToken = () => new Promise((resolve) => answers.push((token) => resolve(Response.json({ token }))));
    const [slow, quick] = ['/api/slow', '/api/quick'].map((path) => httpRequest('POST', path, {}, { csrf: true }));
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]('now');
    await quick;
    expect(received).toEqual([['/api/quick', 'now']]);
    answers[0]('later');
    await slow;
    expect(received.at(-1)).toEqual(['/api/slow', 'later']);
  });

  it('may wait for a free connection as long as the call itself, which then has the rest of its time', async () => {
    vi.useFakeTimers();
    const limits = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('Too late', 'TimeoutError')), ms);
      return controller.signal;
    });
    answerToken = () =>
      new Promise((resolve, reject) => {
        const { signal } = server.mock.calls.at(-1)![1]!;
        signal?.addEventListener('abort', () => reject(signal.reason));
        setTimeout(() => resolve(Response.json({ token: sent })), 100_000);
      });
    try {
      const call = requestRelay('/api/conversations/c-1/acp-extensions', JSON.stringify({ method: 'steer' }));
      await vi.advanceTimersByTimeAsync(99_999);
      expect(received).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(await call).toMatchObject({ kind: 'success' });
      expect(received).toEqual([['/api/conversations/c-1/acp-extensions', 'first']]);
      expect(limits.mock.calls).toEqual([[125_000], [25_000]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, () => Promise<Response>]>([
    ['the server refuses', async () => new Response('', { status: 403 })],
    ['the answer is no token', async () => Response.json({ token: 1 })],
    ['the answer is not readable', async () => new Response('<html>')],
    ['the connection fails', () => Promise.reject(new TypeError('Load failed'))],
  ])('is left out if %s, and the request goes to the check without it', async (_why, answer) => {
    answerToken = answer;
    await httpRequest('POST', '/api/a', {}, { csrf: true });
    expect(received).toEqual([['/api/a', null]]);
  });

  it('is known at once where the page can read the cookie', () => {
    document.cookie = `${STUDIO_CSRF_COOKIE_NAME}=readable; path=/`;
    expect(resolveCoreCsrfToken()).toBe('readable');
    expect(server).not.toHaveBeenCalled();
  });

  it('is not used by the desktop app', () => {
    window.__backendPort = 13400;
    expect(resolveCoreCsrfToken()).toBe('');
    expect(server).not.toHaveBeenCalled();
  });
});
