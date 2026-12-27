/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { isBackendHttpError } from '@/common/adapter/httpBridge';
import type { NativeSession } from '@/common/types/platform/acpTypes';
import SiderItem from '@/renderer/components/layout/Sider/SiderItem';
import { formatRelativeTime } from '@/renderer/utils/chat/relativeTime';
import { blurActiveElement } from '@/renderer/utils/ui/focus';
import { cleanupSiderTooltips } from '@/renderer/utils/ui/siderTooltip';
import { Button, Input, Message, Spin, Tooltip } from '@arco-design/web-react';
import { Refresh, Terminal } from '@icon-park/react';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import { useCliSessions } from './hooks/useCliSessions';

const PAGE_SIZE = 10;

const folderName = (workspace: string) => workspace.split(/[\\/]/).findLast(Boolean) ?? workspace;

const Note: React.FC<React.PropsWithChildren> = ({ children }) => (
  <div className='px-12px py-4px text-12px lh-18px text-t-tertiary'>{children}</div>
);

type CliSessionsProps = {
  isCollapsed: boolean;
  /** The section header of the sidebar, with room for an action. */
  renderLabel: (label: string, action: React.ReactNode) => React.ReactNode;
  onSessionClick?: () => void;
};

/** Sessions of the Aelix CLI. Opening one continues it in a conversation. */
const CliSessions: React.FC<CliSessionsProps> = ({ isCollapsed, renderLabel, onSessionClick }) => {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const locationKeyRef = useRef(location.key);
  useEffect(() => {
    locationKeyRef.current = location.key;
  }, [location.key]);
  const { sessions, isPartial, hasFailed, isRefreshing, refresh, openingId, open } = useCliSessions(!isCollapsed);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [filter, setFilter] = useState('');

  // Only a section that was shown can be folded, so its header stays without a list.
  if (!isCollapsed && !sessions.length && !hasFailed && !isPartial) return null;

  const untitled = t('conversation.history.cliSessions.untitled');
  const words = filter.trim().toLocaleLowerCase();
  const found = words
    ? sessions.filter((session) => `${session.title}\n${session.workspace}`.toLocaleLowerCase().includes(words))
    : sessions;

  const handleOpen = async (session: NativeSession) => {
    if (openingId) return;
    cleanupSiderTooltips();
    blurActiveElement();
    const openedFrom = locationKeyRef.current;
    try {
      const conversation = await open(session, untitled);
      // The user went somewhere else meanwhile. The conversation is in the list.
      if (locationKeyRef.current !== openedFrom) return;
      void navigate(`/conversation/${conversation.id}`);
      onSessionClick?.();
    } catch (error) {
      const isGone = isBackendHttpError(error) && error.status === 404;
      Message.error(
        t(isGone ? 'conversation.history.cliSessions.gone' : 'conversation.history.cliSessions.openFailed')
      );
      if (isGone) void refresh();
    }
  };

  const refreshAction = !isCollapsed && (
    <Tooltip content={t('conversation.history.cliSessions.refresh')} position='top'>
      <Button
        type='text'
        size='mini'
        className='!size-20px !p-0 -me-4px !text-t-secondary hover:!text-t-primary'
        aria-label={t('conversation.history.cliSessions.refresh')}
        loading={isRefreshing}
        icon={<Refresh theme='outline' size='14' />}
        onClick={() => void refresh()}
      />
    </Tooltip>
  );

  return (
    <div className='min-w-0' data-testid='cli-sessions'>
      {renderLabel(t('conversation.history.cliSessions.title'), refreshAction)}
      {!isCollapsed && (
        <div className='flex flex-col gap-2px min-w-0'>
          {hasFailed && <Note>{t('conversation.history.cliSessions.listFailed')}</Note>}
          {/* A short list needs no filter, but one that still hides sessions must stay in reach. */}
          {(sessions.length > PAGE_SIZE || filter) && (
            <div className='px-8px pb-4px'>
              <Input
                size='small'
                allowClear
                value={filter}
                onChange={setFilter}
                placeholder={t('conversation.history.cliSessions.filter')}
                aria-label={t('conversation.history.cliSessions.filter')}
              />
            </div>
          )}
          {found.slice(0, limit).map((session) => {
            const title = session.title || untitled;
            return (
              <SiderItem
                key={session.session_id}
                icon={openingId === session.session_id ? <Spin size={16} /> : <Terminal theme='outline' size='16' />}
                name={title}
                detail={folderName(session.workspace)}
                tooltip={
                  <div className='flex flex-col gap-2px break-all'>
                    <span>{title}</span>
                    <span>{session.workspace}</span>
                    {session.updated_at > 0 && <span>{formatRelativeTime(session.updated_at, i18n.language)}</span>}
                  </div>
                }
                onClick={() => void handleOpen(session)}
              />
            );
          })}
          {found.length > limit && (
            <Button type='text' size='small' onClick={() => setLimit((current) => current + PAGE_SIZE)}>
              {t('conversation.history.cliSessions.showMore')}
            </Button>
          )}
          {words && !found.length && <Note>{t('conversation.history.cliSessions.noMatch')}</Note>}
          {isPartial && <Note>{t('conversation.history.cliSessions.partial')}</Note>}
        </div>
      )}
    </div>
  );
};

export default CliSessions;
