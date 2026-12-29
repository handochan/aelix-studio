/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TMessage } from '@/common/chat/chatLib';
import { useRef } from 'react';
import { useMessageList } from '../../hooks';

const ENDS = ['completed', 'failed', 'error', 'canceled'];

const isEndOf = (message: TMessage, callId: string | undefined): boolean => {
  if (message.type === 'acp_tool_call') {
    const update = message.content?.update;
    return update?.tool_call_id === callId && ENDS.includes(update?.status ?? '');
  }
  // The Host puts this name in front of the call IDs of Aion CLI, but not in its requests.
  return (
    message.type === 'tool_call' &&
    message.content.call_id === `aionrs-${callId}` &&
    ENDS.includes(message.content.status ?? '')
  );
};

/**
 * Whether the step that asks has ended. A request can end without an answer: the agent refuses it after some minutes,
 * or its turn is stopped. The host then says nothing about the request, but the step gets its end.
 */
export const useIsStepOver = (callId: string | undefined): boolean =>
  useMessageList().some((message) => isEndOf(message, callId));

/**
 * The same for a card that comes with its request. An agent can ask once more about a step that has ended before, and
 * the next request of a turn can come into the same card. So only an end that comes after `request` counts.
 */
export const useIsRequestOver = (callId: string | undefined, request: object): boolean => {
  const isStepOver = useIsStepOver(callId);
  const start = useRef({ request, isStepOver });
  if (start.current.request !== request) start.current = { request, isStepOver };
  return isStepOver && !start.current.isStepOver;
};
