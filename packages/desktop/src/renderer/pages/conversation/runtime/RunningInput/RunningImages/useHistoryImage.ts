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

/**
 * Lend one stored image to a conversation row while it is mounted. The live session holds the
 * pixels, so a closed session shows the size only. A very large raster waits for a click.
 */
export function useHistoryImage(
  conversationId: string | undefined,
  entry: HistoryImages['entry'],
  image: HistoryImage,
  index: number
): HistoryImageView {
  const bindingId = useSyncExternalStore(subscribeHistoryBindings, () =>
    conversationId ? historyBindingOf(conversationId) : undefined
  );
  const [attempt, setAttempt] = useState(image.width * image.height <= MAX_RASTER_PIXELS ? 1 : 0);
  const [lease, setLease] = useState<HistoryImageLease>();
  const [settled, setSettled] = useState(false);
  const { entryId, sequence } = entry ?? {};
  const { mimeType, width, height, bytes } = image;

  useEffect(() => {
    if (!conversationId || !bindingId || !entryId || !sequence || !attempt) return;
    const controller = new AbortController();
    let borrowed: HistoryImageLease | undefined;
    setSettled(false);
    void borrowHistoryImage(
      {
        conversationId,
        bindingId,
        entry: { entryId, sequence },
        image: { mimeType, width, height, bytes },
        index,
      },
      controller.signal
    ).then((value) => {
      if (controller.signal.aborted) return value?.release();
      borrowed = value;
      setLease(value);
      setSettled(true);
    });
    return () => {
      controller.abort();
      borrowed?.release();
      setLease(undefined);
    };
  }, [conversationId, bindingId, entryId, sequence, index, mimeType, width, height, bytes, attempt]);

  const load = useCallback(() => setAttempt((value) => value + 1), []);
  const readable = !!conversationId && !!bindingId && !!entryId;
  const loading = readable && attempt > 0 && !settled;
  return { url: lease?.url, loading, load: readable && !loading ? load : undefined };
}
