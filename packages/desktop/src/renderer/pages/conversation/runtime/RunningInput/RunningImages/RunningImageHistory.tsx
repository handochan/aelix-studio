/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { Button, Image, Tooltip } from '@arco-design/web-react';
import { Pic } from '@icon-park/react';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConversationContextSafe } from '@/renderer/hooks/context/ConversationContext';
import type { HistoryImage, HistoryImages } from '@/renderer/services/runtime/RunningInput/History/marker';
import { formatBytes, formatDimensions } from './format';
import { useHistoryImage } from './useHistoryImage';

type StoredImageProps = {
  conversationId: string | undefined;
  entry: HistoryImages['entry'];
  image: HistoryImage;
  index: number;
  visible: boolean;
};

/** Whether the element is on screen now. Always true where that cannot be observed. */
function useOnScreen(element: React.RefObject<HTMLElement | null>): boolean {
  const observable = typeof IntersectionObserver !== 'undefined';
  const [onScreen, setOnScreen] = useState(!observable);
  useEffect(() => {
    const node = element.current;
    if (!observable || !node) return;
    const observer = new IntersectionObserver((entries) => setOnScreen(entries.at(-1)?.isIntersecting ?? false));
    observer.observe(node);
    return () => observer.disconnect();
  }, [element, observable]);
  return onScreen;
}

/** Every state is as high as a shown image, so that loading one does not move the conversation. */
const StoredImage: React.FC<StoredImageProps> = ({ conversationId, entry, image, index, visible }) => {
  const { t, i18n } = useTranslation();
  const { url, loading, load } = useHistoryImage({ conversationId, entry, image, index, visible });
  const dimensions = formatDimensions(t, image);
  const label = `${t('acp.runningInput.images.thumbnail', { index: index + 1 })} ${dimensions}`;
  const size = t('acp.runningInput.images.size', { dimensions, bytes: formatBytes(image.bytes, i18n.language) });

  if (url) {
    // The same frame as an attachment chip, so running input looks like any other message.
    return (
      <div
        className='rd-8px overflow-hidden border-1 border-solid b-color-border-2'
        title={size}
        data-testid='history-image'
      >
        <Image src={url} alt={label} width={60} height={60} className='object-cover cursor-pointer' preview />
      </div>
    );
  }
  if (load || loading) {
    return (
      <Tooltip content={t('acp.runningInput.images.loadStored')}>
        <Button
          size='small'
          className='!h-60px !rd-8px'
          icon={<Pic theme='outline' size='14' className='me-6px' />}
          loading={loading}
          aria-label={label}
          onClick={load}
          data-testid='history-image-placeholder'
        >
          {size}
        </Button>
      </Tooltip>
    );
  }
  // Without a live session there is nothing to press, but the size stays readable.
  return (
    <Tooltip content={t('acp.runningInput.images.storedOnly')}>
      <div
        role='img'
        aria-label={label}
        className='h-60px px-12px flex items-center gap-6px rd-8px bg-fill-2 text-14px text-t-secondary'
        data-testid='history-image-placeholder'
      >
        <Pic theme='outline' size='14' />
        {size}
      </div>
    </Tooltip>
  );
};

/**
 * Images that a message brought into a running turn, at its place in the conversation. They come
 * from the stored native session, so they survive a reload and a transcript replay.
 */
const RunningImageHistory: React.FC<{ value: HistoryImages }> = ({ value }) => {
  const conversationId = useConversationContextSafe()?.conversation_id;
  const row = useRef<HTMLDivElement>(null);
  const visible = useOnScreen(row);
  return (
    <div
      ref={row}
      className='my-6px flex flex-wrap items-center justify-end gap-8px min-w-0 max-w-full self-end'
      data-testid='running-image-history'
      data-request-id={value.requestId}
    >
      {value.images.map((image, index) => (
        <StoredImage
          key={`${value.entry?.entryId}:${index}`}
          conversationId={conversationId}
          entry={value.entry}
          image={image}
          index={index}
          visible={visible}
        />
      ))}
    </div>
  );
};

export default RunningImageHistory;
