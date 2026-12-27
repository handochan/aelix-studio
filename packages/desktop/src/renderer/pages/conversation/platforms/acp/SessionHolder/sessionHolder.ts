/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { isBackendHttpError } from '@/common/adapter/httpBridge';
import type { IResponseMessage } from '@/common/adapter/ipcBridge';

/** Host code for ACP `-33001`: another writer holds the native session lock. */
export const SESSION_LOCKED_CODE = 'USER_AGENT_SESSION_LOCKED';

/**
 * Who holds the session. `data.lockedBy` names the lock and, for the native writer
 * lock, `data.holder` names the writer when the host negotiated holder details (R7):
 * - `cli`: the Aelix CLI holds the native writer lock.
 * - `studio`: another Aelix Studio conversation or window holds the native writer lock.
 * - `native`: the native writer lock without a recognized holder (`null`, missing, or
 *   an unknown value), as Windows, Intel Macs, and hosts without R7 report it.
 * - `other`: any other lock. `lockedBy: 'acp'` means another client holds the ACP
 *   lease, which can be another Studio window or a separate adapter process.
 */
export type SessionHolderKind = 'cli' | 'studio' | 'native' | 'other';

export type SessionHolder = {
  kind: SessionHolderKind;
};

/** Holder values the host forwards for a native lock; anything else gets the generic wording. */
const isKnownNativeHolder = (value: unknown): value is 'cli' | 'studio' => value === 'cli' || value === 'studio';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const holderFromLockData = (data: unknown): SessionHolder => {
  const record = isRecord(data) ? data : {};
  if (record.lockedBy !== 'native') return { kind: 'other' };
  return { kind: isKnownNativeHolder(record.holder) ? record.holder : 'native' };
};

/**
 * Reads a lock conflict from a failed host HTTP call such as `runtime/ensure`.
 * The host answers 502 with the host code at the top level and the ACP payload in `details.data`.
 */
export const sessionHolderFromError = (error: unknown): SessionHolder | null => {
  if (!isBackendHttpError(error) || error.code !== SESSION_LOCKED_CODE) return null;
  const details = isRecord(error.details) ? error.details : {};
  return holderFromLockData(details.data);
};

/**
 * Reads a lock conflict from a conversation stream event. Like the message list, it
 * prefers the structured payload in `data.error` and falls back to `data` itself;
 * only error tips and raw `error` events count.
 */
export const sessionHolderFromStreamMessage = (message: IResponseMessage): SessionHolder | null => {
  if (message.type !== 'tips' && message.type !== 'error') return null;
  const data = message.data;
  if (!isRecord(data) || (message.type === 'tips' && data.type !== 'error')) return null;
  const payload = isRecord(data.error) ? data.error : data;
  return payload.code === SESSION_LOCKED_CODE ? holderFromLockData(payload.data) : null;
};
