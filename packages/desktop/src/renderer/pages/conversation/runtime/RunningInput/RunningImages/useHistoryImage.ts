/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import {
  borrowHistoryImage,
  historyBindingOf,
  subscribeHistoryBindings,
  type HistoryImageLease,
} from '@/renderer/services/runtime/RunningInput/History';
import { MAX_RASTER_PIXELS } from '@/renderer/services/runtime/RunningInput/Images/types';
import type { HistoryImage, HistoryImages } from '@/renderer/services/runtime/RunningInput/History/marker';

export type HistoryImageView = {
  /** Object URL of the stored pixels while this row shows them. */
  url?: string;
  loading: boolean;
  /** Read the image, or try again. Absent while the conversation has no live session to read from. */
  load?: () => void;
};

type Options = {
  conversationId: string | undefined;
  entry: HistoryImages['entry'];
  image: HistoryImage;
  /** Position among the images of the same message. */
  index: number;
  /** The row is on screen. Only then does it ask for its image. */
  visible: boolean;
};

/**
 * Lend one stored image to a conversation row. The live session holds the pixels, so a closed
 * session shows the size only. An image that is already shown stays, whatever the session does.
 * A very large raster waits for a click.
 */
export function useHistoryImage({ conversationId, entry, image, index, visible }: Options): HistoryImageView {
  const bindingId = useSyncExternalStore(subscribeHistoryBindings, () =>
    conversationId ? historyBindingOf(conversationId) : undefined
  );
  const [attempt, setAttempt] = useState(image.width * image.height <= MAX_RASTER_PIXELS ? 1 : 0);
  const [lease, setLease] = useState<HistoryImageLease>();
  // The attempt that has ended. Scrolling back to a failed image does not ask again by itself.
  const [settled, setSettled] = useState<string>();
  const { entryId, sequence } = entry ?? {};
  const { mimeType, width, height, bytes } = image;
  const source = attempt ? bindingId : undefined;
  const task = `${source ?? ''}:${attempt}`;

  useEffect(() => () => lease?.release(), [lease]);

  useEffect(() => {
    if (lease || !visible || settled === task || !conversationId || !entryId || !sequence) return;
    const controller = new AbortController();
    void borrowHistoryImage(
      {
        conversationId,
        bindingId: source,
        entry: { entryId, sequence },
        image: { mimeType, width, height, bytes },
        index,
      },
      controller.signal
    ).then((value) => {
      if (controller.signal.aborted) return value?.release();
      setLease(value);
      setSettled(task);
    });
    return () => controller.abort();
  }, [lease, visible, settled, task, conversationId, source, entryId, sequence, index, mimeType, width, height, bytes]);

  const load = useCallback(() => setAttempt((value) => value + 1), []);
  const readable = !lease && !!bindingId && !!entryId;
  const loading = readable && visible && attempt > 0 && settled !== task;
  return { url: lease?.url, loading, load: readable && !loading ? load : undefined };
}
