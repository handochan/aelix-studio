/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { boolean, code, list, nullable, oneOf, record, requireValid, token } from '../parse';
import { invalidReply, success } from '../recovery';
import type { ResourceFailure, ResourceResult, SessionSource } from '../types';

/** `inherit` follows the app default. The other two are this conversation's own choice. */
export type ExtensionOverride = 'inherit' | 'on' | 'off';
export type ExtensionState = 'active' | 'deferred' | 'disabled' | 'unavailable' | 'error';

export type SessionExtension = {
  extensionId: string;
  /** The app default this conversation's agent was started with. Null when it has no such extension. */
  defaultEnabled: boolean | null;
  override: ExtensionOverride;
  desiredEnabled: boolean;
  state: ExtensionState;
  reason: string | null;
};
export type SessionExtensions = SessionSource & {
  /** The installed set this conversation's agent was started with. */
  generation: string;
  extensions: readonly SessionExtension[];
};
export type ExtensionApplied = { accepted: true; generation: string; extension: SessionExtension | null };
/** Why a restart did not apply a change, and what the conversation has now. */
export type ExtensionChangeFailure = {
  code: string;
  /** The saved override, whatever ended the restart. */
  override: ExtensionOverride;
  /** The previous extensions run again. Otherwise the conversation has no running agent session. */
  recovered: boolean;
  failedExtensionId: string | null;
};

const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/;
/** The relay's largest page. A list of installed extensions rarely needs a second one. */
const PAGE = 100;
/** Upper bound on continuation reads, so a misbehaving cursor chain cannot spin. */
const PAGE_READS = 25;
const READ_REFUSALS = ['unreadable', 'cursor-stale', 'result-too-large'] as const;
const WRITE_REFUSALS = [
  'busy',
  'dedup-capacity',
  'extension-unavailable',
  'profile-changed',
  'consent-required',
  'apply-failed',
] as const;

export function extensionId(value: unknown): string {
  const id = token(value);
  requireValid(ID.test(id));
  return id;
}

export function extensionOverride(value: unknown): ExtensionOverride {
  return oneOf(value, 'inherit', 'on', 'off');
}

function extensionRow(value: unknown): SessionExtension {
  const row = record(value);
  const defaultEnabled = nullable(row.defaultEnabled, boolean);
  const override = extensionOverride(row.override);
  const desiredEnabled = boolean(row.desiredEnabled);
  const state = oneOf(row.state, 'active', 'deferred', 'disabled', 'unavailable', 'error');
  // The control explains a row from these fields, so they have to agree.
  requireValid((state === 'unavailable') === (defaultEnabled === null));
  requireValid(
    desiredEnabled === (defaultEnabled !== null && (override === 'inherit' ? defaultEnabled : override === 'on'))
  );
  return {
    extensionId: extensionId(row.extensionId),
    defaultEnabled,
    override,
    desiredEnabled,
    state,
    reason: nullable(row.reason, code),
  };
}

export type ExtensionPage = {
  generation: string;
  extensions: readonly SessionExtension[];
  nextCursor: string | null;
};

export function extensionPage(value: unknown): ExtensionPage {
  const page = record(value);
  return {
    generation: extensionId(page.generation),
    extensions: list(page.extensions, extensionRow),
    nextCursor: nullable(page.nextCursor, token),
  };
}

/** Read every page of one snapshot. Rows arrive sorted by ID, so a repeated or moved row is a bad reply. */
export async function readExtensions(
  source: SessionSource,
  fetchPage: (page: { limit: number } | { cursor: string }) => Promise<ResourceResult<ExtensionPage>>
): Promise<ResourceResult<SessionExtensions>> {
  const extensions: SessionExtension[] = [];
  let generation: string | undefined;
  let input: { limit: number } | { cursor: string } = { limit: PAGE };
  for (let read = 0; read < PAGE_READS; read++) {
    // oxlint-disable-next-line no-await-in-loop -- each continuation needs the previous page's cursor
    const page = await fetchPage(input);
    if (page.status !== 'success') return page;
    if (generation !== undefined && page.data.generation !== generation) return invalidReply(false);
    generation = page.data.generation;
    for (const extension of page.data.extensions) {
      const previous = extensions.at(-1);
      if (previous && previous.extensionId >= extension.extensionId) return invalidReply(false);
      extensions.push(extension);
    }
    if (page.data.nextCursor === null) return success(Object.freeze({ ...source, generation, extensions }));
    input = { cursor: page.data.nextCursor };
  }
  return invalidReply(false);
}

export function extensionApplied(value: unknown, id: string, wanted: ExtensionOverride): ExtensionApplied {
  const reply = record(value);
  requireValid(reply.accepted === true);
  const extension = nullable(reply.extension, extensionRow);
  // Clearing the choice for an extension that is not installed leaves no row.
  requireValid(extension ? extension.extensionId === id && extension.override === wanted : wanted === 'inherit');
  return { accepted: true, generation: extensionId(reply.generation), extension };
}

export function extensionRefusal(value: unknown, writing: boolean): ResourceFailure {
  const reply = record(value);
  requireValid(reply.accepted === false);
  const reason = writing ? oneOf(reply.reason, ...WRITE_REFUSALS) : oneOf(reply.reason, ...READ_REFUSALS);
  const refusal: ResourceFailure = { status: 'refused', reason, action: 'refresh', retryWrite: false };
  switch (reason) {
    case 'cursor-stale':
      return { ...refusal, status: 'stale' };
    case 'busy':
      return {
        ...refusal,
        action: 'wait-idle',
        ...(reply.detail === 'children-running' ? { cause: 'children-running' } : {}),
      };
    case 'consent-required':
      return { ...refusal, cause: oneOf(reply.cause, 'declined', 'cancelled', 'unanswered') };
    case 'apply-failed':
      return {
        ...refusal,
        extension: {
          code: code(reply.code),
          override: extensionOverride(reply.override),
          recovered: boolean(reply.recovered),
          failedExtensionId: nullable(reply.failedExtensionId, extensionId),
        },
      };
    default:
      return refusal;
  }
}
