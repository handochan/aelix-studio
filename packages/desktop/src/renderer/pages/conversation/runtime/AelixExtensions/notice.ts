/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ExtensionApplied,
  ExtensionOverride,
  ResourceRow,
  SessionExtensions,
  SessionSelections,
  WriteReport,
} from '@/renderer/services/runtime/NativeResources';
import type { ControlsNotice } from '../AelixSessionControls/useAelixSessionControls';

const APPLIED = { inherit: 'extensionInherited', on: 'extensionOn', off: 'extensionOff' } as const;
const NOT_APPROVED = {
  declined: 'extensionDeclined',
  cancelled: 'extensionCancelled',
  unanswered: 'extensionUnanswered',
} as const;

type ExtensionReport = WriteReport<ExtensionApplied, SessionExtensions>;

export const AGENT_STOPPED = 'extensionAgentStopped';

/** The change and its recovery both failed, so the conversation has no agent session until it reconnects. */
export function leavesAgentStopped({ outcome }: ExtensionReport): boolean {
  return outcome.status !== 'success' && outcome.reason === 'apply-failed' && outcome.extension?.recovered !== true;
}

/** The profile in use keeps this tool off, whatever its extension does. It can also lock a tool on. */
export function lockedOffByProfile({ lock }: ResourceRow): boolean {
  return lock?.reason === 'profile-locked' && !lock.value;
}

/** Whether a change brought tools that the profile keeps off. A tool row does not name its extension. */
export function bringsLockedTools(before?: SessionSelections, after?: SessionSelections): boolean {
  if (!before || !after) return false;
  const known = new Set(before.items.map(({ key }) => key));
  return after.items.some((row) => !known.has(row.key) && lockedOffByProfile(row));
}

/** What the user reads after asking for `value` for the extension shown as `name`. */
export function extensionNotice(
  { outcome, receipt }: ExtensionReport,
  value: ExtensionOverride,
  name: string,
  /** `reread`: the state shown now was read after the change. `toolsLocked`: see `bringsLockedTools`. */
  { reread, toolsLocked }: { reread: boolean; toolsLocked: boolean }
): ControlsNotice {
  const values = { name };
  switch (outcome.status) {
    case 'success':
      return toolsLocked
        ? { tone: 'warning', key: 'extensionToolsLocked', values }
        : { tone: 'success', key: APPLIED[value], values };
    case 'unknown':
      if (receipt === 'pending') return { tone: 'warning', key: 'extensionStillApplying', values };
      return reread
        ? { tone: 'warning', key: 'outcomeUnknown' }
        : { tone: 'warning', key: 'extensionOutcomeUnread', values };
    case 'detached':
      return { tone: 'info', key: 'openFirst' };
    case 'stale':
      return { tone: 'warning', key: reread ? 'stale' : 'notSent' };
    case 'unauthenticated':
      return { tone: 'warning', key: 'signIn' };
    case 'unsupported':
      return { tone: 'warning', key: 'updateRequired' };
    default:
  }
  switch (outcome.reason) {
    case 'busy':
      return { tone: 'warning', key: outcome.cause === 'children-running' ? 'extensionAgentsRunning' : 'busy' };
    case 'EXT_UNAVAILABLE':
    case 'EXT_RATE_LIMITED':
      return { tone: 'warning', key: 'notSent' };
    case 'profile-changed':
      return { tone: 'warning', key: 'extensionProfileChanged', values };
    case 'extension-unavailable':
      return { tone: 'warning', key: 'extensionNotAvailable', values };
    case 'consent-required': {
      const cause = outcome.cause as keyof typeof NOT_APPROVED;
      return { tone: cause === 'unanswered' ? 'warning' : 'info', key: NOT_APPROVED[cause], values };
    }
    case 'apply-failed': {
      const failure = outcome.extension;
      if (failure?.recovered !== true) return { tone: 'error', key: AGENT_STOPPED };
      if (failure.code === 'cancelled') return { tone: 'info', key: 'extensionCancelled', values };
      return { tone: 'error', key: 'extensionNotLoaded', values: { name, code: failure.code } };
    }
    default:
      return { tone: 'error', key: 'extensionFailed', values };
  }
}
