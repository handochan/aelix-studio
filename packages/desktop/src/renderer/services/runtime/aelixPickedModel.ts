/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { onUserChange } from '@/renderer/hooks/context/AuthContext';

/**
 * The model that the user picked by hand in Settings → Model. It counts like a pick on the start page: it is not
 * stored, and it ends with the next visit of that page or with a conversation that is started in the settings.
 */
let picked: string | undefined;

onUserChange(() => {
  picked = undefined;
});

/** Keeps what the form shows now. Without a pick by hand nothing is kept. */
export function keepPickedModel(modelId?: string): void {
  picked = modelId;
}

/** Takes the pick, if it can be used here. A model without a sign-in is not offered. */
export function takePickedModel(offered: readonly { id: string }[] = []): string | undefined {
  const modelId = picked;
  if (!modelId || !offered.some(({ id }) => id === modelId)) return undefined;
  picked = undefined;
  return modelId;
}
