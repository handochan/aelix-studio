import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as httpBridge from '@/common/adapter/httpBridge';
import { useRunningInput } from '@/renderer/pages/conversation/runtime/RunningInput';
import { notifyConversationRuntimeReady } from '@/renderer/pages/conversation/utils/ensureConversationRuntime';
import { createRunningInputClient } from '@/renderer/services/runtime/RunningInput';
import { createImagePreparation, type PreparedImage } from '@/renderer/services/runtime/RunningInput/Images';
import { historyBindingOf } from '@/renderer/services/runtime/RunningInput/History';
import { startedImages } from '@/renderer/services/runtime/RunningInput/Records';

vi.mock('@/renderer/services/runtime/RunningInput/Images', { spy: true });
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }) }));

const PREFIX = '_aelix/session/';
const METHODS = [
  'input/state',
  'input/steer',
  'input/steer-images',
  'input/image-state',
  'input/image-read',
  'input/image-dismiss',
  'requests/lookup',
].map((method) => PREFIX + method);
const conversationId = 'conversation';
const target = { bindingId: 'binding', turnId: 'turn' };
const id = (number: number) => `019b0000-0000-7000-8000-${String(number).padStart(12, '0')}`;
const size = { width: 1152, height: 864, bytes: 3_309_295 };
const record = (number: number, status: string, more: object = {}) => ({
  requestId: id(number),
  mode: 'steer',
  turnId: target.turnId,
  status,
  ...(status === 'consumed' ? {} : { count: 1, images: [{ mimeType: 'image/png', ...size }] }),
  ...more,
});
const digest = { sha256: 'a'.repeat(64), algorithm: 'js', elapsedMs: 0 } as const;
const prepared: PreparedImage = {
  ref: { kind: 'upload', path: '/private/derived.png' },
  original: { ...size, digest },
  sent: { ...size, digest, mime: 'image/png' },
  preview: { kind: 'icon', dimensions: size },
  changed: false,
  orientationOnly: false,
  secureContext: true,
  codecMs: 1,
  plannedBytes: 1,
};
const ok = (data: unknown) => Response.json({ success: true, data });

/** The Host relay in front of one ACP session that keeps image records. */
class Relay {
  bindingId = target.bindingId;
  turnId: string | null = target.turnId;
  receipts: object[] | undefined = [];
  /** False while the Host has no agent process for the conversation. */
  running = true;
  discoveries = 0;
  calls: { method: string; payload: Record<string, unknown> }[] = [];
  /** Replies for one method instead of the default, first in first out. */
  held = new Map<string, (() => Promise<Response> | Response)[]>();

  fetch = async (url: string, init: RequestInit): Promise<Response> => {
    if (url.endsWith('/byte-grants')) {
      this.calls.push({ method: 'grants', payload: {} });
      return ok({ expiresInMs: 60_000, grants: [{ id: 'grant', byteLength: size.bytes, sha256: digest.sha256 }] });
    }
    if (!init.body) {
      this.discoveries++;
      if (!this.running) return Response.json({ success: false, code: 'EXT_NO_LIVE_TASK' }, { status: 409 });
      return ok({ version: 1, bindingId: this.bindingId, hostBytes: true, requests: METHODS });
    }
    const { method, payload } = JSON.parse(String(init.body)) as { method: string; payload: Record<string, unknown> };
    const name = method.slice(PREFIX.length);
    this.calls.push({ method: name, payload });
    const next = this.held.get(name)?.shift();
    if (next) return next();
    if (name === 'input/state') return ok({ result: { active: this.turnId !== null, turnId: this.turnId } });
    if (name === 'input/image-state') return ok({ result: this.state() });
    if (name === 'input/image-dismiss') return ok({ result: { dismissed: true } });
    if (name === 'requests/lookup') return ok({ result: { status: 'unavailable' } });
    return ok({ result: this.accepted() });
  };

  accepted = () => ({
    accepted: true,
    delivery: 'native-queue',
    turnId: this.turnId,
    inputKind: 'pixels',
    captionAdded: true,
  });

  state = () => ({
    available: true,
    turnId: this.turnId,
    model: 'fixture/vision',
    remaining: { count: 4, rawBytes: 6 << 20, imageBytes: 3_750_000, sidePixels: 8000, nativeLineBytes: 8 << 20 },
    ...(this.receipts ? { receipts: this.receipts } : {}),
  });

