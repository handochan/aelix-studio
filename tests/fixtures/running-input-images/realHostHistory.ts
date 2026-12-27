// Studio #105 on the real chain: what the user sees of images after a reload, a Host restart and a lost adapter.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  ensureConversationRuntime,
  onConversationRuntimeReady,
} from '@renderer/pages/conversation/utils/ensureConversationRuntime';
import { createRunningInputClient } from '@renderer/services/runtime/RunningInput';
import { borrowHistoryImage } from '@renderer/services/runtime/RunningInput/History';
import { splitRunningImages } from '@renderer/services/runtime/RunningInput/History/marker';

type Row = { id: string; type: string; position: string; hidden?: boolean; content: { content: string } };
type Client = ReturnType<typeof createRunningInputClient>;
export type HistoryFixture = {
  conversationId: string;
  api: (path: string, body?: object) => Promise<any>;
  /** Stop the Host process and start it on the same data. */
  restartHost: () => Promise<void>;
  killAdapter: () => Promise<void>;
  /** Start a turn whose provider reply is held, and give its target. */
  holdTurn: (client: Client) => Promise<{ bindingId: string; turnId: string }>;
  releaseProvider: () => void;
  queueImage: (client: Client, target: { bindingId: string; turnId: string }) => Promise<string>;
  imageWrites: () => Promise<number>;
  /** The images the model read, in order, with the text the user typed. */
  delivered: { digest: string; text: string }[];
};

export async function verifyHistory(fixture: HistoryFixture): Promise<void> {
  const { conversationId, api, delivered } = fixture;
  const scope = '/api/conversations/' + conversationId;

  async function rows(): Promise<Row[]> {
    const { items } = await api(scope + '/messages?limit=100&content_mode=full');
    return items.filter((row: Row) => row.type === 'text' && !row.hidden);
  }

  /**
   * A page that has just loaded, without memory of earlier receipts. As in the app, it asks at once
   * and again when the conversation's agent runs.
   */
  async function openPage({ sessionRuns = true } = {}): Promise<Client> {
    const client = createRunningInputClient(conversationId, { enablePixels: true });
    const stop = onConversationRuntimeReady(conversationId, () => void client.refresh());
    try {
      await client.refresh();
      assert.equal(client.getSnapshot().channel.status === 'ready', sessionRuns);
      await ensureConversationRuntime(conversationId);
      for (let attempt = 0; client.getSnapshot().channel.status !== 'ready'; attempt++) {
        assert.ok(attempt < 250, 'The page did not find the session');
        await Bun.sleep(100);
      }
    } finally {
      stop();
    }
    await client.refreshImageState();
    return client;
  }

  const outcomes = (client: Client) =>
    Object.fromEntries(client.getSnapshot().receipts.map(({ requestId, status }) => [requestId, status]));

  /** Each delivered image has one row at its place, with the user's words and the stored pixels. */
  async function verifyRows(client: Client): Promise<string[]> {
    const { channel } = client.getSnapshot();
    assert.ok(channel.status === 'ready');
    const stored = await rows();
    const shown = stored.flatMap((row, index) => {
      const { text, images } = splitRunningImages(row.content.content);
      return row.position === 'right' && images ? [{ index, text, images }] : [];
    });
    const requestIds = shown.map(({ images }) => images.requestId);
    assert.equal(new Set(requestIds).size, requestIds.length, 'An image has two rows');
    for (const [position, expected] of delivered.entries()) {
      const { index, text, images } = shown[position];
      assert.equal(text, expected.text);
      assert.equal(stored[index - 1].position, 'left', 'The row is not behind the answer it followed');
      assert.equal(stored[index + 1].position, 'left', 'The row is not before the answer it caused');
      const lease = await borrowHistoryImage(
        { conversationId, bindingId: channel.bindingId, entry: images.entry!, image: images.images[0], index: 0 },
        new AbortController().signal
      );
      assert.ok(lease, 'A stored image could not be read');
      const pixels = Buffer.from(await (await fetch(lease.url)).arrayBuffer());
      lease.release();
      assert.equal(createHash('sha256').update(pixels).digest('hex'), expected.digest);
    }
    return requestIds;
  }

  let page = await openPage();
  const live = await verifyRows(page);
  const read = live.slice(0, delivered.length);
  const takenBack = outcomes(page);
  assert.ok(Object.values(takenBack).length > 0 && Object.values(takenBack).every((status) => status === 'withdrawn'));
  assert.ok(
    read.every((requestId) => !(requestId in takenBack)),
    'A read image is still a notice'
  );

  // A queued image survives a page reload as a notice, and Stop or a lost worker decides it later.
  const writes = await fixture.imageWrites();
  const queued = await fixture.queueImage(page, await fixture.holdTurn(page));
  page.dispose();
  page = await openPage();
  assert.equal(outcomes(page)[queued], 'queued');
  await fixture.killAdapter();
  fixture.releaseProvider();
  page.dispose();
  page = await openPage({ sessionRuns: false });
  assert.equal(outcomes(page)[queued], 'undelivered');

  // The transcript replay of a new Host process shows the same images once, and nothing Stop took back.
  page.dispose();
  await fixture.restartHost();
  page = await openPage({ sessionRuns: false });
  assert.deepEqual(await verifyRows(page), read);
  assert.deepEqual(outcomes(page), { ...takenBack, [queued]: 'undelivered' });
  page.dismiss();
  await Bun.sleep(500);
  page.dispose();
  page = await openPage();
  assert.deepEqual(outcomes(page), {});
  page.dispose();
  assert.equal(await fixture.imageWrites(), writes + 1, 'An image was sent again');
}
