/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Session-fork capability as projected on the conversation DETAIL response
 * (`ConversationResponse.fork_capability`). Sourced server-side from
 * `agent_metadata.agent_capabilities.session_capabilities.fork`; absent =
 * the agent declares no fork support (e.g. antigravity) and the entry point
 * must stay hidden.
 */
export type TForkCapability = { at_turn: boolean; requires_native_head?: boolean };

/**
 * Whether the fork entry point should be shown on one message.
 *
 * - No capability → never.
 * - `at_turn` (codex `thread/fork` + `lastTurnId`) → messages the backend can
 *   actually anchor at: the last message (HEAD fork needs no anchor) or any
 *   message with a turn anchor at-or-before it (`hasTurnAnchor`, mirroring the
 *   server's `resolve_backend_turn_anchor`). Legacy/copied rows without an
 *   anchor would be refused with `FORK_POINT_UNSUPPORTED`, so their entry is
 *   hidden instead of failing on click.
 * - `at_turn` with `requires_native_head` (Aelix) → the last message and every
 *   earlier reply that names its own native position (`hasNativePosition`). The
 *   session is cut exactly there, so an anchor on another message is no help.
 * - Otherwise (claude `--fork-session`, ACP `session/fork`) → only the last
 *   message: those backends fork the whole session at HEAD, and a mid-history
 *   entry point would produce a fork whose backend context still contains
 *   everything after the visible cut.
 */
export function isForkEnabled(
  capability: TForkCapability | undefined,
  position: { isLastMessage: boolean; hasTurnAnchor: boolean; hasNativePosition?: boolean }
): boolean {
  if (!capability) return false;
  if (position.isLastMessage) return true;
  if (!capability.at_turn) return false;
  return capability.requires_native_head ? position.hasNativePosition === true : position.hasTurnAnchor;
}
