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
import vectors from '../../../fixtures/studio-146-session-profile-v1.json';
import { aelixAssistant, installProfileHelper, REVIEWER, REVIEWER_EDITED, WRITER } from './helper';
import { TEAM_TOOL_PREFIX } from '@/renderer/hooks/assistant/useAelixProfiles';

const P = 'settings.aelixNative.assistantProfile';
const REFUSED = 'conversation.agentError.codes.USER_AGENT_OPERATION_REFUSED';

/** The refusals of aelix-acp#85 from the vectors both repositories share, as the host passes them on. */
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
const { nameGone, refDiffers: differs } = vectors.refusals;
const unavailable = (profile = 'reviewer') => refusedWith({ ...nameGone.data, profile });
const refDiffers = () => refusedWith({ ...differs.data, recovery: { ...differs.data.recovery, original: REVIEWER } });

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
    // The file is the version the assistant refers to, but Aelix does not load it in a session.
    ['unusable', unavailable, [REVIEWER], `${REFUSED}.profileUnavailable(reviewer)`],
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
    ['it names the Team tools', { profile: { tools: [`${TEAM_TOOL_PREFIX}team_send_message`] } }, 'teamOnly'],
    ['it loads its own extensions', { policy: { extensions: ['reviewer.py'] } }, 'extensions'],
  ])('says why Aelix does not load the unchanged profile when %s', async (_case, changes, cause) => {
    helper.state.changes = changes;
    mocks.ensure.mockRejectedValue(unavailable());
    renderChat();

    const bar = await screen.findByTestId('session-holder-bar');
    await waitFor(() => expect(bar).toHaveTextContent(`${P}.${cause}(reviewer)`));
    expect(bar).not.toHaveTextContent(`${P}.unusable`);
    expect(screen.getByRole('button', { name: `${P}.open` })).toBeInTheDocument();
  });

  it.each([
    ['the project has its own profile of that name', refDiffers(), REVIEWER, `${P}.shadowed(reviewer)`],
    ['the assistant got the new version after the chat was made', refDiffers(), REVIEWER_EDITED, `${P}.outdated`],
    ['the assistant follows another profile by now', unavailable('retired'), REVIEWER, `${P}.outdated`],
  ])('explains what helps outside the assistant when %s', async (_case, refusal, profile, advice) => {
    helper.state.profiles = [profile];
    mocks.listAssistants.mockResolvedValue([aelixAssistant({ aelix_profile: profile })]);
    mocks.ensure.mockRejectedValue(refusal);
    renderChat();

    const bar = await screen.findByTestId('session-holder-bar');
    await waitFor(() => expect(bar).toHaveTextContent(advice));
    // Its settings are right, so they are not offered as the solution.
    expect(screen.queryByRole('button', { name: `${P}.open` })).not.toBeInTheDocument();
  });

  it('does not blame the profile for another refusal, even while the profile changed too', async () => {
    helper.state.profiles = [REVIEWER_EDITED];
    mocks.ensure.mockRejectedValue(refusedWith({ kind: 'managed_extension_conflict' }));
    renderChat();

    const bar = await screen.findByTestId('session-holder-bar');
    await act(async () => {});
    expect(bar).toHaveTextContent(`${REFUSED}.managedExtensionConflict`);
    expect(bar).not.toHaveTextContent(P);
    expect(screen.queryByRole('button', { name: `${P}.open` })).not.toBeInTheDocument();
    expect(mocks.listAssistants).not.toHaveBeenCalled();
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