  count = (method: string) => this.calls.filter((call) => call.method === method).length;
}

describe('image outcomes kept by ACP', () => {
  let relay: Relay;
  let client: ReturnType<typeof createRunningInputClient>;

  /** A page that has just loaded: a new client with nothing in memory. */
  async function open(): Promise<void> {
    client = createRunningInputClient(conversationId, { enablePixels: true });
    await client.refresh();
    await client.refreshImageState();
  }

  const shown = () =>
    client.getSnapshot().receipts.map(({ requestId, status }) => [Number(requestId.slice(-12)), status]);

  function submit(number: number, signal = new AbortController().signal) {
    return client.submitImages({
      ...target,
      requestId: id(number),
      message: 'private words',
      mode: 'steer',
      sources: [{ ref: { kind: 'local', path: '/private/original.png' } }],
      signal,
      isCurrent: () => true,
    });
  }

  beforeEach(() => {
    sessionStorage.clear();
    relay = new Relay();
    vi.stubGlobal('fetch', relay.fetch);
    vi.spyOn(httpBridge, 'wsEmitter').mockImplementation(() => ({ on: () => () => {}, emit: () => {} }));
    vi.mocked(createImagePreparation)
      .mockReset()
      .mockImplementation(({ requestId }) => ({
        prepare: () => Promise.resolve({ requestId, images: [prepared], estimatedLineBytes: 300 } as never),
        dispose: () => {},
      }));
  });

  afterEach(() => {
    client?.dispose();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('shows after a reload what became of each image, without sending anything again', async () => {
    relay.receipts = [
      record(1, 'consumed'),
      record(2, 'queued', { captionAdded: true }),
      record(3, 'refused', { reason: 'image-dimensions', images: [], count: 2 }),
      record(4, 'unknown'),
      record(5, 'withdrawn'),
      record(6, 'undelivered'),
      record(7, 'a later state'),
    ];
    await open();
    expect(shown()).toEqual([
      [2, 'queued'],
      [3, 'rejected'],
      [4, 'unknown'],
      [5, 'withdrawn'],
      [6, 'undelivered'],
    ]);
    const [queued, refused] = client.getSnapshot().receipts;
    expect(queued).toMatchObject({ ...target, captionAdded: true, restored: { imageCount: 1 } });
    expect(queued.pixels?.images[0].sent).toMatchObject(size);
    expect(refused).toMatchObject({ reason: 'image-dimensions', restored: { imageCount: 2 } });

    // An uncertain image is only looked up. Nothing prepares, grants or writes it.
    expect(await client.lookup(id(4))).toMatchObject({ status: 'binding-changed' });
    expect(relay.count('input/steer-images') + relay.count('input/steer') + relay.count('grants')).toBe(0);
    relay.receipts = [record(4, 'undelivered')];
    expect(await client.lookup(id(4))).toMatchObject({ status: 'completed', receipt: { status: 'undelivered' } });
  });

  it('keeps the receipts of this window with an ACP that has no records', async () => {
    relay.receipts = undefined;
    await open();
    await submit(1);
    await client.refreshImageState();
    expect(shown()).toEqual([[1, 'queued']]);
  });

  it('settles a lost reply and a new binding from the record, and drops the notice of a read image', async () => {
    await open();
    relay.held.set('input/steer-images', [() => Promise.reject(new Error('private detail'))]);
    await submit(1);
    await submit(2);
    expect(shown()).toEqual([
      [1, 'unknown'],
      [2, 'queued'],
    ]);
    relay.bindingId = 'next-binding';
    relay.receipts = [record(1, 'undelivered'), record(2, 'consumed')];
    await client.refresh();
    await client.refreshImageState();
    expect(shown()).toEqual([[1, 'undelivered']]);
    // The window still has the original sizes and does not call the receipt restored.
    expect(client.getSnapshot().receipts[0]).toMatchObject({ pixels: { estimatedLineBytes: 300 } });
    expect(client.getSnapshot().receipts[0].restored).toBeUndefined();
  });

  it('does not let a late reply or an older list undo a newer fact', async () => {
    await open();
    let answer!: (response: Response) => void;
    relay.held.set('input/steer-images', [() => new Promise((resolve) => (answer = resolve))]);
    const sending = submit(1);
    await vi.waitFor(() => expect(answer).toBeDefined());
    relay.receipts = [record(1, 'withdrawn')];
    await client.refreshImageState();
    answer(ok({ result: relay.accepted() }));
    // The draft stays, because Stop took the images back.
    expect(await sending).toMatchObject({ receipt: { status: 'withdrawn' }, preserveDraft: true });

    // A list that left ACP before this write cannot remove its receipt.
    let older!: (response: Response) => void;
    relay.receipts = [];
    relay.held.set('input/image-state', [() => new Promise((resolve) => (older = resolve))]);
    const reading = client.refreshImageState();
    await vi.waitFor(() => expect(older).toBeDefined());
    await submit(2);
    older(ok({ result: relay.state() }));
    await reading;
    expect(shown()).toContainEqual([2, 'queued']);
  });

  it('offers the paths again when a lost reply turns out to be a refusal', async () => {
    await open();
    relay.held.set('input/steer-images', [() => Promise.reject(new Error('lost'))]);
    await submit(1);
    relay.receipts = [record(1, 'refused', { reason: 'native-line-limit' })];
    await client.refreshImageState();
    expect(client.getSnapshot().imageSubmission).toMatchObject({
      requestId: id(1),
      status: 'blocked',
      reason: 'native-line-limit',
      allowPathOnly: true,
    });
  });

  it('keeps a dismissed outcome hidden, repeats a lost dismissal, and shows a worse outcome again', async () => {
    relay.receipts = [record(1, 'unknown'), record(2, 'queued')];
    await open();
    relay.held.set('input/image-dismiss', [() => Promise.reject(new Error('lost'))]);
    client.dismiss();
    expect(shown()).toEqual([]);
    expect(relay.calls.at(-1)).toEqual({ method: 'input/image-dismiss', payload: { requestIds: [id(1), id(2)] } });
    await client.refreshImageState();
    expect(shown()).toEqual([]);
    expect(relay.count('input/image-dismiss')).toBe(2);
    relay.receipts = [record(2, 'withdrawn')];
    await client.refreshImageState();
    expect(shown()).toEqual([[2, 'withdrawn']]);
  });

  it('removes notices that another window dismissed', async () => {
    relay.receipts = [record(1, 'undelivered')];
    await open();
    await submit(2);
    relay.receipts = [record(1, 'undelivered'), record(2, 'withdrawn')];
    await client.refreshImageState();
    expect(shown()).toEqual([
      [1, 'undelivered'],
      [2, 'withdrawn'],
    ]);
    relay.receipts = [];
    await client.refreshImageState();
    expect(shown()).toEqual([]);
  });

  it('reports a write that was lost before ACP received it, also after a reload', async () => {
    await open();
    relay.held.set('input/steer-images', [() => Promise.reject(new Error('lost'))]);
    await submit(1);
    client.dispose();
    await open();
    expect(shown()).toEqual([[1, 'unknown']]);
    expect(client.getSnapshot().receipts[0]).toMatchObject({ mode: 'steer', restored: { imageCount: 1 } });
    // ACP answers for it from now on, so the note is no longer needed.
    relay.receipts = [record(1, 'undelivered')];
    await client.refreshImageState();
    expect(shown()).toEqual([[1, 'undelivered']]);
    expect(startedImages.list(conversationId)).toEqual([]);
    expect(relay.count('input/steer-images')).toBe(1);
  });

  it('reports images that a reload stopped before ACP received them', async () => {
    startedImages.put({ conversationId, requestId: id(1), mode: 'steer', count: 2 });
    startedImages.put({ conversationId, requestId: id(2), mode: 'follow-up', count: 1, dispatchedAt: Date.now() });
    startedImages.put({ conversationId, requestId: id(3), mode: 'steer', count: 1, dispatchedAt: Date.now() });
    startedImages.put({ conversationId: 'another', requestId: id(4), mode: 'steer', count: 1 });
    relay.receipts = [record(3, 'consumed')];
    await open();
    expect(shown()).toEqual([
      [1, 'rejected'],
      [2, 'unknown'],
    ]);
    expect(client.getSnapshot().receipts[0]).toMatchObject({ reason: 'interrupted', restored: { imageCount: 2 } });
    expect(startedImages.list(conversationId).map(({ requestId }) => requestId)).toEqual([id(1), id(2)]);

    // The Host gives up after 120 s. ACP then never received the second submission.
    vi.useFakeTimers({ now: Date.now() + 131_000, toFake: ['Date'] });
    await client.refreshImageState();
    expect(client.getSnapshot().receipts[1]).toMatchObject({ status: 'rejected', reason: 'interrupted' });
    client.dismiss();
    expect(startedImages.list(conversationId)).toEqual([]);
    expect(relay.count('input/steer-images')).toBe(0);
  });

  type Turn = { host: 'busy' | 'idle'; hostTurnId: string | null };
  /** The composer's hook, which decides by itself when to ask. */
  function openComposer() {
    const { result, ...view } = renderHook(
      (turn: Turn) =>
        useRunningInput({
          conversationId,
          enabled: true,
          enablePixels: true,
          stopping: false,
          paused: false,
          refreshHost: async () => turn,
          ...turn,
        }),
      { initialProps: { host: 'idle', hostTurnId: null } as Turn }
    );
    const notices = () => result.current.images.receipts.map(({ receipt, phase }) => [receipt.status, phase]);
    return { ...view, notices };
  }

  it('shows the outcomes once the agent runs, when the conversation was opened before', async () => {
    relay.running = false;
    relay.turnId = null;
    relay.receipts = [record(1, 'undelivered')];
    const { notices, unmount } = openComposer();
    await waitFor(() => expect(relay.discoveries).toBe(1));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(notices()).toEqual([]);
    expect(historyBindingOf(conversationId)).toBeUndefined();
    relay.running = true;
    act(() => notifyConversationRuntimeReady(conversationId));
    await waitFor(() => expect(notices()).toEqual([['undelivered', 'ended']]));
    expect(historyBindingOf(conversationId)).toBe(target.bindingId);
    unmount();
    notifyConversationRuntimeReady(conversationId);
    expect(relay.discoveries).toBe(2);
  });

  it('does not ask again during a turn, which would interrupt images on their way', async () => {
    const { notices, rerender, unmount } = openComposer();
    relay.receipts = [record(1, 'queued')];
    rerender({ host: 'busy', hostTurnId: 'host-turn' });
    await waitFor(() => expect(notices()).toEqual([['queued', 'active']]));
    const { discoveries } = relay;
    act(() => notifyConversationRuntimeReady(conversationId));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(relay.discoveries).toBe(discoveries);
    unmount();
  });

  it('asks for the outcomes by itself: in an idle conversation, and again when Stop has ended the turn', async () => {
    const { notices, rerender, unmount } = openComposer();
    relay.turnId = null;
    relay.receipts = [record(1, 'undelivered')];
    await waitFor(() => expect(notices()).toEqual([['undelivered', 'ended']]));

    relay.turnId = target.turnId;
    relay.receipts = [record(2, 'queued')];
    rerender({ host: 'busy', hostTurnId: 'host-turn' });
    await waitFor(() => expect(notices()).toEqual([['queued', 'active']]));
    relay.turnId = null;
    relay.receipts = [record(2, 'withdrawn')];
    rerender({ host: 'idle', hostTurnId: null });
    await waitFor(() => expect(notices()).toEqual([['withdrawn', 'ended']]));
    unmount();
    expect(relay.count('input/steer-images')).toBe(0);
  });

  it('journals a submission only while it runs, without its text or paths', async () => {
    await open();
    let answer!: (response: Response) => void;
    relay.held.set('input/steer-images', [() => new Promise((resolve) => (answer = resolve))]);
    const sending = submit(1);
    await vi.waitFor(() => expect(answer).toBeDefined());
    const journal = JSON.stringify({ ...sessionStorage });
    expect(startedImages.list(conversationId)).toMatchObject([{ requestId: id(1), dispatchedAt: expect.any(Number) }]);
    expect(journal).not.toContain('private');
    // The running submission is this window's own, so it is no leftover of an earlier page.
    await client.refreshImageState();
    expect(shown()).toEqual([[1, 'pending']]);
    answer(ok({ result: relay.accepted() }));
    await sending;
    expect(startedImages.list(conversationId)).toEqual([]);
  });

  it('works without session storage', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    await open();
    await submit(1);
    expect(shown()).toEqual([[1, 'queued']]);
  });
});
