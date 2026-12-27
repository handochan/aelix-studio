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
  /^Enabled: (?:(?:yes|no) → (?:yes|no)|(?:yes|no) \(unchanged\))\.$/,
  /^App default: (?:(on|off) \(unchanged\)|none, not installed)\.$/,
  /^Permission mode: .+ \(unchanged\)\. Writes need approval: (?:yes|no) \(unchanged\)\.$/,
  /^This takes effect now: the agent of this conversation restarts, and its background commands stop\.$/,
  /^Other conversations keep their setting\.$/,
  /^Change this extension for this conversation\?$/,
];

/**
 * The approval card of an extension change, in the user's language. ACP writes the change as fixed lines
 * (`set-off` and the others in studio-7-extension-overrides-v1.json). The translation takes their place, so it
 * is used only when every line is known. Any other text is shown as it came, with whatever it says will happen.
 */
export function extensionCardDescription(t: TFunction, description: string): string {
  const lines = description.split('\n');
  const known = LINES.map((line, index) => line.exec(lines[index] ?? ''));
  const [extension, setting, , appDefault] = known;
  if (lines.length !== LINES.length || known.includes(null) || !extension || !setting || !appDefault) {
    return description;
  }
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
