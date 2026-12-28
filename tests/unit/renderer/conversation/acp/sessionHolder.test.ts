/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { BackendHttpError } from '@/common/adapter/httpBridge';
import type { IResponseMessage } from '@/common/adapter/ipcBridge';
import {
  sessionHolderFromError,
  sessionHolderFromStreamMessage,
} from '@/renderer/pages/conversation/platforms/acp/SessionHolder/sessionHolder';
import { classifyCheckFailure } from '@/renderer/pages/conversation/platforms/acp/SessionHolder/checkFailure';

const ensureError = (code: string, details?: unknown) =>
  new BackendHttpError({
    method: 'POST',
    path: '/api/conversations/c1/runtime/ensure',
    status: 502,
    body: { code, error: 'upstream failure', details },
  });

const lockDetails = (lockedBy: unknown, holder: unknown = null) => ({
  protocol_code: -33001,
  retryable: false,
  data: { kind: 'session_locked', sessionId: 's1', lockedBy, holder, retryable: false },
});

const streamMessage = (type: string, data: unknown): IResponseMessage =>
  ({ type, data, msg_id: 'm1', conversation_id: 'c1' }) as IResponseMessage;

describe('sessionHolderFromError', () => {
  it.each([
    ['native', 'native'],
    // An ACP lease can belong to another Studio window or a separate adapter process.
    ['acp', 'other'],
    ['someone-else', 'other'],
  ])('maps lockedBy=%s without a holder from the ensure 502 to %s', (lockedBy, kind) => {
    expect(sessionHolderFromError(ensureError('USER_AGENT_SESSION_LOCKED', lockDetails(lockedBy)))).toEqual({ kind });
  });

  it.each([
    ['cli', 'cli'],
    ['studio', 'studio'],
  ])('names the native holder %s reported by the ensure 502', (holder, kind) => {
    const error = ensureError('USER_AGENT_SESSION_LOCKED', lockDetails('native', holder));
    expect(sessionHolderFromError(error)).toEqual({ kind });
  });

  it.each([
    ['a missing holder', { kind: 'session_locked', lockedBy: 'native' }],
    ['an unknown holder', lockDetails('native', 'future-writer').data],
    ['a differently cased holder', lockDetails('native', 'CLI').data],
    ['an object holder', lockDetails('native', { client: 'cli' }).data],
    ['a numeric holder', lockDetails('native', 1).data],
  ])('keeps the generic native wording for %s', (_label, data) => {
    expect(sessionHolderFromError(ensureError('USER_AGENT_SESSION_LOCKED', { data }))).toEqual({ kind: 'native' });
  });

  it('ignores a holder name on an ACP lease conflict', () => {
    const error = ensureError('USER_AGENT_SESSION_LOCKED', lockDetails('acp', 'studio'));
    expect(sessionHolderFromError(error)).toEqual({ kind: 'other' });
  });

  it.each([
    ['no details', undefined],
    ['details without data', { protocol_code: -33001 }],
    ['an array as data', { data: ['native', 'cli'] }],
    ['a string as data', { data: 'native' }],
    ['array details', [{ data: { lockedBy: 'native', holder: 'cli' } }]],
  ])('treats a lock error with %s as another holder', (_label, details) => {
    expect(sessionHolderFromError(ensureError('USER_AGENT_SESSION_LOCKED', details))).toEqual({ kind: 'other' });
  });

  it.each([
    ['another host code', ensureError('USER_AGENT_BUSY', { protocol_code: -32000 })],
    ['a plain error', new Error('USER_AGENT_SESSION_LOCKED')],
    ['a non-error value', 'USER_AGENT_SESSION_LOCKED'],
  ])('ignores %s', (_label, error) => {
    expect(sessionHolderFromError(error)).toBeNull();
  });
});

