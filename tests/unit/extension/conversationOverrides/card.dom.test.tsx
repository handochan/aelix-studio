/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IMessagePermission } from '@/common/chat/chatLib';
import MessagePermission from '@/renderer/pages/conversation/Messages/components/MessagePermission';
import en from '@/renderer/services/i18n/locales/en-US/conversation.json';
import ko from '@/renderer/services/i18n/locales/ko-KR/conversation.json';
import { vector } from './vectors';

const i18n = createInstance();
void i18n.init({
  lng: 'en-US',
  initImmediate: false,
  interpolation: { escapeValue: false },
  resources: { 'en-US': { translation: { conversation: en } }, 'ko-KR': { translation: { conversation: ko } } },
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: i18n.t, i18n }) }));

const confirm = vi.hoisted(() => vi.fn<(params: unknown) => Promise<void>>());
vi.mock('@/common', () => ({ ipcBridge: { conversation: { confirmation: { confirm: { invoke: confirm } } } } }));

type Card = { title: string; description: string[] };
const CARD = vector('set-off').card as Card & { options: { optionId: string; name: string }[] };

/** The host's public projection of ACP's card: `kind` becomes `command_type`, and nothing names the purpose. */
function show(id: string, description = (vector(id).card as Card).description.join('\n')) {
  const message = {
    id: 'm-1',
    msg_id: 'm-1',
    conversation_id: 'c-17',
    type: 'permission',
    content: {
      id: 'studio-manual-1',
      call_id: 'studio-manual-1',
      title: CARD.title,
      description,
      command_type: 'execute',
      options: CARD.options.map(({ optionId, name }) => ({ label: name, value: optionId })),
    },
  } as unknown as IMessagePermission;
  return render(<MessagePermission message={message} />).container.textContent ?? '';
}

beforeEach(async () => {
  confirm.mockReset().mockResolvedValue(undefined);
  await i18n.changeLanguage('en-US');
});

describe('extension change card', () => {
  it.each([
    ['set-off', 'aelix-notes:notes: App default (on) → off'],
    ['set-on', 'aelix-calendar:calendar: App default (off) → on'],
    ['set-inherit', 'aelix-notes:notes: off → App default (on)'],
    ['clear-not-installed', 'aelix-retired:retired: on → App default'],
  ])('names the extension and both choices of %s', (id, change) => {
    const text = show(id);
    expect(text).toContain('Change this extension for this conversation?');
    expect(text).toContain(change);
    expect(text).toContain("Aelix restarts this conversation's agent, and its background commands stop.");
  });

  it("uses the user's language instead of the lines that ACP wrote", async () => {
    await i18n.changeLanguage('ko-KR');
    const text = show('set-off');
    expect(text).toContain('aelix-notes:notes: 앱 기본값(켜짐) → 꺼짐');
    expect(text).toContain('현재 설정 유지');
    expect(text).not.toContain('Setting:');
  });

  it.each([
    ['another setting', 'Setting: inherit → off.', 'Setting: inherit → always.'],
    ['another ID', 'Extension: "aelix-notes:notes"', 'Extension: "aelix notes"'],
    ['a missing line', 'App default: on (unchanged).\n', ''],
    ['another consequence', 'and its background commands stop.', 'and its files are deleted.'],
    ['another permission mode', 'Writes need approval: yes (unchanged).', 'Writes need approval: yes → no.'],
    ['one more line', 'Other conversations keep their setting.', 'Other conversations keep their setting.\nMore.'],
  ])('shows the text as it came when it has %s', (_case, line, other) => {
    const original = CARD.description.join('\n');
    expect(original).toContain(line);
    const changed = original.replace(line, other);
    expect(show('set-off', changed)).toContain(changed);
  });

  it.each([
    ['allow-once', 'Change it'],
    ['reject-once', 'Keep the current setting'],
  ])('answers %s once, only when the user picks it', async (value, label) => {
    show('set-off');
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(label));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ call_id: 'studio-manual-1', data: { value }, always_allow: false })
    );
  });
});
