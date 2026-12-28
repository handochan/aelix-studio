/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Settings UI for native Aelix resources: global profile discovery and the tool, skill and
 * MCP defaults that the Aelix CLI also reads. Data comes from the NativeResources client.
 */
export { default as AelixDefaultsPanel } from './AelixDefaultsPanel';
export { default as AelixProfiles } from './AelixProfiles';
export { default as AelixProfilePreview } from './AelixProfiles/ProfilePreview';
export { resetRecoveryForRuntimeChange } from './recoveryStore';
