import type { TChatConversation, TConversationRuntimeSummary } from '@/common/config/storage';

const LEGACY_READ_ONLY_CONVERSATION_TYPES = new Set(['openclaw-gateway', 'nanobot', 'remote', 'gemini', 'codex']);

/**
 * Whether a turn runs. The Host also calls a chat processing while its agent restarts or a card waits. Without a
 * turn no completed turn follows, so a chat that showed such a state as work would show it until the next turn.
 */
export const isTurnRunning = ({ is_processing, state, turn_id }: TConversationRuntimeSummary): boolean =>
  is_processing === true && (Boolean(turn_id) || (state !== 'waiting_confirmation' && state !== 'restarting'));

export const isConversationProcessing = (conversation?: Pick<TChatConversation, 'runtime' | 'status'> | null) => {
  return Boolean(conversation?.runtime && isTurnRunning(conversation.runtime));
};

export const isLegacyReadOnlyConversationType = (type?: string | null) => {
  return Boolean(type && LEGACY_READ_ONLY_CONVERSATION_TYPES.has(type));
};
