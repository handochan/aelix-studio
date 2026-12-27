/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExtensionOperation, TerminalChangeResult, TerminalProcess } from '@aionui/web-host';

/**
 * Every code the helper or its channel answers, mapped to the screen's own text. The helper's
 * `detail` is plain English for logs and support; the screen shows the text for the code. Only
 * where the detail holds no sentence but the package in question is it shown too, folded away
 * (`detailNamesPackage`).
 */
const CODES = [
  // Import refusals.
  'NOT_A_WHEEL',
  'INVALID_WHEEL',
  'DIRECT_REFERENCE',
  'NOT_AN_EXTENSION',
  'STARTUP_CODE',
  'BUNDLE_OVERLAP',
  'BUNDLE_VERSION_CONFLICT',
  // Helper failures.
  'INSTALLER_FAILED',
  'INSTALLER_NOT_RUN',
  'GENERATION_MODIFIED',
  'UNSAFE_ROOT',
  'AMBIGUOUS_NAME',
  'UNSUPPORTED_PLATFORM',
  'REQUEST_MISMATCH',
  'LOAD_ERROR',
  'MANAGED_EXTENSION_INVALID',
  'VERIFICATION_FAILED',
  'NO_CHANGE',
  'NOT_INSTALLED',
  'NOTHING_TO_ROLL_BACK',
  'ONLINE_INSTALL_DISABLED',
  'SETTINGS_UNREADABLE',
  'INVALID_PROXY',
  'PROXY_CREDENTIALS_REQUIRED',
  'PROXY_CREDENTIALS_NOT_STORED',
  'PROXY_CREDENTIALS_REJECTED',
  'PROXY_CHANGED',
  'GIT_FETCH_FAILED',
  'SUBDIRECTORY_INVALID',
  'CHECKOUT_COPY_REFUSED',
  'PRIVATE_GIT_INLINE_SECRET',
  'PRIVATE_GIT_DEPENDENCY',
  'BUNDLE_CHANGED',
  'BUSY',
  'CONFLICT',
  'CANCELLED',
  'TIMEOUT',
  'RUNTIME_UNAVAILABLE',
  'INVALID_INPUT',
  'UNSUPPORTED',
  'NOT_FOUND',
  'INTERNAL',
  // The upgrade.
  'UPGRADE_UNAVAILABLE',
  'UPGRADE_SOURCE_MISMATCH',
  'SHARED_DISTRIBUTION_FILES',
  'UPGRADE_RESPONSE_TOO_LARGE',
  'PINNED',
  'PIN_UNKNOWN',
  // Terminal CLI changes (Studio #165).
  'CONFIRMATION_REQUIRED',
  'TERMINAL_ENVIRONMENT_UNAVAILABLE',
  'TERMINAL_STILL_RUNNING',
  'TERMINAL_PACKAGE_CHANGED',
  'TERMINAL_GIT_SUBDIRECTORY',
  'TERMINAL_PRIVATE_GIT',
  'SELECTIONS_UNSUPPORTED',
  'SELECTIONS_NOT_ANSWERED',
  'SELECTION_REFUSED',
  'SELECTION_NOT_CONFIRMED',
  // The screen's own: the lock the user was asked about is not the one that holds the environment now.
  'TERMINAL_LOCK_CHANGED',
  // The channel's own answers.
  'FORBIDDEN',
  'UNAUTHENTICATED',
  'FRAME_LIMIT',
  'UNAVAILABLE',
  'CONNECTION_LOST',
  'INSECURE_TRANSPORT',
] as const;

const KNOWN = new Set<string>(CODES);

/** The i18n key of the text for a code; a code the screen does not know reads as unexpected. */
export function failureKey(code: string | undefined): string {
  return `settings.agentExtensions.errors.${code && KNOWN.has(code) ? code : 'UNKNOWN'}`;
}

/** Refusals over a dependency: their text says "a package", and only the detail says which one. */
const NAMES_PACKAGE = new Set<string>([
  'DIRECT_REFERENCE',
  'PRIVATE_GIT_DEPENDENCY',
] satisfies (typeof CODES)[number][]);

/**
 * Whether the screen shows the helper's `detail` of a failure: the user has to know the package,
 * and there is nothing to translate, since these details are names, files and addresses.
 */
export const detailNamesPackage = (code: string | undefined): boolean => code !== undefined && NAMES_PACKAGE.has(code);

/** For tests: every code that has its own text. */
export const KNOWN_CODES: readonly string[] = CODES;

/**
 * The codes whose text above speaks of Studio's own runtime, where a change that fails leaves
 * nothing. In the user's terminal CLI (Studio #165) what a change did before it failed is
 * there, and what overlaps, or has another version, is `aelix` itself: these have a text of
 * their own there.
 */
const TERMINAL_CODES = new Set([
  'AMBIGUOUS_NAME',
  'BUNDLE_OVERLAP',
  'BUNDLE_VERSION_CONFLICT',
  'INVALID_INPUT',
  'INSTALLER_NOT_RUN',
  'REQUEST_MISMATCH',
  'SHARED_DISTRIBUTION_FILES',
]);

/** The key of a terminal change's text, in place of the general one, by code and by action. */
function terminalText({ action, code, detail, terminal }: ExtensionOperation): string | undefined {
  if (!code) return undefined;
  if (TERMINAL_CODES.has(code)) return code;
  // Refused before the install, startup code is told as for Studio; found after it, it is there.
  if (code === 'STARTUP_CODE') return terminal ? code : undefined;
  // Reading the state saves nothing: only that the answer cannot be relied on.
  if (code === 'SELECTION_NOT_CONFIRMED') return action === 'terminal_state' ? 'STATE_NOT_CONFIRMED' : undefined;
  // The helper says so with a reason; without one it no longer knows the change (`useOperation`).
  if (code === 'NOT_FOUND') return action === 'terminal_set_enabled' && detail ? 'EXTENSION_GONE' : undefined;
  return undefined;
}

/** For tests: every text only a terminal change has. */
export const TERMINAL_TEXTS: readonly string[] = [
  ...TERMINAL_CODES,
  'STARTUP_CODE',
  'STATE_NOT_CONFIRMED',
  'EXTENSION_GONE',
];

/**
 * Whether something of a terminal change that ended well still needs a look: aelix did not load
 * what was installed as it should (exit code 3), it no longer starts, or something could not be
 * established. Such a change is not told as a success.
 */
export const needsChecking = (result: TerminalChangeResult | undefined): boolean =>
  result?.exitCode === 3 || result?.cliStarts === false || (result?.unverified?.length ?? 0) > 0;

/** Processes as a text names them: `python (1234)`; `unnamed` for those that show no name. */
export const processNames = (processes: TerminalProcess[] | undefined, unnamed: string): string =>
  processes?.length ? processes.map(({ pid, name }) => `${name || unnamed} (${pid})`).join(', ') : unnamed;

/** The i18n key of the text for a change that failed. */
export function operationFailureKey(operation: ExtensionOperation): string {
  const terminal = operation.action.startsWith('terminal_') ? terminalText(operation) : undefined;
  return terminal ? `settings.agentExtensions.terminal.errors.${terminal}` : failureKey(operation.code);
}
