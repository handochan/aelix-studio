/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { requestStudioExtensions } from '@/renderer/pages/settings/ToolsSettings/AgentExtensions/client';
import type { ExtensionListing } from '@aionui/web-host';
import { useEffect, useMemo, useState } from 'react';

export type InstalledExtensions = {
  /** The installed set a newly started agent would use. */
  generation: string | null;
  /** By the ID that the conversation's agent uses. */
  byId: ReadonlyMap<string, { name: string; defaultEnabled: boolean }>;
};

/**
 * What the app has installed now, read each time the panel opens. A running agent keeps the set and the
 * defaults it was started with, so this can be newer than what it reports. Undefined while it is not known,
 * for example for a WebUI user who may not manage extensions.
 */
export function useInstalledExtensions(): InstalledExtensions | undefined {
  const [listing, setListing] = useState<ExtensionListing>();
  useEffect(() => {
    let open = true;
    void requestStudioExtensions({ action: 'list' }).then((reply) => {
      if (open && reply.ok) setListing(reply.data as ExtensionListing);
    });
    return () => {
      open = false;
    };
  }, []);

  return useMemo(() => {
    if (!listing) return undefined;
    const byId = new Map<string, { name: string; defaultEnabled: boolean }>();
    for (const { managedId, name, defaultEnabled } of listing.extensions) {
      if (managedId === undefined) continue;
      // One pack can list several entry points. They share an ID and a default.
      const known = byId.get(managedId);
      byId.set(managedId, {
        name: known ? `${known.name}, ${name}` : name,
        defaultEnabled: defaultEnabled ?? true,
      });
    }
    return { generation: listing.current, byId };
  }, [listing]);
}
