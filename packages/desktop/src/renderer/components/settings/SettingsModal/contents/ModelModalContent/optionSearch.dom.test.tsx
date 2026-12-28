/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { Select } from '@arco-design/web-react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { matchesOption } from './optionSearch';

/** The names that native gives them, as the page lists them. */
const PROVIDERS: [string, string][] = [
  ['anthropic', 'Anthropic (Claude Pro/Max)'],
  ['deepseek', 'Deepseek'],
  ['github-copilot', 'GitHub Copilot'],
  ['google', 'Google'],
  ['kimi-coding', 'Kimi-Coding'],
  ['moonshotai', 'Moonshotai'],
  ['openai', 'OpenAI'],
  ['openai-codex', 'ChatGPT Plus/Pro (Codex Subscription)'],
  ['xai', 'Xai'],
  ['zai', 'Zai'],
];
const MODELS: [string, string][] = [
  ['claude-opus-4-1-20250805', 'Claude Opus 4.1'],
  ['claude-opus-4-7', 'Claude Opus 4.7'],
  ['gpt-5.1', 'GPT-5.1'],
];

/** What the list shows after typing. */
const found = (list: [string, string][], typed: string): (string | null)[] => {
  render(
    <Select
      aria-label='list'
      showSearch
      filterOption={matchesOption}
      options={list.map(([value, label]) => ({ value, label }))}
    />
  );
  fireEvent.click(screen.getByLabelText('list'));
  fireEvent.change(document.querySelector('.arco-select input')!, { target: { value: typed } });
  return screen.queryAllByRole('option').map((option) => option.textContent);
};

describe('searching the lists of the provider form', () => {
  afterEach(cleanup);

  it.each([
    ['claude', ['Anthropic (Claude Pro/Max)']],
    ['클로드', ['Anthropic (Claude Pro/Max)']],
    ['chatgpt', ['OpenAI', 'ChatGPT Plus/Pro (Codex Subscription)']],
    ['챗GPT', ['OpenAI', 'ChatGPT Plus/Pro (Codex Subscription)']],
    ['Gemini', ['Google']],
    ['grok', ['Xai']],
    ['copilot', ['GitHub Copilot']],
    ['kimi', ['Kimi-Coding', 'Moonshotai']],
    ['glm', ['Zai']],
    ['openai-codex', ['ChatGPT Plus/Pro (Codex Subscription)']],
    ['anthropic', ['Anthropic (Claude Pro/Max)']],
    ['nothing like that', []],
  ])('finds the providers for "%s"', (typed, names) => {
    expect(found(PROVIDERS, typed)).toEqual(names);
  });

  it.each([
    ['Opus 4.7', ['Claude Opus 4.7']],
    ['opus-4-7', ['Claude Opus 4.7']],
    ['4.1 opus', ['Claude Opus 4.1']],
    ['gpt5', ['GPT-5.1']],
    ['opus', ['Claude Opus 4.1', 'Claude Opus 4.7']],
    ['  ', ['Claude Opus 4.1', 'Claude Opus 4.7', 'GPT-5.1']],
  ])('finds the models for "%s"', (typed, names) => {
    expect(found(MODELS, typed)).toEqual(names);
  });
});
