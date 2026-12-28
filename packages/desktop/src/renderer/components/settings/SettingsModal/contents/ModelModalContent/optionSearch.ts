/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactElement } from 'react';

/** What people call a provider that the list shows under another name, by the id that Aelix gives it. */
const EVERYDAY_NAMES: Record<string, string> = {
  anthropic: 'claude 클로드 앤트로픽',
  deepseek: '딥시크',
  'github-copilot': '코파일럿',
  google: 'gemini 제미나이 구글',
  'google-vertex': 'gemini 제미나이 구글',
  'kimi-coding': '키미',
  moonshotai: 'kimi 키미',
  'moonshotai-cn': 'kimi 키미',
  openai: 'chatgpt gpt 챗gpt 챗지피티 오픈ai',
  'openai-codex': 'gpt 챗gpt 챗지피티 코덱스',
  xai: 'grok 그록',
  zai: 'glm',
  'zai-coding-cn': 'glm',
};

const withoutGaps = (text: string): string => text.replace(/[\s_-]+/g, '');

/**
 * Whether a typed text finds a provider or model in its list: by the name that is shown, by its id or by an
 * everyday name. Every typed word has to occur, or all of them without the gaps ("gpt5" finds "GPT-5").
 */
export function matchesOption(typed: string, option: ReactElement): boolean {
  const { value, children } = option.props as { value?: unknown; children?: unknown };
  const text = `${String(children)} ${String(value)} ${EVERYDAY_NAMES[String(value)] ?? ''}`.toLowerCase();
  const wanted = typed.trim().toLowerCase();
  return wanted.split(/\s+/).every((word) => text.includes(word)) || withoutGaps(text).includes(withoutGaps(wanted));
}
