/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * Assistants as Team members that cannot start: the profile of Aelix changed, or Aion CLI has no model.
 */

import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Assistant } from '@/common/types/agent/assistantTypes';
import type { TeamAssistant } from '@/common/types/team/teamTypes';

const { listAssistants, listProviders } = vi.hoisted(() => ({
  listAssistants: vi.fn<() => Promise<Assistant[]>>(),
  listProviders: vi.fn<() => Promise<unknown[]>>(),
}));

vi.mock('@/common', () => ({
  ipcBridge: { assistants: { list: { invoke: listAssistants } }, mode: { listProviders: { invoke: listProviders } } },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { profile?: string }) => (values?.profile ? `${key}(${values.profile})` : key),
  }),
}));

vi.mock('@/renderer/hooks/context/AuthContext', () => ({ onUserChange: () => () => undefined }));

vi.mock('@/renderer/hooks/assistant/useAssistantOrder', () => ({ useAssistantOrder: () => ({ assistantOrder: [] }) }));

vi.mock('@/renderer/pages/team/components/TeamAgentIdentity', () => ({ default: () => null }));

import TeamAssistantPicker from '@/renderer/pages/team/components/memberPicker/TeamAssistantPicker';
import TeamWarmupOverlay from '@/renderer/pages/team/components/TeamWarmupOverlay';
import { useTeamAssistantOptions } from '@/renderer/pages/team/hooks/useTeamAssistantOptions';
import { aelixAssistant, installProfileHelper, REVIEWER, REVIEWER_EDITED, WRITER } from './helper';

const P = 'settings.aelixNative.assistantProfile';
const reviewer = aelixAssistant();
const writer = aelixAssistant({ id: 'assistant-writer', name: 'Aelix · writer', aelix_profile: WRITER });
const plainAelix = aelixAssistant({ id: 'bare:builtin-aelix', source: 'generated', aelix_profile: null });

const wrapper = ({ children }: React.PropsWithChildren) => (
  <SWRConfig value={{ provider: () => new Map() }}>{children}</SWRConfig>
);

