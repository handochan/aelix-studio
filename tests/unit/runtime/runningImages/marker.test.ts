import { describe, expect, it } from 'vitest';
import type { TMessage } from '@/common/chat/chatLib';
import { parseFileMarker } from '@/renderer/pages/conversation/Messages/components/fileMarker';
import { buildMessageAnchors } from '@/renderer/pages/conversation/Messages/anchorRail/anchors';
import { prependHistoryMessages } from '@/renderer/pages/conversation/Messages/hooks';
import { buildSnippet } from '@/renderer/pages/conversation/GroupedHistory/ConversationSearchPopover';
import { readMessageContent } from '@/renderer/utils/chat/conversationExport';
import { getConversationInputHistory } from '@/renderer/utils/chat/messageHistory';
import { plainRunningImages, splitRunningImages } from '@/renderer/services/runtime/RunningInput/History/marker';

const requestId = '019b0000-0000-7000-8000-000000000001';
const block = {
  v: 1,
  requestId,
  captionAdded: false,
  entryId: '8560d46f',
  sequence: 3,
  images: [
    { mimeType: 'image/png', width: 1152, height: 864, bytes: 3_309_295 },
    { mimeType: 'image/jpeg', width: 640, height: 480, bytes: 20_000 },
  ],
};
/** The display text of aelix-acp `runtime/image_inputs.py`. */
const shown = (text: string, value: unknown = block) =>
  `${text ? text + '\n\n' : ''}[[AELIX_RUNNING_IMAGES]]\n${JSON.stringify(value)}\n[[/AELIX_RUNNING_IMAGES]]`;
const row = (id: string, content: string, position: 'left' | 'right' = 'right') =>
  ({ id, msg_id: id, type: 'text', position, conversation_id: 'c', content: { content } }) as TMessage;

describe('images in a stored user message', () => {
  it('separates the images from the user text and keeps their stored position', () => {
    expect(splitRunningImages(shown('compare\n\nthese'))).toEqual({
      text: 'compare\n\nthese',
      images: {
        requestId,
        captionAdded: false,
        entry: { entryId: '8560d46f', sequence: 3 },
        images: block.images,
      },
    });
    expect(splitRunningImages(shown('', { ...block, entryId: null, sequence: null }))).toEqual({
      text: '',
      images: { requestId, captionAdded: false, images: block.images },
    });
  });

  it.each([
    ['another version', { ...block, v: 2 }],
    ['no request', { ...block, requestId: 'x' }],
    ['no images', { ...block, images: [] }],
    [
      'a damaged image',
      { ...block, images: [...block.images, { mimeType: 'image/svg+xml', width: 1, height: 1, bytes: 1 }] },
    ],
  ])('leaves a block with %s as visible text', (_name, value) => {
    const content = shown('text', value);
    expect(splitRunningImages(content)).toEqual({ text: content });
  });

  it('leaves a marker that the user quoted alone', () => {
    const quoted = shown('') + '\nwhat does this mean?';
    expect(splitRunningImages(quoted)).toEqual({ text: quoted });
    expect(splitRunningImages('plain')).toEqual({ text: 'plain' });
    // Only the last block is ACP's.
    expect(splitRunningImages(shown(quoted)).text).toBe(quoted);
  });

  it('names the images in plain-text views instead of the marker', () => {
    expect(plainRunningImages(shown('look'))).toBe('look\n[image/png 1152×864] [image/jpeg 640×480]');
    expect(readMessageContent(row('1', shown('')))).toBe('[image/png 1152×864] [image/jpeg 640×480]');
    expect(buildMessageAnchors([row('1', shown('')), row('2', 'answer', 'left')])).toMatchObject([
      { question: '[image/png 1152×864] [image/jpeg 640×480]', answer: 'answer' },
    ]);
  });

  it('names the images in a search result, where the Host joins a row into one line', () => {
    const flat = shown('look here').replace(/\s+/g, ' ');
    expect(buildSnippet(flat, 'look')).toBe('look here [image/png 1152×864] [image/jpeg 640×480]');
    expect(buildSnippet('[[AELIX_RUNNING_IMAGES]] {broken} [[/AELIX_RUNNING_IMAGES]]', '')).toContain('{broken}');
  });

  it('recalls only the words of a message with images into the composer', () => {
    const messages = [row('1', 'first'), row('2', shown('look')), row('3', shown('')), row('4', '  ')];
    expect(getConversationInputHistory(messages, 'c')).toEqual(['look', 'first']);
  });

  it('counts a live row and its replayed row as one message', () => {
    const live = row('live-id', shown('look'));
    const replayed = row('acp-transcript-1', shown('look'));
    const other = row('acp-transcript-2', shown('look', { ...block, requestId: requestId.replace(/1$/, '2') }));
    expect(prependHistoryMessages([live], [replayed, other]).map(({ id }) => id)).toEqual([
      'acp-transcript-2',
      'live-id',
    ]);
    // Equal text alone never merges two messages.
    expect(prependHistoryMessages([row('a', 'same')], [row('b', 'same')])).toHaveLength(2);
  });

  it('keeps the attachment path of a replayed ordinary image', () => {
    const omitted = '[Image omitted from recovered history.]';
    expect(parseFileMarker(`look\n\n[[AION_FILES]]\n/abs/a.png\n/abs/b.png${omitted}${omitted}`, true)).toEqual({
      text: 'look',
      files: ['/abs/a.png', '/abs/b.png'],
    });
    expect(parseFileMarker(`from another client${omitted}`, true).text).toBe(`from another client${omitted}`);
  });
});
