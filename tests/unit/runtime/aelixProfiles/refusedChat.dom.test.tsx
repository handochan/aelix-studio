/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * A chat whose session Aelix refuses to open because of the assistant's profile.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Assistant } from '@/common/types/agent/assistantTypes';

const mocks = vi.hoisted(() => ({
  ensure: vi.fn<() => Promise<unknown>>(),
  listAssistants: vi.fn<() => Promise<Assistant[]>>(),
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    assistants: { list: { invoke: mocks.listAssistants } },
    acpConversation: { responseStream: { on: () => () => undefined } },
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { profile?: string }) => (values?.profile ? `${key}(${values.profile})` : key),
  }),
}));

vi.mock('@/renderer/hooks/context/AuthContext', () => ({ onUserChange: () => () => undefined }));

import { BackendHttpError } from '@/common/adapter/httpBridge';
import { ConversationProvider } from '@/renderer/hooks/context/ConversationContext';
import SessionHolderGate from '@/renderer/pages/conversation/platforms/acp/SessionHolder';
import type { SessionLockView } from '@/renderer/pages/conversation/platforms/acp/SessionHolder/useSessionLockView';
import { aelixAssistant, installProfileHelper, REVIEWER, REVIEWER_EDITED, WRITER } from './helper';

const P = 'settings.aelixNative.assistantProfile';
const REFUSED = 'conversation.agentError.codes.USER_AGENT_OPERATION_REFUSED';

/** The refusals of aelix-acp#85, as the host passes them on. */
const refusedWith = (data: unknown) =>
  new BackendHttpError({
    method: 'POST',
    path: '/api/conversations/c1/runtime/ensure',
    status: 502,
    body: {
      code: 'USER_AGENT_OPERATION_REFUSED',
      error: 'The agent refused this operation',
      details: { protocol_code: -32004, retryable: false, data },
    },
  });
const unavailable = (profile = 'reviewer') => refusedWith({ kind: 'profile_unavailable', profile });
const refDiffers = () =>
  refusedWith({
    kind: 'profile_reselection_required',
    reason: 'unanswered',
    recovery: { action: 'restore-original-and-reopen', original: REVIEWER },
  });

const view: SessionLockView = { ensure: mocks.ensure as SessionLockView['ensure'], onLeaseExpired: () => () => {} };

const Location = () => {
  const { pathname, state } = useLocation();
  return <output data-testid='location'>{JSON.stringify({ pathname, state })}</output>;
};
const renderChat = () =>
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <MemoryRouter initialEntries={['/conversation/c1']}>
        <ConversationProvider value={{ conversation_id: 'c1', type: 'acp', assistantId: 'assistant-reviewer' }}>
          <SessionHolderGate conversationId='c1' view={view}>
            {(blocked) => <output data-testid='send-box'>{String(blocked)}</output>}
          </SessionHolderGate>
        </ConversationProvider>
        <Location />
      </MemoryRouter>
    </SWRConfig>
  );

describe('a chat Aelix refuses to open because of its profile', () => {
  let helper: ReturnType<typeof installProfileHelper>;

  beforeEach(() => {
    helper = installProfileHelper([REVIEWER]);
    mocks.ensure.mockReset();
    mocks.listAssistants.mockReset().mockResolvedValue([aelixAssistant()]);
  });

  afterEach(() => {
    cleanup();
    delete window.__studioNativeResources;
  });

  it.each([
    ['changed', refDiffers, [REVIEWER_EDITED], `${REFUSED}.profileReselectionRequired`],
    ['missing', unavailable, [WRITER], `${REFUSED}.profileUnavailable(reviewer)`],
    // The file is the version the assistant refers to, so the reason lies in the chat itself.
    ['unusable', unavailable, [REVIEWER], `${REFUSED}.profileUnavailable(reviewer)`],
    ['shadowed', refDiffers, [REVIEWER], `${REFUSED}.profileReselectionRequired`],
  ])('says that the profile is %s and leads to the assistant', async (state, refusal, profiles, body) => {
    helper.state.profiles = profiles;
    mocks.ensure.mockRejectedValue(refusal());
    renderChat();

    const problem = `${P}.${state}(reviewer)`;
    const bar = await screen.findByTestId('session-holder-bar');
    await waitFor(() => expect(bar).toHaveTextContent(problem));
    expect(bar).toHaveTextContent(body);
    expect(screen.getByTestId('send-box')).toHaveTextContent('true');
    // Assistive technology gets the same reason.
    expect(screen.getByTestId('session-holder-status')).toHaveTextContent(problem);

    fireEvent.click(screen.getByRole('button', { name: `${P}.open` }));
    expect(JSON.parse(screen.getByTestId('location').textContent ?? '')).toEqual({
      pathname: '/assistants',
      state: { openAssistantEditor: true, openAssistantId: 'assistant-reviewer' },
    });
  });

  it.each([
    ['another refusal', refusedWith({ kind: 'managed_extension_conflict' }), `${REFUSED}.managedExtensionConflict`],
    ['the profile an older chat started with', unavailable('retired'), `${REFUSED}.profileUnavailable(retired)`],
  ])('does not blame the profile of the assistant for %s', async (_case, refusal, body) => {
    mocks.ensure.mockRejectedValue(refusal);
    renderChat();

    const bar = await screen.findByTestId('session-holder-bar');
    await waitFor(() => expect(helper.listed()).toBe(1));
    await act(async () => {});
    expect(bar).toHaveTextContent(body);
    expect(bar).not.toHaveTextContent(P);
    expect(screen.queryByRole('button', { name: `${P}.open` })).not.toBeInTheDocument();
  });

  it('never shows the text the agent sent with a refusal', async () => {
    mocks.ensure.mockRejectedValue(refusedWith({ kind: 'something_new', secret: 'peer text' }));
    renderChat();
    const bar = await screen.findByTestId('session-holder-bar');
    expect(bar).toHaveTextContent(`${REFUSED}.body`);
    expect(bar).not.toHaveTextContent('The agent refused this operation');
    expect(bar).not.toHaveTextContent('peer text');
  });

  it('reads neither assistants nor profiles while chats open normally', async () => {
    mocks.ensure.mockResolvedValue({});
    renderChat();
    await waitFor(() => expect(screen.getByTestId('send-box')).toHaveTextContent('false'));
    expect(mocks.listAssistants).not.toHaveBeenCalled();
    expect(helper.request).not.toHaveBeenCalled();
  });
});
