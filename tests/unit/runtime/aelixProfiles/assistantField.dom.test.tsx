/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * The profile an assistant follows, as shown and changed in the assistant editor.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React, { useState } from 'react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AelixProfileRef } from '@/common/types/agent/assistantTypes';

vi.mock('@/common', () => ({ ipcBridge: { conversation: { get: { invoke: vi.fn() } } } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key}(${Object.values(values).map(String).join('|')})` : key,
  }),
}));

vi.mock('@/renderer/hooks/context/AuthContext', () => ({ onUserChange: () => () => undefined }));

import AelixProfileField from '@/renderer/pages/settings/AssistantSettings/editor/AelixProfileField';
import { installProfileHelper, REVIEWER, REVIEWER_EDITED, showReply, WRITER } from './helper';

const P = 'settings.aelixNative.assistantProfile';
const chosen = vi.fn();

const Field: React.FC<{ initial: AelixProfileRef | null }> = ({ initial }) => {
  const [value, setValue] = useState(initial);
  return (
    <AelixProfileField
      value={value}
      onChange={(next) => {
        chosen(next);
        setValue(next);
      }}
      getPopupContainer={() => document.body}
    />
  );
};
const renderField = (initial: AelixProfileRef | null) =>
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <Field initial={initial} />
    </SWRConfig>
  );

const select = () => screen.getByTestId('select-assistant-aelix-profile');
const choose = async (option: string) => {
  fireEvent.click(select());
  const options = await screen.findAllByRole('option');
  const found = options.find((entry) => entry.textContent?.includes(option));
  if (!found) throw new Error(`no option ${option}`);
  fireEvent.click(found);
};

describe('the profile of an assistant in its editor', () => {
  let helper: ReturnType<typeof installProfileHelper>;

  beforeEach(() => {
    chosen.mockReset();
    helper = installProfileHelper([REVIEWER, WRITER]);
  });

  afterEach(() => {
    cleanup();
    delete window.__studioNativeResources;
  });

  it('chooses the exact version Aelix finds now, and can go back to no profile', async () => {
    renderField(null);
    await waitFor(() => expect(helper.listed()).toBe(1));
    await choose('reviewer');
    expect(chosen).toHaveBeenLastCalledWith(REVIEWER);

    await choose(`${P}.none`);
    expect(chosen).toHaveBeenLastCalledWith(null);
  });

  it('shows the settings of the profile from its file on request', async () => {
    renderField(REVIEWER);
    await screen.findByTestId('assistant-aelix-profile-settings-toggle');
    expect(screen.queryByTestId('aelix-profile-preview-reviewer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('assistant-aelix-profile-save')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('assistant-aelix-profile-settings-toggle'));
    expect(await screen.findByTestId('aelix-profile-preview-reviewer')).toHaveTextContent('reviewer prompt');
    expect(screen.queryByTestId('assistant-aelix-profile-changed')).not.toBeInTheDocument();
    expect(screen.queryByTestId('aelix-profile-extensions-reviewer')).not.toBeInTheDocument();
  });

  it('says that the profile changed, shows what it brings now, and uses it only when told to', async () => {
    helper.state.profiles = [REVIEWER_EDITED];
    renderField(REVIEWER);

    expect(await screen.findByTestId('assistant-aelix-profile-changed')).toHaveTextContent(`${P}.changed(reviewer)`);
    expect(await screen.findByTestId('aelix-profile-preview-reviewer')).toHaveTextContent('reviewer prompt');
    expect(chosen).not.toHaveBeenCalled();

    expect(screen.queryByTestId('assistant-aelix-profile-save')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('assistant-aelix-profile-use-new'));
    expect(chosen).toHaveBeenCalledExactlyOnceWith(REVIEWER_EDITED);
    await waitFor(() => expect(screen.queryByTestId('assistant-aelix-profile-changed')).not.toBeInTheDocument());
    // The form holds the new version now; the assistant does until it is saved.
    expect(screen.getByTestId('assistant-aelix-profile-save')).toHaveTextContent(`${P}.saveToUse`);
  });

  it('offers a version for use only below its own settings, even if the file changes once more', async () => {
    const newest: AelixProfileRef = { ...REVIEWER, revision: `sha256:${'9'.repeat(64)}` };
    helper.state.profiles = [REVIEWER_EDITED];
    const answer = helper.request.getMockImplementation()!;
    const heldPreviews: (() => void)[] = [];
    helper.request.mockImplementation(async (command) => {
      if (command.action !== 'profiles/show') return answer(command);
      await new Promise<void>((resolve) => heldPreviews.push(resolve));
      return showReply(newest);
    });
    renderField(REVIEWER);
    await waitFor(() => expect(heldPreviews).toHaveLength(1));
    expect(screen.getByTestId('assistant-aelix-profile-changed')).toBeInTheDocument();
    expect(screen.queryByTestId('assistant-aelix-profile-use-new')).not.toBeInTheDocument();

    // The preview finds a newer file than the list. Both are read again before anything is offered.
    helper.state.profiles = [newest];
    await act(async () => heldPreviews[0]());
    await waitFor(() => expect(heldPreviews).toHaveLength(2));
    expect(helper.listed()).toBe(2);
    expect(screen.queryByTestId('assistant-aelix-profile-use-new')).not.toBeInTheDocument();
    await act(async () => heldPreviews[1]());

    fireEvent.click(await screen.findByTestId('assistant-aelix-profile-use-new'));
    expect(chosen).toHaveBeenCalledExactlyOnceWith(newest);
  });

  it('warns before the first chat that a profile with its own extensions cannot start one', async () => {
    helper.state.extensions = ['reviewer.py'];
    renderField(REVIEWER);
    expect(await screen.findByTestId('aelix-profile-extensions-reviewer')).toHaveTextContent(
      `${P}.extensions(reviewer)`
    );
  });

  it('does not offer a new version that no chat could start with', async () => {
    helper.state.profiles = [REVIEWER_EDITED];
    helper.state.extensions = ['reviewer.py'];
    renderField(REVIEWER);
    await screen.findByTestId('aelix-profile-extensions-reviewer');
    expect(screen.getByTestId('assistant-aelix-profile-changed')).toBeInTheDocument();
    expect(screen.queryByTestId('assistant-aelix-profile-use-new')).not.toBeInTheDocument();
  });

  it('says that the profile was renamed or deleted, and lets another one take its place', async () => {
    helper.state.profiles = [WRITER];
    renderField(REVIEWER);

    expect(await screen.findByTestId('assistant-aelix-profile-missing')).toHaveTextContent(`${P}.missing(reviewer)`);
    expect(select()).toHaveTextContent('reviewer');
    expect(screen.queryByTestId('assistant-aelix-profile-use-new')).not.toBeInTheDocument();

    await choose('writer');
    expect(chosen).toHaveBeenCalledExactlyOnceWith(WRITER);
  });

  it('does not claim a change when the profiles cannot be read, and keeps the reference', async () => {
    helper.state.failing = true;
    renderField(REVIEWER);

    expect(await screen.findByTestId('assistant-aelix-profile-unknown')).toHaveTextContent(`${P}.unknown(reviewer)`);
    expect(select()).toHaveTextContent('reviewer');
    expect(chosen).not.toHaveBeenCalled();
  });
});
