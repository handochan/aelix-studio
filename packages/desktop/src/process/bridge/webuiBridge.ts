/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * Desktop IPC bridge for WebUI lifecycle (start/stop/getStatus).
 *
 * WebUI credential operations (change-password / change-username / reset-password /
 * generate-qr-token) are NOT handled here — those are HTTP routes on aioncore's
 * local-only /api/webui/*, called directly by the renderer via ipcBridge HTTP.
 *
 * This bridge owns only the lifecycle + status snapshot, because spawning a
 * WebUI instance requires Electron's app.* / Node child_process — aioncore
 * has no way to start a WebUI wrapper around itself.
 */

import { ipcBridge } from '@/common';
import {
  fetchAdminUsername,
  forgetInitialPassword,
  getDesktopWebUIStatus,
  startDesktopWebUI,
  stopDesktopWebUI,
} from '@process/utils/webuiConfig';

export function initWebuiBridge(): void {
  ipcBridge.webui.getStatus.provider(async () => {
    // The name comes first: the snapshot must not be older than a change announced while the host was asked.
    const adminUsername = await fetchAdminUsername();
    return { ...(await getDesktopWebUIStatus()), adminUsername };
  });

  ipcBridge.webui.start.provider(async (params) => {
    try {
      return await startDesktopWebUI({ port: params?.port, allowRemote: params?.allowRemote });
    } catch (error) {
      // A rejected provider never answers its caller: say that the WebUI did not open.
      console.error('[WebUI] Failed to start:', error);
      return null;
    }
  });

  ipcBridge.webui.stop.provider(() => stopDesktopWebUI());

  ipcBridge.webui.passwordChanged.provider(() => forgetInitialPassword());
}
