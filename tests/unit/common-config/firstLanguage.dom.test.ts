/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 *
 * The language of the app in a browser: before the sign-in the browser's own, afterwards the one of Studio. In its own
 * window it is that of the system until one is picked, and the main process is told.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({
  signedIn: false,
  language: undefined as string | undefined,
  answered: Promise.resolve(),
}));
const told = vi.hoisted(() => [] as string[]);

vi.mock('@/common/config/configService', () => ({
  configService: {
    whenReady: async () => {
      await settings.answered;
      if (!settings.signedIn) throw new Error('401');
    },
    get: () => settings.language,
    set: async (_key: string, language: string) => {
      if (!settings.signedIn) throw new Error('401');
      settings.language = language;
    },
  },
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    systemSettings: {
      languageChanged: { on: () => () => {} },
      changeLanguage: { invoke: async () => undefined },
      followWindowLanguage: { invoke: async ({ language }: { language: string }) => void told.push(language) },
    },
  },
}));

/** Open the app in a browser that wants these languages, most wanted first. */
const open = async (languages: string[]) => {
  vi.stubGlobal('navigator', { language: languages[0], languages });
  vi.resetModules();
  const app = await import('@/renderer/services/i18n');
  await app.applySavedLanguage();
  return { ...app, language: () => app.default.language };
};

describe('language of the app in its own window', () => {
  beforeEach(() => {
    settings.signedIn = true;
    settings.language = undefined;
    told.length = 0;
    localStorage.clear();
    vi.stubGlobal('electronAPI', {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is that of the system from the first moment, and the main process is told', async () => {
    let answer = () => {};
    settings.answered = new Promise((resolve) => (answer = resolve));
    vi.stubGlobal('navigator', { language: 'ko', languages: ['ko'] });
    vi.resetModules();
    const app = await import('@/renderer/services/i18n');
    // The Host has not answered yet, and after a failed start it never does.
    expect(app.default.language).toBe('ko-KR');
    expect(told).toEqual(['ko-KR']);

    answer();
    await app.applySavedLanguage();
    expect(app.default.language).toBe('ko-KR');
    expect(told.at(-1)).toBe('ko-KR');
  });

  it('is the picked one after a restart, and the main process is told that one', async () => {
    settings.language = 'en-US';
    const app = await open(['ko']);
    expect(app.language()).toBe('en-US');
    expect(told.at(-1)).toBe('en-US');

    await app.changeLanguage('ja-JP');
    expect(told.at(-1)).toBe('ja-JP');
  });
});

describe('language of the app in a browser', () => {
  beforeEach(() => {
    settings.signedIn = false;
    settings.language = undefined;
    told.length = 0;
    localStorage.clear();
    vi.stubGlobal('electronAPI', undefined);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ['its own language', ['ko-KR', 'en-US'], 'ko-KR'],
    ['a regional form of a language of the app', ['de-AT'], 'de-DE'],
    ['the first language that the app has', ['ca', 'es-MX', 'en'], 'es-ES'],
    ['English where English comes first', ['en-GB', 'ko'], 'en-US'],
    ['English where the app has none of them', ['ca', 'xx'], 'en-US'],
  ])('is before the sign-in %s', async (_case, languages, expected) => {
    expect((await open(languages)).language()).toBe(expected);
  });

  it('becomes the one of Studio with the sign-in, without a reload', async () => {
    const app = await open(['de-DE']);
    expect(app.language()).toBe('de-DE');

    settings.signedIn = true;
    settings.language = 'ko-KR';
    await app.applySavedLanguage();

    expect(app.language()).toBe('ko-KR');
    expect(localStorage.getItem('i18nextLng')).toBe('ko-KR');
    // The tray menu belongs to the computer that Studio runs on.
    expect(told).toEqual([]);
  });

  it.each([
    ['has no language set', undefined],
    ['is in another language', 'ja-JP'],
  ])('is the one picked on the sign-in page, also where Studio %s, and Studio keeps it', async (_case, saved) => {
    const app = await open(['en-US']);
    await expect(app.changeLanguage('ko-KR')).rejects.toThrow('401');
    expect(app.language()).toBe('ko-KR');

    settings.signedIn = true;
    settings.language = saved;
    await app.applySavedLanguage();
    expect(app.language()).toBe('ko-KR');
    expect(settings.language).toBe('ko-KR');

    // The pick counts once: a later change of the setting is not undone by it.
    settings.language = 'de-DE';
    await app.applySavedLanguage();
    expect(app.language()).toBe('de-DE');
  });

  it('stays the one of the browser where Studio has no language set', async () => {
    const app = await open(['ca', 'es-MX']);
    settings.signedIn = true;
    await app.applySavedLanguage();
    expect(app.language()).toBe('es-ES');
  });

  it('is on the next visit the one that was used last', async () => {
    localStorage.setItem('i18nextLng', 'ja-JP');
    expect((await open(['de-DE'])).language()).toBe('ja-JP');
  });
});
