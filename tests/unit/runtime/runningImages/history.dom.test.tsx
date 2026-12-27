/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, fireEvent, render, screen, waitFor as waitForSoon } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IMessageText } from '@/common/chat/chatLib';
import { ConversationProvider } from '@/renderer/hooks/context/ConversationContext';
import MessageText from '@/renderer/pages/conversation/Messages/components/MessageText';
import { borrowHistoryImage, publishHistoryBinding } from '@/renderer/services/runtime/RunningInput/History';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key),
    i18n: { language: 'en-US' },
  }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/renderer/pages/conversation/Preview/context/PreviewContext', () => ({
  usePreviewContext: () => ({ openPreview: vi.fn() }),
}));
vi.mock('@/renderer/components/media/FilePreview', () => ({
  default: ({ path }: { path: string }) => <div data-testid='file-preview'>{path}</div>,
}));
vi.mock('@/renderer/components/Markdown', () => ({
  default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

const CAPTION = 'The user attached one or more images.';
const PART = 180_000;
let conversation = 0;

const marker = (images: object[], more: object = {}) =>
  `[[AELIX_RUNNING_IMAGES]]\n${JSON.stringify({
    v: 1,
    requestId: '019b0000-0000-7000-8000-000000000001',
    captionAdded: false,
    entryId: 'entry-1',
    sequence: 3,
    images,
    ...more,
  })}\n[[/AELIX_RUNNING_IMAGES]]`;

/** ACP's image-read behind the Host relay, over bytes that differ for each image. */
class StoredImages {
  requests: { bindingId: string; payload: { entryId: string; sequence: number; index: number; offset: number } }[] = [];
  /** Replies before the stored bytes. */
  first: Response[] = [];
  constructor(readonly images: Uint8Array[]) {}

  fetch = async (_url: string, init: RequestInit): Promise<Response> => {
    const call = JSON.parse(String(init.body));
    expect(call.method).toBe('_aelix/session/input/image-read');
    this.requests.push(call);
    const reply = this.first.shift();
    if (reply) return reply;
    const { index, offset } = call.payload;
    const body = this.images[index];
    const part = body.slice(offset, offset + PART);
    const result = {
      status: 'available',
      mimeType: 'image/png',
      byteLength: body.length,
      offset,
      eof: offset + part.length === body.length,
      data: Buffer.from(part).toString('base64'),
    };
    return Response.json({ success: true, data: { result } });
  };
}

const describeImage = (bytes: Uint8Array, width = 640, height = 480) => ({
  mimeType: 'image/png',
  width,
  height,
  bytes: bytes.length,
});

/** The composer client that publishes the live binding in these tests. */
const composer = {};

/** Reads are paced for the Host's request budget, so they take longer than the default second. */
const waitFor = (check: () => void) => waitForSoon(check, { timeout: 10_000 });

/** Rows are on screen unless a test says otherwise. */
class Screen {
  static hidden = new Set<string | null>();
  static observers = new Set<Screen>();
  node?: Element;
  constructor(readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
  observe(node: Element) {
    this.node = node;
    Screen.observers.add(this);
    this.tell();
  }
  tell() {
    this.callback([{ isIntersecting: !Screen.hidden.has(this.node!.getAttribute('data-request-id')) }]);
  }
  disconnect() {
    Screen.observers.delete(this);
  }
  static hide(...requestIds: string[]) {
    Screen.hidden = new Set(requestIds);
    for (const observer of Screen.observers) observer.tell();
  }
}

describe('images in the conversation history', () => {
  const blobs = new Map<string, Blob>();
  const revoked = vi.fn();
  let conversationId: string;

  function open(content: string) {
    const message = {
      id: 'row',
      msg_id: 'row',
      type: 'text',
      position: 'right',
      conversation_id: conversationId,
      content: { content },
    } as IMessageText;
    return render(
      <ConversationProvider value={{ conversation_id: conversationId, type: 'acp' }}>
        <MessageText message={message} />
      </ConversationProvider>
    );
  }

  function serve(...images: Uint8Array[]): StoredImages {
    const stored = new StoredImages(images);
    vi.stubGlobal('fetch', stored.fetch);
    return stored;
  }

  const bytesOf = async (element: HTMLElement) =>
    new Uint8Array(await blobs.get(element.querySelector('img')!.src)!.arrayBuffer());

  beforeEach(() => {
    conversationId = `conversation-${++conversation}`;
    blobs.clear();
    revoked.mockClear();
    Screen.hidden = new Set();
    vi.stubGlobal('IntersectionObserver', Screen);
    vi.stubGlobal(
      'URL',
      Object.assign(class extends URL {}, {
        createObjectURL: (blob: Blob) => {
          const url = `blob:image-${blobs.size}-${conversationId}`;
          blobs.set(url, blob);
          return url;
        },
        revokeObjectURL: revoked,
      })
    );
  });

  afterEach(() => {
    publishHistoryBinding(conversationId, undefined, composer);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shows each stored image once at the message, from its exact bytes', async () => {
    const first = new Uint8Array(1_000).fill(1);
    const second = Uint8Array.from({ length: 2 * PART + 7 }, (_, index) => index % 251);
    const stored = serve(first, second);
    publishHistoryBinding(conversationId, 'binding', composer);
    open(`compare these\n\n${marker([describeImage(first), describeImage(second)])}`);
    expect(screen.getByTestId('message-text-content')).toHaveTextContent(/^compare these$/);
    await waitFor(() => expect(screen.getAllByTestId('history-image')).toHaveLength(2));
    const [one, two] = screen.getAllByTestId('history-image');
    expect(await bytesOf(one)).toEqual(first);
    expect(await bytesOf(two)).toEqual(second);
    expect(stored.requests.map(({ bindingId, payload }) => [bindingId, payload.index, payload.offset])).toEqual([
      ['binding', 0, 0],
      ['binding', 1, 0],
      ['binding', 1, PART],
      ['binding', 1, 2 * PART],
    ]);
    expect(stored.requests[0].payload).toMatchObject({ entryId: 'entry-1', sequence: 3 });
  });

  it('shows an image without text as images only, and keeps the same sentence when the user typed it', () => {
    serve();
    const image = [describeImage(new Uint8Array(10))];
    const view = open(marker(image, { captionAdded: true }));
    expect(screen.getByTestId('running-image-history')).toBeInTheDocument();
    expect(screen.getByTestId('message-text-content').parentElement).toHaveClass('hidden');
    expect(document.body).not.toHaveTextContent('AELIX_RUNNING_IMAGES');
    view.unmount();
    open(`${CAPTION}\n\n${marker(image)}`);
    expect(screen.getByTestId('message-text-content')).toHaveTextContent(CAPTION);
    expect(screen.getByTestId('message-text-content').parentElement).not.toHaveClass('hidden');
  });

  it('keeps files and running images of one message apart', () => {
    serve();
    open(`look\n\n[[AION_FILES]]\n/abs/notes.md\n\n${marker([describeImage(new Uint8Array(10))])}`);
    expect(screen.getAllByTestId('file-preview').map((file) => file.textContent)).toEqual(['/abs/notes.md']);
    expect(screen.getAllByTestId('history-image-placeholder')).toHaveLength(1);
    expect(screen.getByTestId('message-text-content')).toHaveTextContent(/^look$/);
  });

  it('shows the size without a live session and loads the image once one opens', async () => {
    const image = new Uint8Array(500).fill(7);
    const stored = serve(image);
    open(marker([describeImage(image)]));
    const placeholder = screen.getByTestId('history-image-placeholder');
    expect(screen.queryByRole('button', { name: /images\.thumbnail/ })).toBeNull();
    expect(placeholder).toHaveTextContent(/width\W+640\W+height\W+480/);
    expect(stored.requests).toHaveLength(0);
    act(() => publishHistoryBinding(conversationId, 'binding', composer));
    await waitFor(() => expect(screen.getByTestId('history-image')).toBeInTheDocument());
  });

  it('keeps reading through a newer composer when an older one of the conversation closes', async () => {
    const image = new Uint8Array(500).fill(7);
    const stored = serve(image);
    const older = {};
    publishHistoryBinding(conversationId, 'binding', older);
    publishHistoryBinding(conversationId, 'next-binding', composer);
    publishHistoryBinding(conversationId, undefined, older);
    open(marker([describeImage(image)]));
    await waitFor(() => expect(screen.getByTestId('history-image')).toBeInTheDocument());
    expect(stored.requests[0].bindingId).toBe('next-binding');
  });

  it('reads only the images on screen, those of the newest message first', async () => {
    const image = new Uint8Array(20).fill(1);
    const stored = serve(image);
    const id = (number: number) => `019b0000-0000-7000-8000-${String(number).padStart(12, '0')}`;
    const row = (number: number) => (
      <ConversationProvider key={number} value={{ conversation_id: conversationId, type: 'acp' }}>
        <MessageText
          message={
            {
              id: `row-${number}`,
              type: 'text',
              position: 'right',
              conversation_id: conversationId,
              content: {
                content: marker([describeImage(image)], {
                  requestId: id(number),
                  entryId: `entry-${number}`,
                  sequence: number,
                }),
              },
            } as IMessageText
          }
        />
      </ConversationProvider>
    );
    Screen.hidden = new Set([id(1), id(2)]);
    publishHistoryBinding(conversationId, 'binding', composer);
    render(<>{[1, 2, 3, 4, 5].map(row)}</>);
    await waitFor(() => expect(screen.getAllByTestId('history-image')).toHaveLength(3));
    const order = () => stored.requests.map(({ payload }) => payload.sequence);
    expect(order()).toEqual([5, 4, 3]);
    // Scrolled past before its turn came, so it is not read.
    act(() => Screen.hide(id(1)));
    act(() => Screen.hide(id(1), id(2)));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(order()).toEqual([5, 4, 3]);
    act(() => Screen.hide());
    await waitFor(() => expect(screen.getAllByTestId('history-image')).toHaveLength(5));
    expect(order()).toEqual([5, 4, 3, 2, 1]);
  }, 15_000);

  it('keeps a shown image when the session ends, and shows it again from memory', async () => {
    const image = new Uint8Array(500).fill(7);
    const stored = serve(image);
    publishHistoryBinding(conversationId, 'binding', composer);
    const view = open(marker([describeImage(image)]));
    await waitFor(() => expect(screen.getByTestId('history-image')).toBeInTheDocument());
    act(() => publishHistoryBinding(conversationId, undefined, composer));
    expect(screen.getByTestId('history-image')).toBeInTheDocument();
    expect(revoked).not.toHaveBeenCalled();
    view.unmount();
    open(marker([describeImage(image)]));
    await waitFor(() => expect(screen.getByTestId('history-image')).toBeInTheDocument());
    expect(stored.requests).toHaveLength(1);
  });

  it('stops offering an image when the Host says that the session has ended', async () => {
    const image = new Uint8Array(500).fill(7);
    const stored = serve(image);
    stored.first = [Response.json({ success: false, code: 'EXT_NO_LIVE_TASK', error: 'x' }, { status: 409 })];
    publishHistoryBinding(conversationId, 'ended', composer);
    open(marker([describeImage(image)]));
    await waitFor(() => expect(screen.queryByRole('button', { name: /images\.thumbnail/ })).toBeNull());
    expect(stored.requests).toHaveLength(1);
    act(() => publishHistoryBinding(conversationId, 'next', composer));
    await waitFor(() => expect(screen.getByTestId('history-image')).toBeInTheDocument());
  });

  it('waits when native is busy and lets the user retry a failed read', async () => {
    const image = new Uint8Array(500).fill(7);
    const stored = serve(image);
    const result = (value: object) => Response.json({ success: true, data: { result: value } });
    stored.first = [
      result({ status: 'busy' }),
      Response.json({ success: false, code: 'EXT_RATE_LIMITED', error: 'x' }, { status: 429 }),
      result({ status: 'unavailable' }),
    ];
    publishHistoryBinding(conversationId, 'binding', composer);
    open(marker([describeImage(image)]));
    const placeholder = screen.getByTestId('history-image-placeholder');
    // Each busy answer costs a second before the next read.
    await waitFor(() => expect(placeholder).not.toHaveClass('arco-btn-loading'));
    expect(stored.requests).toHaveLength(3);
    fireEvent.click(placeholder);
    await waitFor(() => expect(screen.getByTestId('history-image')).toBeInTheDocument());
    expect(stored.requests).toHaveLength(4);
  }, 15_000);

  it('reads the other images after one that the window could not keep, and offers that one again', async () => {
    const image = new Uint8Array(500).fill(7);
    const stored = serve(image, image);
    vi.spyOn(URL, 'createObjectURL').mockImplementationOnce(() => {
      throw new Error('no memory');
    });
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    publishHistoryBinding(conversationId, 'binding', composer);
    open(marker([describeImage(image), describeImage(image)]));
    await waitFor(() => expect(screen.getByTestId('history-image')).toBeInTheDocument());
    expect(reported).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /images\.thumbnail/ }));
    await waitFor(() => expect(screen.getAllByTestId('history-image')).toHaveLength(2));
    expect(stored.requests.map(({ payload }) => payload.index)).toEqual([0, 1, 0]);
    vi.restoreAllMocks();
  });

  it('never shows bytes that differ from the message', async () => {
    const stored = serve(new Uint8Array(500));
    publishHistoryBinding(conversationId, 'binding', composer);
    open(marker([{ ...describeImage(new Uint8Array(500)), bytes: 499 }]));
    await waitFor(() => expect(stored.requests).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('history-image-placeholder')).toBeEnabled());
    expect(screen.queryByTestId('history-image')).toBeNull();
  });

  it('opens a very large raster only on request', async () => {
    const image = new Uint8Array(500).fill(7);
    const stored = serve(image);
    publishHistoryBinding(conversationId, 'binding', composer);
    open(marker([describeImage(image, 8000, 8000)]));
    const placeholder = screen.getByTestId('history-image-placeholder');
    expect(placeholder).toBeEnabled();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(stored.requests).toHaveLength(0);
    fireEvent.click(placeholder);
    await waitFor(() => expect(screen.getByTestId('history-image')).toBeInTheDocument());
  });

  it('reads an image once for several rows and releases idle pixels above the bound', async () => {
    const stored = serve(...Array.from({ length: 12 }, () => new Uint8Array(3)));
    // Report the largest allowed images without holding their bytes.
    vi.spyOn(Blob.prototype, 'size', 'get').mockReturnValue(3_750_000);
    publishHistoryBinding(conversationId, 'binding', composer);
    const { signal } = new AbortController();
    const read = (index: number) =>
      borrowHistoryImage(
        {
          conversationId,
          bindingId: 'binding',
          entry: { entryId: 'entry', sequence: 1 },
          image: { mimeType: 'image/png', width: 1, height: 1, bytes: 3 },
          index,
        },
        signal
      );
    const [first, again] = await Promise.all([read(0), read(0)]);
    expect(first?.url).toBe(again?.url);
    expect(stored.requests).toHaveLength(1);
    first?.release();
    for (let index = 1; index < 12; index++) (await read(index))?.release();
    // The first image is still on screen. The oldest unused ones left the 32 MiB bound.
    expect(revoked).not.toHaveBeenCalledWith(first?.url);
    expect(revoked.mock.calls.length).toBeGreaterThan(0);
    again?.release();
    vi.restoreAllMocks();
  }, 15_000);
});
