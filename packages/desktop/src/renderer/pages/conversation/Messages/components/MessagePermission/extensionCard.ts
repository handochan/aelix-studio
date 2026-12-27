/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TFunction } from 'i18next';

const KEY = 'conversation.aelixControls';
const LINES = [
  /^Extension: "([a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255})"$/,
  /^Setting: (inherit|on|off) → (inherit|on|off)\.$/,
  /^Loaded: .+\.$/,
  /^App default: (?:(on|off) \(unchanged\)|none, not installed)\.$/,
];

/**
 * The approval card of an extension change, in the user's language. ACP writes the change as fixed lines
 * (`set-off` and the others in studio-7-extension-overrides-v1.json). Any other text is shown as it came.
 */
export function extensionCardDescription(t: TFunction, description: string): string {
  const lines = description.split('\n');
  const [extension, setting, loaded, appDefault] = LINES.map((line, index) => line.exec(lines[index] ?? ''));
  if (!extension || !setting || !loaded || !appDefault) return description;
  const value = (state: string) => t(state === 'on' ? `${KEY}.row.on` : `${KEY}.row.off`);
  const label = (choice: string) => {
    if (choice !== 'inherit') return value(choice);
    return appDefault[1]
      ? t(`${KEY}.extensions.inherit`, { value: value(appDefault[1]) })
      : t(`${KEY}.extensions.inheritUnknown`);
  };
  return [
    t(`${KEY}.manualApproval.extension.change`, {
      extension: extension[1],
      before: label(setting[1]),
      after: label(setting[2]),
    }),
    t(`${KEY}.manualApproval.extension.effect`),
  ].join('\n');
}
