/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { isRecord } from '@/renderer/services/runtime/RunningInput/transport';

export function studioManualIntent(value: string) {
  if (value === 'allow-once') return 'allow-once';
  if (value === 'reject-once') return 'reject-once';
  return undefined;
}

export type PermissionIntent = 'allow-once' | 'allow-always' | 'reject-once' | 'reject-always' | 'neutral';

export type PermissionOperationKind = 'execute' | 'edit' | 'read' | 'fetch' | 'tool';

export type PermissionPanelOption = {
  id: string;
  value: string;
  label: string;
  intent: PermissionIntent;
  testId: string;
  disabled?: boolean;
};

export const classifyLegacyPermission = (value: string): PermissionIntent => {
  switch (value) {
    case 'proceed_once':
    case 'allow_once':
      return 'allow-once';
    case 'proceed_always':
    case 'proceed_always_server':
    case 'proceed_always_tool':
    case 'allow_always':
      return 'allow-always';
    case 'cancel':
    case 'deny':
    case 'reject_once':
      return 'reject-once';
    case 'reject_always':
      return 'reject-always';
    default:
      return 'neutral';
  }
};

export const classifyAcpPermission = (kind: string): PermissionIntent => {
  switch (kind) {
    case 'allow_once':
      return 'allow-once';
    case 'allow_always':
      return 'allow-always';
    case 'reject_once':
      return 'reject-once';
    case 'reject_always':
      return 'reject-always';
    default:
      return 'neutral';
  }
};

export const normalizePermissionOperationKind = (kind?: string): PermissionOperationKind => {
  switch (kind) {
    case 'exec':
    case 'execute':
      return 'execute';
    case 'edit':
      return 'edit';
    case 'info':
    case 'read':
      return 'read';
    case 'fetch':
      return 'fetch';
    default:
      return 'tool';
  }
};

/** The answers that all agents know, with the plain words that they use for them. */
const KNOWN_ANSWERS = {
  allow_once: { key: 'acp.subagents.approval.options.allowOnce', words: /^(allow|allow once)$/i },
  allow_always: { key: 'codex.permissions.allow_always', words: /^(always allow|allow always)$/i },
  reject_once: { key: 'acp.subagents.approval.options.reject', words: /^(reject|reject once|deny)$/i },
  reject_always: { key: 'codex.permissions.reject_always', words: /^(always reject|reject always|always deny)$/i },
} as const;

/**
 * The text for an answer of a known kind. Words that say more than the kind stay as they are: "Yes, and auto-accept
 * edits" is also an `allow_always`. The Host's list has no kinds, so there the ID of the option has to be one.
 */
export const answerKey = (kind: string, words: string | undefined) => {
  const known = KNOWN_ANSWERS[kind.replace('-', '_') as keyof typeof KNOWN_ANSWERS];
  return known && words && known.words.test(words.trim()) ? known.key : undefined;
};

/** What a tool call wants to do, in full: its command, or all of its input. An agent can also send a plain text. */
export const requestDetail = (input: unknown): { detail?: string; detailLabelKey?: string } => {
  if (typeof input === 'string' && input) return { detail: input, detailLabelKey: 'messages.requestDetails' };
  if (!isRecord(input)) return {};
  if (typeof input.command === 'string' && input.command) return { detail: input.command };
  const rest = Object.entries(input).filter(([key]) => key !== 'description');
  if (rest.length === 0) return {};
  return { detail: JSON.stringify(Object.fromEntries(rest), null, 2), detailLabelKey: 'messages.requestDetails' };
};

export const getSafePermissionOptionId = (options: PermissionPanelOption[]): string | null =>
  options.find((option) => option.intent === 'allow-once' && !option.disabled)?.id ?? null;

export const getPermissionOptionsIdentity = (options: PermissionPanelOption[]): string =>
  JSON.stringify(options.map(({ id, value, intent, disabled }) => [id, value, intent, Boolean(disabled)]));
