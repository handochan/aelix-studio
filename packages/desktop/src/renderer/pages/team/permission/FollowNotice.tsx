/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { Alert, Button } from '@arco-design/web-react';
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useTeamPermission } from '../hooks/TeamPermissionContext';
import { useTeamTabs } from '../hooks/TeamTabsContext';
import type { Follower } from './useFollowers';

const messageKey = ({ fullAuto, isWaiting }: Follower) =>
  isWaiting
    ? fullAuto
      ? 'team.followLeader.waitsWithoutAsking'
      : 'team.followLeader.waitsAsking'
    : fullAuto
      ? 'team.followLeader.runsWithoutAsking'
      : 'team.followLeader.asks';

/** Names the members that do not have the permission of the leader, above the box of the leader. */
const FollowNotice: React.FC = () => {
  const { t } = useTranslation();
  const { assistants } = useTeamTabs();
  const permission = useTeamPermission();
  const [isApplying, setIsApplying] = useState(false);
  const followers = permission?.followers ?? [];
  if (!permission || followers.length === 0) return null;

  const nameOf = (id: string) => assistants.find(({ conversation_id }) => conversation_id === id)?.assistant_name ?? id;
  const keys = [...new Set(followers.map(messageKey))];
  const open = followers.filter(({ isWaiting }) => !isWaiting);
  const apply = async () => {
    setIsApplying(true);
    await Promise.all(open.map(({ conversation_id }) => permission.followNow(conversation_id)));
    setIsApplying(false);
  };

  return (
    <Alert
      type='warning'
      className='shrink-0 mb-8px'
      data-testid='team-follow-notice'
      content={
        <div className='flex flex-col items-start gap-6px'>
          {keys.map((key) => {
            const names = followers
              .filter((follower) => messageKey(follower) === key)
              .map(({ conversation_id }) => nameOf(conversation_id))
              .join(', ');
            return <div key={key}>{t(key, { names })}</div>;
          })}
          {open.length > 0 && (
            <Button size='mini' loading={isApplying} data-testid='team-follow-apply' onClick={() => void apply()}>
              {t('team.followLeader.apply')}
            </Button>
          )}
        </div>
      }
    />
  );
};

export default FollowNotice;
