/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { extensionNotice } from '@/renderer/pages/conversation/runtime/AelixExtensions/notice';
import en from '@/renderer/services/i18n/locales/en-US/conversation.json';
import type { ResourceFailure } from '@/renderer/services/runtime/NativeResources';

const texts = en.aelixControls.notice as Record<string, string>;
const failure = (status: ResourceFailure['status']): ResourceFailure => ({
  status,
  reason: 'x',
  action: 'refresh',
  retryWrite: false,
});
const read = { reread: true, toolsLocked: false };
const tell = (
  status: ResourceFailure['status'],
  context: Partial<typeof read> = {},
  receipt?: 'pending' | 'unknown'
) => {
  const { tone, key } = extensionNotice({ outcome: failure(status), receipt }, 'off', 'Notes', { ...read, ...context });
  return [tone, texts[key]];
};

describe('extensionNotice', () => {
  it.each([
    ['unknown', 'warning', 'The result is unknown. The current state was read again; choose again if needed.'],
    ['stale', 'warning', 'The conversation reconnected. The current state was read again.'],
    ['detached', 'info', 'Use this after the conversation is open.'],
    ['unsupported', 'warning', 'This needs an Aelix update.'],
    ['unauthenticated', 'warning', 'Sign in again, then try again.'],
  ] as const)('never reports %s as a result', (status, tone, text) => {
    expect(tell(status)).toEqual([tone, text]);
  });

  it('says that the state was read again only if it was', () => {
    expect(tell('unknown', { reread: false })[1]).toContain('the current setting could not be read');
    expect(tell('stale', { reread: false })[1]).toContain('The change was not sent to Aelix');
  });

  it('says that a change still runs, whatever was read meanwhile', () => {
    for (const reread of [true, false]) {
      expect(tell('unknown', { reread }, 'pending')[1]).toContain('The change to {{name}} is still running.');
    }
  });
});
