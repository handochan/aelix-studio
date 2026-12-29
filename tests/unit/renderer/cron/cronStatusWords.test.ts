/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import ja from '@/renderer/services/i18n/locales/ja-JP/cron.json';
import ko from '@/renderer/services/i18n/locales/ko-KR/cron.json';
import zhCN from '@/renderer/services/i18n/locales/zh-CN/cron.json';
import zhTW from '@/renderer/services/i18n/locales/zh-TW/cron.json';

describe('the word for a task that is switched on', () => {
  // The mark is on every task that is not paused, also while nothing runs.
  it.each([
    ['ko-KR', ko, '켜짐'],
    ['ja-JP', ja, '有効'],
    ['zh-CN', zhCN, '已启用'],
    ['zh-TW', zhTW, '已啟用'],
  ])('does not say in %s that it is running', (_language, { status }, word) => {
    expect(status.active).toBe(word);
  });
});
