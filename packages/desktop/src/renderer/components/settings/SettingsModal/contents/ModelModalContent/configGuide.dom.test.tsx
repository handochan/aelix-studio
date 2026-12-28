/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { IProvider } from '@/common/config/storage';

const mocks = vi.hoisted(() => ({ language: 'en-US', openExternalUrl: vi.fn(() => Promise.resolve()) }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: mocks.language } }),
}));
vi.mock('./NativeProviders', () => ({ default: (): null => null }));
vi.mock('@/common', () => ({ ipcBridge: { mode: {} } }));
vi.mock('@/renderer/utils/platform', async (original) => ({
  ...(await original<typeof import('@/renderer/utils/platform')>()),
  openExternalUrl: mocks.openExternalUrl,
}));
vi.mock('@/renderer/hooks/agent/useModelProviderList', () => ({
  useProvidersQuery: () => ({ data: [] as IProvider[], mutate: vi.fn() }),
}));
vi.mock('../../settingsViewContext', () => ({ useSettingsViewMode: () => 'modal' }));
vi.mock('@/renderer/hooks/system/useDeepLink', () => ({ consumePendingDeepLink: (): null => null }));
vi.mock('@/renderer/components/base/AionModal', () => ({ default: (): null => null }));
vi.mock('@/renderer/components/base/TalkToButlerButton', () => ({ default: (): null => null }));

import ModelModalContent from './index';

const guides = 'https://github.com/handochan/aelix-studio/blob/main/docs/guides/studio';

describe('the guide link on the model page', () => {
  it.each([
    ['en-US', `${guides}/install.md#5-start-your-first-conversation`, '## 5. Start your first conversation'],
    ['ko-KR', `${guides}/install.ko-KR.md#5-첫-대화-시작`, '## 5. 첫 대화 시작'],
    ['ja-JP', `${guides}/install.md#5-start-your-first-conversation`, '## 5. Start your first conversation'],
  ])('opens the steps of our own install guide for %s', (language, url, heading) => {
    mocks.language = language;
    mocks.openExternalUrl.mockClear();
    render(<ModelModalContent />);
    const link = screen.getByRole('link', { name: 'settings.configGuide' });
    fireEvent.click(link);

    expect(decodeURI((link as HTMLAnchorElement).href)).toBe(url);
    expect(mocks.openExternalUrl).toHaveBeenCalledExactlyOnceWith(encodeURI(url));
    // The guide still has the heading that the address points to.
    const file = url.slice(url.lastIndexOf('/') + 1, url.indexOf('#'));
    expect(readFileSync(`docs/guides/studio/${file}`, 'utf8').split('\n')).toContain(heading);
  });
});
