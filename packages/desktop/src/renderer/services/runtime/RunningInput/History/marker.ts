/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TMessage } from '@/common/chat/chatLib';

/** One stored image as ACP describes it. The pixels stay in the native session. */
export type HistoryImage = Readonly<{
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  bytes: number;
}>;

/** The images that one message received while a turn was running. */
export type HistoryImages = Readonly<{
  requestId: string;
  /** ACP wrote the message text and left it out of the display. */
  captionAdded: boolean;
  /** Native history position. Absent when native could not store the message. */
  entry?: Readonly<{ entryId: string; sequence: number }>;
  images: readonly HistoryImage[];
}>;

const MARKER = '[[AELIX_RUNNING_IMAGES]]';
/** ACP ends the display text with this block (aelix-acp docs/running-images.md). */
const BLOCK = /(?:^|\n)\[\[AELIX_RUNNING_IMAGES\]\]\n([^\n]{1,4096})\n\[\[\/AELIX_RUNNING_IMAGES\]\]\s*$/;
/** The same block in a search preview, where the Host joins all text of a row with single spaces. */
const FLAT_BLOCK = /\[\[AELIX_RUNNING_IMAGES\]\] (\{[^\n]{1,4096}?\}) \[\[\/AELIX_RUNNING_IMAGES\]\]/;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function parseImage(value: unknown): HistoryImage[] {
  if (!isRecord(value)) return [];
  const { mimeType, width, height, bytes } = value;
  if ((mimeType !== 'image/png' && mimeType !== 'image/jpeg') || !positive(width) || !positive(height)) return [];
  return positive(bytes) ? [{ mimeType, width, height, bytes }] : [];
}

function parseBlock(json: string): HistoryImages | undefined {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || value.v !== 1 || typeof value.requestId !== 'string' || !REQUEST_ID.test(value.requestId)) {
    return undefined;
  }
  const listed: unknown[] = Array.isArray(value.images) ? value.images : [];
  const images = listed.flatMap(parseImage);
  if (images.length === 0 || images.length !== listed.length) return undefined;
  const { requestId, captionAdded, entryId, sequence } = value;
  return {
    requestId,
    captionAdded: captionAdded === true,
    ...(typeof entryId === 'string' && entryId && positive(sequence) ? { entry: { entryId, sequence } } : {}),
    images,
  };
}

/** Separate the images ACP put into a user message from the user's own text. Anything else stays text. */
export function splitRunningImages(content: string): { text: string; images?: HistoryImages } {
  if (!content.includes(MARKER)) return { text: content };
  const block = BLOCK.exec(content);
  const images = block ? parseBlock(block[1]) : undefined;
  return block && images ? { text: content.slice(0, block.index).trimEnd(), images } : { text: content };
}

const nameImages = ({ images }: HistoryImages): string =>
  images.map(({ mimeType, width, height }) => `[${mimeType} ${width}×${height}]`).join(' ');

/** The same message for a plain-text view: the user's text, then each image's type and size. */
export function plainRunningImages(content: string): string {
  const { text, images } = splitRunningImages(content);
  if (!images) return content;
  return [...(text ? [text] : []), nameImages(images)].join('\n');
}

/** A one-line search preview that names the images instead of showing the marker. */
export function previewRunningImages(preview: string): string {
  if (!preview.includes(MARKER)) return preview;
  return preview.replace(FLAT_BLOCK, (block, json: string) => {
    const images = parseBlock(json);
    return images ? nameImages(images) : block;
  });
}

/** One submission is one message, whatever ID its live row and its replayed row have. */
export function runningImagesRequestId(message: TMessage): string | undefined {
  if (message.type !== 'text' || message.position !== 'right') return undefined;
  const { content } = message.content;
  return typeof content === 'string' ? splitRunningImages(content).images?.requestId : undefined;
}
