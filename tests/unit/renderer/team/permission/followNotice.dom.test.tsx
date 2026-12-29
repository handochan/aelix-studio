/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Follower } from '@/renderer/pages/team/permission/useFollowers';

const team = vi.hoisted(() => ({ followers: [] as Follower[], followNow: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, { names = '' } = {}) => `${key.split('.').at(-1)} ${names}`.trim() }),
}));
vi.mock('@/renderer/pages/team/hooks/TeamPermissionContext', () => ({ useTeamPermission: () => team }));
vi.mock('@/renderer/pages/team/hooks/TeamTabsContext', () => ({
  useTeamTabs: () => ({
    assistants: ['Ana', 'Ben', 'Cho', 'Dan'].map((name) => ({ conversation_id: name[0], assistant_name: name })),
  }),
}));

import FollowNotice from '@/renderer/pages/team/permission/FollowNotice';

const follower = (conversation_id: string, fullAuto: boolean, isWaiting: boolean): Follower => ({
  conversation_id,
  fullAuto,
  isWaiting,
});

describe('the notice about members with another permission than the leader', () => {
  afterEach(() => {
    cleanup();
    team.followNow.mockReset();
  });

  it('is not there when all follow', () => {
    team.followers = [];
    render(<FollowNotice />);
    expect(screen.queryByTestId('team-follow-notice')).not.toBeInTheDocument();
  });

  it('has one line for each situation and a button only for those that nothing else brings back', async () => {
    team.followers = [
      follower('A', true, true),
      follower('B', true, true),
      follower('C', true, false),
      follower('D', false, false),
    ];
    let done = () => {};
    team.followNow.mockImplementation(() => new Promise<void>((resolve) => (done = resolve)));
    render(<FollowNotice />);
    for (const line of ['waitsWithoutAsking Ana, Ben', 'runsWithoutAsking Cho', 'asks Dan'])
      expect(screen.getByText(line)).toBeInTheDocument();

    const button = screen.getByTestId('team-follow-apply');
    fireEvent.click(button);
    expect(team.followNow.mock.calls.map(([id]) => id)).toEqual(['C', 'D']);
    expect(button).toHaveClass('arco-btn-loading');
    await act(async () => done());
  });

  it('has no button while the members are only waited for', () => {
    team.followers = [follower('A', false, true)];
    render(<FollowNotice />);
    expect(screen.getByText('waitsAsking Ana')).toBeInTheDocument();
    expect(screen.queryByTestId('team-follow-apply')).not.toBeInTheDocument();
  });
});