describe('Aelix profile assistants in a Team', () => {
  let helper: ReturnType<typeof installProfileHelper>;

  beforeEach(() => {
    helper = installProfileHelper([REVIEWER, WRITER]);
    listAssistants.mockReset().mockResolvedValue([plainAelix, reviewer, writer]);
    listProviders.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    delete window.__studioNativeResources;
  });

  const renderOptions = async () => {
    const { result } = renderHook(() => useTeamAssistantOptions('en-US'), { wrapper });
    await waitFor(() => expect(result.current.assistants).not.toHaveLength(0));
    return {
      result,
      option: (id: string) => result.current.assistants.find((assistant) => assistant.id === id),
    };
  };

  it('can be chosen as members like any other assistant while their profiles are unchanged', async () => {
    const { option } = await renderOptions();
    await waitFor(() => expect(helper.listed()).toBe(1));
    await act(async () => {});
    expect(option(reviewer.id)).toMatchObject({ backend: 'aelix', team_selectable: true });
    expect(option(reviewer.id)?.team_block_reason).toBeUndefined();
  });

  it('cannot be chosen, with the reason, once the profile changed or is gone', async () => {
    helper.state.profiles = [REVIEWER_EDITED];
    const { option } = await renderOptions();

    await waitFor(() =>
      expect(option(reviewer.id)).toMatchObject({
        team_selectable: false,
        team_block_reason: `${P}.changed(reviewer)`,
      })
    );
    expect(option(writer.id)).toMatchObject({ team_selectable: false, team_block_reason: `${P}.missing(writer)` });
    expect(option(plainAelix.id)).toMatchObject({ team_selectable: true });
  });

  it('does not read the profiles for a Team without such assistants', async () => {
    listAssistants.mockResolvedValue([plainAelix]);
    await renderOptions();
    await act(async () => {});
    expect(helper.request).not.toHaveBeenCalled();
  });

  describe('on Aion CLI', () => {
    const aionCli = aelixAssistant({
      id: 'bare:aion',
      name: 'Aion CLI',
      source: 'generated',
      aelix_profile: null,
      agent: { id: 'aion', type: 'aionrs' } as Assistant['agent'],
    });
    const helperOnAionCli = { ...aionCli, id: 'assistant-helper', name: 'Helper', source: 'builtin' as const };

    beforeEach(() => {
      listAssistants.mockResolvedValue([plainAelix, aionCli, helperOnAionCli]);
    });

    it('cannot be chosen while Aion CLI has no model, and say so beside their names', async () => {
      const { result, option } = await renderOptions();
      const refused = { team_selectable: false, team_block_reason: 'settings.noConfiguredModels' };
      await waitFor(() => expect(option(aionCli.id)).toMatchObject(refused));
      expect(option(helperOnAionCli.id)).toMatchObject(refused);
      expect(option(plainAelix.id)).toMatchObject({ team_selectable: true });
      expect(option(plainAelix.id)?.block_note).toBeUndefined();

      const choose = vi.fn();
      render(<TeamAssistantPicker assistants={result.current.assistants} onSelect={choose} testIdPrefix='pick' />);
      const row = screen.getByTestId(`pick-option-${aionCli.id}`);
      expect(row).toHaveTextContent('cron.page.form.aionrsNoProvider');
      row.click();
      expect(choose).not.toHaveBeenCalled();
      expect(screen.getByTestId(`pick-option-${plainAelix.id}`)).not.toHaveTextContent('aionrsNoProvider');
    });

    it.each([
      ['has a model', async () => [{ id: 'p', name: 'Local', platform: 'custom', enabled: true, models: ['one'] }]],
      ['is not known to have none', () => Promise.reject(new Error('unreachable'))],
    ])('can be chosen when Aion CLI %s', async (_case, answer) => {
      listProviders.mockImplementation(answer);
      const { option } = await renderOptions();
      await waitFor(() => expect(listProviders).toHaveBeenCalled());
      await act(async () => {});
      expect(option(aionCli.id)).toMatchObject({ team_selectable: true });
      expect(option(aionCli.id)?.block_note).toBeUndefined();
    });

    it('are named with the missing model and the way out when they stop the whole Team', async () => {
      const failed = { slot_id: 'a', role: 'leader', assistant_name: 'Aion CLI', assistant_backend: 'aionrs' };
      render(
        <TeamWarmupOverlay
          phase='error'
          assistants={[failed as TeamAssistant]}
          runtimeStatus={new Map([['a', { status: 'failed', error: 'Agent runtime failed to start' }]])}
          colorOf={() => 'currentColor'}
        />,
        { wrapper }
      );
      await waitFor(() =>
        expect(screen.getByTestId('team-warmup-error')).toHaveTextContent('settings.noConfiguredModels')
      );
      expect(screen.getByText('team.warmup.missingModelHint')).toBeInTheDocument();
    });
  });

  describe('when a member did not start', () => {
    const member = { slot_id: 'm', role: 'teammate', assistant_name: 'Reviewer', assistant_id: reviewer.id };
    const hostText = 'The agent refused this operation';
    const renderFailure = () =>
      render(
        <TeamWarmupOverlay
          phase='error'
          assistants={[member as TeamAssistant]}
          runtimeStatus={new Map([['m', { status: 'failed', error: hostText }]])}
          colorOf={() => 'currentColor'}
        />,
        { wrapper }
      );

    it('adds the changed profile to the reported reason, because either can be the cause', async () => {
      helper.state.profiles = [REVIEWER_EDITED];
      renderFailure();
      await waitFor(() => expect(screen.getByTestId('team-warmup-error')).toHaveTextContent(`${P}.changed(reviewer)`));
      expect(screen.getByTestId('team-warmup-error')).toHaveTextContent(hostText);
    });

    it('keeps the reported reason when the profile is not the cause', async () => {
      renderFailure();
      await waitFor(() => expect(helper.listed()).toBe(1));
      await act(async () => {});
      expect(screen.getByTestId('team-warmup-error').textContent).toBe(hostText);
    });
  });
});
