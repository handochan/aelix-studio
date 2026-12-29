/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { BUILTIN_BROWSER_MCP_NAME } from '@/common/config/constants';
import type { IMcpServer } from '@/common/config/storage';

/**
 * The ids of the servers that an assistant cannot use. Aelix cannot use the built-in browser server yet: the server
 * finds the browser through the environment of the app, which Aelix does not pass on.
 */
export const unusableMcpServerIds = (
  servers: readonly Pick<IMcpServer, 'id' | 'name' | 'builtin'>[],
  onAelix: boolean
): string[] =>
  onAelix
    ? servers.filter(({ name, builtin }) => builtin === true && name === BUILTIN_BROWSER_MCP_NAME).map(({ id }) => id)
    : [];
