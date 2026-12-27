/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TFunction } from 'i18next';
import { KEY } from '../AelixSessionControls/labels';
import type { AelixSessionControls } from '../AelixSessionControls/useAelixSessionControls';

export { default as ExtensionsPanel } from './ExtensionsPanel';

/**
 * Offered once this conversation's agent reports installed extensions, and kept while its panel is open.
 * An agent without an installed set is never asked, so it has neither rows nor a failure.
 */
export function offersExtensions({ panel, extensions, extensionsFailure }: AelixSessionControls): boolean {
  return panel === 'extensions' || extensionsFailure !== undefined || Boolean(extensions?.extensions.length);
}

/** Short state for the pill and the mobile sheet row: how many extensions this conversation sets itself. */
export function extensionsSummary(t: TFunction, { extensions, extensionsFailure }: AelixSessionControls): string {
  if (extensionsFailure) return t(`${KEY}.summary.readFailed`);
  if (!extensions) return t(`${KEY}.summary.checking`);
  const count = extensions.extensions.filter((row) => row.override !== 'inherit').length;
  return count === 0 ? t(`${KEY}.extensions.followsApp`) : t(`${KEY}.extensions.count`, { count });
}
