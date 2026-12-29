/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IMessageAcpToolCall, IMessagePermission, TMessage } from '@/common/chat/chatLib';
import { loadConversationAnchorWindow, loadLatestConversationMessages } from '@/renderer/utils/chat/messagePagination';
import { useEffect, useState } from 'react';
import { useMessageListLoading } from '../../hooks';

type RequestedInput = Record<string, unknown>;
/** A stored step as the Host sends it. */
type StoredStep = { _compact?: { truncated?: boolean }; update: { raw_input?: RequestedInput } };

/** So long the answer waits for the details at most. */
const LOOKUP_LIMIT_MS = 10_000;

/**
 * The input of the step that waits for this request, or null. A provider can use a call id again, also in another
 * chat. The Host stores a live step under its call id, and one that it has read from the transcript under another id.
 * So only the row with this id counts, only while it waits, and only if it is about the same tool.
 */
async function findRequestedInput({ conversation_id, content }: IMessagePermission): Promise<RequestedInput | null> {
  const { call_id, title, command_type } = content;
  const isStep = (message: TMessage): message is IMessageAcpToolCall =>
    message.type === 'acp_tool_call' && message.id === call_id;
  const step = (await loadLatestConversationMessages(conversation_id)).items.find(isStep);
  const update = step?.content.update;
  if (!update || step.status !== 'work' || !['pending', 'in_progress'].includes(update.status)) return null;
  if (update.title !== title || (command_type && update.kind !== command_type)) return null;
  const isShortened = (step.content as StoredStep)._compact?.truncated;
  const whole = isShortened
    ? (await loadConversationAnchorWindow(conversation_id, step.id, { limit: 1, contentMode: 'full' })).items.find(
        isStep
      )
    : step;
  return (whole?.content as StoredStep | undefined)?.update.raw_input ?? null;
}

/**
 * What a request wants to do whose card was built from the Host's list. The list names only the tool.
 *
 * `isReady` stays false until that is known and the messages above the card are there. The answer waits for it, because
 * what came later would push its buttons away under the finger. Once it is true, the card keeps its form.
 */
export function useRequestedInput(message: IMessagePermission, isRebuilt: boolean) {
  const isListLoading = useMessageListLoading();
  /** undefined: not known yet. null: the Host does not say it. */
  const [input, setInput] = useState<RequestedInput | null>();
  const isReady = !isRebuilt || input !== undefined;

  useEffect(() => {
    if (isReady || message.isOutdated) return;
    let isOver = false;
    const settle = (found: RequestedInput | null) => {
      if (!isOver) setInput(found);
    };
    const timer = setTimeout(settle, LOOKUP_LIMIT_MS, null);
    if (!isListLoading) {
      const look = () => findRequestedInput(message);
      void look()
        .catch(look)
        .then(settle, () => settle(null));
    }
    return () => {
      isOver = true;
      clearTimeout(timer);
    };
  }, [isListLoading, isReady, message]);

  return { input, isReady };
}
