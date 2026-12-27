/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExtensionApplied, ExtensionOverride, ResourceResult } from '@/renderer/services/runtime/NativeResources';
import type { ControlsNotice } from '../AelixSessionControls/useAelixSessionControls';

const APPLIED = { inherit: 'extensionInherited', on: 'extensionOn', off: 'extensionOff' } as const;
const NOT_APPROVED = {
  declined: 'extensionDeclined',
  cancelled: 'extensionCancelled',
  unanswered: 'extensionUnanswered',
} as const;

/** What the user reads after asking for `value` for the extension shown as `name`. */
export function extensionNotice(
  outcome: ResourceResult<ExtensionApplied>,
  name: string,
  value: ExtensionOverride
): ControlsNotice {
  const values = { name };
  switch (outcome.status) {
    case 'success':
      return { tone: 'success', key: APPLIED[value], values };
    case 'unknown':
      return { tone: 'warning', key: 'outcomeUnknown' };
    case 'detached':
      return { tone: 'info', key: 'openFirst' };
    case 'stale':
      return { tone: 'warning', key: 'stale' };
    case 'unauthenticated':
      return { tone: 'warning', key: 'signIn' };
    case 'unsupported':
      return { tone: 'warning', key: 'updateRequired' };
    default:
  }
  switch (outcome.reason) {
    case 'busy':
      return { tone: 'warning', key: outcome.cause === 'children-running' ? 'extensionAgentsRunning' : 'busy' };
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

/** The change and its recovery both failed, so the conversation has no agent session until it reconnects. */
export const AGENT_STOPPED = 'extensionAgentStopped';