describe('sessionHolderFromStreamMessage', () => {
  const lockTip = (data: unknown) =>
    streamMessage('tips', {
      type: 'error',
      content: 'locked',
      code: 'USER_AGENT_SESSION_LOCKED',
      error: { message: 'locked', code: 'USER_AGENT_SESSION_LOCKED', protocol_code: -33001, data },
    });

  it('reads the lock payload from a streamed error tip', () => {
    expect(sessionHolderFromStreamMessage(lockTip(lockDetails('acp').data))).toEqual({ kind: 'other' });
  });

  it.each([
    ['cli', 'cli'],
    ['studio', 'studio'],
    [null, 'native'],
    ['future-writer', 'native'],
  ])('maps the streamed native holder %s to %s', (holder, kind) => {
    expect(sessionHolderFromStreamMessage(lockTip(lockDetails('native', holder).data))).toEqual({ kind });
  });

  it.each([
    ['cli', 'cli'],
    ['studio', 'studio'],
    [undefined, 'native'],
    [{ kind: 'studio' }, 'native'],
  ])('maps the native holder %s of a raw error event to %s', (holder, kind) => {
    const event = streamMessage('error', {
      message: 'locked',
      code: 'USER_AGENT_SESSION_LOCKED',
      data: { kind: 'session_locked', lockedBy: 'native', holder },
    });
    expect(sessionHolderFromStreamMessage(event)).toEqual({ kind });
  });

  it('falls back to top-level fields of an error tip without a structured error', () => {
    const tip = streamMessage('tips', {
      type: 'error',
      code: 'USER_AGENT_SESSION_LOCKED',
      data: { lockedBy: 'native', holder: 'cli' },
    });
    expect(sessionHolderFromStreamMessage(tip)).toEqual({ kind: 'cli' });
  });

  it('treats a streamed lock with malformed data as another holder', () => {
    expect(sessionHolderFromStreamMessage(lockTip(['native', 'studio']))).toEqual({ kind: 'other' });
  });

  it.each([
    ['another error tip', streamMessage('tips', { type: 'error', error: { code: 'USER_AGENT_BUSY' } })],
    ['a tip without data', streamMessage('tips', null)],
    ['a non-error tip', streamMessage('tips', { type: 'warning', code: 'USER_AGENT_SESSION_LOCKED' })],
    ['an unrelated event type', streamMessage('content', { error: { code: 'USER_AGENT_SESSION_LOCKED' } })],
  ])('ignores %s', (_label, message) => {
    expect(sessionHolderFromStreamMessage(message)).toBeNull();
  });
});

describe('classifyCheckFailure', () => {
  it('keeps a structured agent error with its resolution', () => {
    const details = { message: 'auth', code: 'USER_AGENT_AUTH_REQUIRED', resolution: { kind: 'check_agent_login' } };
    expect(classifyCheckFailure(ensureError('USER_AGENT_AUTH_REQUIRED', details))).toEqual({
      kind: 'agent',
      code: 'USER_AGENT_AUTH_REQUIRED',
      resolutions: ['check_agent_login'],
      detail: 'auth',
    });
  });

  it('keeps the reason of a refused start but not the text of the agent', () => {
    const data = { kind: 'profile_unavailable', profile: 'reviewer' };
    const failure = classifyCheckFailure(
      ensureError('USER_AGENT_OPERATION_REFUSED', { message: 'peer text', protocol_code: -32004, data })
    );
    expect(failure).toMatchObject({
      kind: 'agent',
      code: 'USER_AGENT_OPERATION_REFUSED',
      refusal: { code: 'USER_AGENT_OPERATION_REFUSED', protocol_code: -32004, data },
    });
    expect(JSON.stringify(failure)).not.toContain('peer text');
  });

  it('falls back to the login suggestion for an auth error without a resolution', () => {
    expect(classifyCheckFailure(ensureError('USER_AGENT_AUTH_REQUIRED'))).toMatchObject({
      kind: 'agent',
      resolutions: ['check_agent_login'],
    });
  });

  it('suggests agent login and installation for a plain upstream failure', () => {
    expect(classifyCheckFailure(ensureError('BAD_GATEWAY'))).toEqual({
      kind: 'upstream',
      resolutions: ['check_agent_login', 'check_agent_installation'],
      detail: 'upstream failure',
    });
  });

  it.each([
    ['a transport failure', new TypeError('Failed to fetch'), 'Failed to fetch'],
    ['another host error', ensureError('INTERNAL_ERROR'), 'upstream failure'],
    ['a non-error value', 'boom', undefined],
  ])('gives no agent guidance for %s', (_label, error, detail) => {
    expect(classifyCheckFailure(error)).toEqual({ kind: 'unknown', detail });
  });
});
