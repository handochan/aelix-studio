/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * Turning a listed Aelix profile into an assistant, from the builtin Aelix card in settings.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import useSWR from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Assistant } from '@/common/types/agent/assistantTypes';

const createAssistant = vi.hoisted(() => vi.fn());
const showError = vi.hoisted(() => vi.fn());

vi.mock('@/common', () => ({
  ipcBridge: {
    conversation: { get: { invoke: vi.fn() } },
    assistants: { create: { invoke: createAssistant } },
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key}(${Object.values(values).map(String).join('|')})` : key,
  }),
}));

vi.mock('@/renderer/hooks/context/AuthContext', () => ({ onUserChange: () => () => undefined }));

vi.mock('@arco-design/web-react', async (original) => {
  const arco = await original<typeof import('@arco-design/web-react')>();
  return { ...arco, Message: { ...arco.Message, error: showError } };
});

import { AelixProfiles } from '@/renderer/pages/settings/ToolsSettings/AelixNative';
import { aelixAssistant, installProfileHelper, REVIEWER, REVIEWER_EDITED, WRITER } from './helper';

const P = 'settings.aelixNative.assistantProfile';
const plainAelix = aelixAssistant({ id: 'bare:builtin-aelix', source: 'generated', aelix_profile: null });

const Location = () => {
  const { pathname, state } = useLocation();
  return <output data-testid='location'>{JSON.stringify({ pathname, state })}</output>;
};
const renderList = async (assistants: Assistant[]) => {
  render(
    <MemoryRouter initialEntries={['/settings/agent']}>
      <AelixProfiles defaultExpanded assistants={assistants} />
      <Location />
    </MemoryRouter>
  );
  await screen.findByTestId('aelix-profile-reviewer');
};
const location = () => JSON.parse(screen.getByTestId('location').textContent ?? '');
const editorOf = (openAssistantId: string) => ({
  pathname: '/assistants',
  state: { openAssistantEditor: true, openAssistantId },
});

describe('making an assistant from an Aelix profile', () => {
  beforeEach(() => {
    createAssistant.mockReset().mockResolvedValue({ id: 'assistant-new' });
    showError.mockReset();
    installProfileHelper([REVIEWER, WRITER]);
  });

  afterEach(() => {
    cleanup();
    delete window.__studioNativeResources;
  });

  it('stores only the name and the exact profile reference, then opens the assistant', async () => {
    await renderList([plainAelix]);
    fireEvent.click(screen.getByTestId('aelix-profile-assistant-reviewer'));

    await waitFor(() => expect(location()).toEqual(editorOf('assistant-new')));
    // No prompt, tools, model or description: those stay in the profile file.
    expect(createAssistant).toHaveBeenCalledExactlyOnceWith({
      name: `${P}.assistantName(reviewer)`,
      agent_id: 'builtin-aelix',
      aelix_profile: REVIEWER,
    });
  });

  it('lets the lists of assistants on other screens show the new one', async () => {
    const readAssistants = vi.fn(async () => [plainAelix]);
    const Picker = () => <output>{useSWR('assistants.list', readAssistants).data?.length}</output>;
    render(<Picker />);
    await waitFor(() => expect(readAssistants).toHaveBeenCalledOnce());

    await renderList([plainAelix]);
    fireEvent.click(screen.getByTestId('aelix-profile-assistant-reviewer'));
    await waitFor(() => expect(readAssistants).toHaveBeenCalledTimes(2));
  });

  it('opens the assistant that already follows the profile, even after the file changed', async () => {
    await renderList([plainAelix, aelixAssistant({ id: 'mine', aelix_profile: REVIEWER_EDITED })]);
    const button = screen.getByTestId('aelix-profile-assistant-reviewer');
    expect(button).toHaveTextContent(`${P}.open`);

    fireEvent.click(button);
    expect(location()).toEqual(editorOf('mine'));
    expect(createAssistant).not.toHaveBeenCalled();
  });

  it('does not mistake a profile of the same name from another source for this one', async () => {
    await renderList([plainAelix, aelixAssistant({ aelix_profile: { ...REVIEWER, scope: 'bundled' } })]);
    expect(screen.getByTestId('aelix-profile-assistant-reviewer')).toHaveTextContent(`${P}.create`);
  });

  it('offers nothing while the host cannot start an assistant with a profile', async () => {
    const { aelix_profile: _aelix_profile, ...older } = plainAelix;
    await renderList([older]);
    expect(screen.queryByTestId('aelix-profile-assistant-reviewer')).not.toBeInTheDocument();
  });

  it('says so and stays on the list when the assistant cannot be created', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    createAssistant.mockRejectedValue(new Error('refused'));
    await renderList([plainAelix]);
    fireEvent.click(screen.getByTestId('aelix-profile-assistant-reviewer'));

    await waitFor(() => expect(showError).toHaveBeenCalledExactlyOnceWith(`${P}.createFailed`));
    expect(location().pathname).toBe('/settings/agent');
  });
});
