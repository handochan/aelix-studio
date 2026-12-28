/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * The settings a user reads before accepting a profile version.
 */

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { SWRConfig } from 'swr';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/common', () => ({ ipcBridge: { conversation: { get: { invoke: vi.fn() } } } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key}(${Object.values(values).map(String).join('|')})` : key,
  }),
}));

vi.mock('@/renderer/hooks/context/AuthContext', () => ({ onUserChange: () => () => undefined }));

import { AelixProfilePreview } from '@/renderer/pages/settings/ToolsSettings/AelixNative';
import { installProfileHelper, REVIEWER, type ProfileChanges } from './helper';
import { TEAM_TOOL_PREFIX } from '@/renderer/hooks/assistant/useAelixProfiles';

const settingsText = async (changes: ProfileChanges): Promise<string> => {
  installProfileHelper([REVIEWER]).state.changes = changes;
  const { unmount } = render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <AelixProfilePreview profile={REVIEWER} expanded />
    </SWRConfig>
  );
  const shown = (await screen.findByTestId('aelix-profile-preview-reviewer')).textContent ?? '';
  unmount();
  return shown;
};

afterEach(() => {
  cleanup();
  delete window.__studioNativeResources;
});

describe('the settings of a profile version', () => {
  /** Each change lets the agent do more, or differently, while the rest of the file stays the same. */
  const WIDENING: [string, ProfileChanges, ProfileChanges][] = [
    ['built-in tools', { policy: { builtinTools: false } }, { policy: { builtinTools: true } }],
    ['the tools', { profile: { tools: ['read'] } }, { profile: { tools: null } }],
    ['excluded tools', { policy: { excludeTools: ['bash'] } }, { policy: { excludeTools: [] } }],
    ['the skills', { profile: { skills: [] } }, { profile: { skills: ['deploy.md'] } }],
    ['inherited skills', { policy: { inheritSkills: false } }, { policy: { inheritSkills: true } }],
    ['the extensions', { policy: { extensions: [] } }, { policy: { extensions: ['tools.py'] } }],
    ['inherited extensions', { policy: { inheritExtensions: false } }, { policy: { inheritExtensions: true } }],
    ['context files', { policy: { contextFiles: false } }, { policy: { contextFiles: true } }],
    ['whom it may delegate to', { policy: { agents: [] } }, { policy: { agents: ['writer'] } }],
    ['delegation to every profile', { policy: { agents: ['writer'] } }, { policy: { agents: null } }],
    ['the approval of delegated work', { profile: { approvalMode: 'ask' } }, { profile: { approvalMode: 'auto' } }],
    ['the model', { profile: { model: 'small' } }, { profile: { model: 'large' } }],
    ['the thinking level', { policy: { thinking: 'low' } }, { policy: { thinking: 'high' } }],
    ['the prompt mode', { profile: { promptMode: 'append' } }, { profile: { promptMode: 'replace' } }],
  ];

  it.each(WIDENING)('show a change of %s', async (_setting, before, after) => {
    expect(await settingsText(before)).not.toBe(await settingsText(after));
  });

  it('say that a profile without a list may delegate to every profile, not that nothing is set', async () => {
    expect(await settingsText({ policy: { agents: null } })).toContain(
      'settings.aelixNative.profiles.delegatesTosettings.aelixNative.profiles.allProfiles'
    );
  });

  it.each([
    ['a tool list', ['read'], true],
    ['an empty tool list', [], true],
    ['a list with a tool of a similar name', ['steam_search'], true],
    ['a list that names the Team tools', ['read', `${TEAM_TOOL_PREFIX}team_send_message`], false],
    // Native refuses this name, so such a profile does not have the Team tools either.
    ['a list with the Team tools but without the prefix acp_', ['read', 'aionui-team__team_send_message'], true],
    ['no tool list', null, false],
  ])('say for %s whether the Team tools are left out', async (_case, tools, leftOut) => {
    const shown = await settingsText({ profile: { tools } });
    expect(shown.includes('settings.aelixNative.profiles.withoutTeamTools(reviewer)')).toBe(leftOut);
  });

  it('include the whole prompt, however long, for mouse and keyboard', async () => {
    const promptPreview = `${'Read the diff first.\n'.repeat(2000)}Then run the deploy script.`;
    installProfileHelper([REVIEWER]).state.changes = { profile: { promptPreview } };
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <AelixProfilePreview profile={REVIEWER} expanded />
      </SWRConfig>
    );
    const prompt = await waitFor(() => screen.getByLabelText('settings.aelixNative.profiles.prompt'));
    expect(prompt.textContent).toBe(promptPreview);
    expect(prompt).toHaveAttribute('tabindex', '0');
    expect(screen.queryByText(/profiles\.truncated/)).not.toBeInTheDocument();
  });
});
