/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TerminalCliListing, TerminalSelection } from '@aionui/web-host';
import { Alert, Button, Collapse, Spin, Tag } from '@arco-design/web-react';
import { Refresh } from '@icon-park/react';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { failureKey } from '../messages';
import TerminalEnvironment, { type TerminalEnvironmentActions } from './TerminalEnvironment';

type Props = TerminalEnvironmentActions & {
  listing?: TerminalCliListing;
  /** The extension selection of each environment, by its id, as last read. */
  selections: Record<string, TerminalSelection[]>;
  loading: boolean;
  /** The code of a failed read, if the last one failed. */
  failure?: string;
  onRefresh: () => void;
};

/**
 * The extensions of the user's terminal `aelix`, folded by default under a summary line. Studio
 * reads them from files when the screen opens; nothing runs then. A listed environment can be
 * changed (Studio #165): each change, and reading which extensions are on, is confirmed first
 * and runs that environment's own aelix. Studio conversations do not use these extensions.
 * When nothing is found, the places looked in are unfolded.
 */
const TerminalSection: React.FC<Props> = ({ listing, loading, failure, onRefresh, selections, ...actions }) => {
  const { t } = useTranslation();
  const global = listing?.globalExtensions;
  const manageable = listing?.environments.some((environment) => environment.id !== undefined) ?? false;
  return (
    <section
      className='flex flex-col gap-12px px-[12px] md:px-[32px] py-[24px] bg-2 rd-12px md:rd-16px border border-border-2'
      data-testid='terminal-section'
    >
      <div className='flex items-start justify-between gap-12px'>
        <div className='flex min-w-0 flex-col gap-4px'>
          <span className='text-14px font-medium text-t-primary'>{t('settings.agentExtensions.terminal.title')}</span>
          <span className='text-12px text-t-secondary'>{t('settings.agentExtensions.terminal.description')}</span>
        </div>
        <Button
          size='small'
          icon={<Refresh theme='outline' size='14' fill='currentColor' />}
          loading={loading}
          onClick={onRefresh}
          data-testid='terminal-refresh'
        >
          {t('settings.agentExtensions.actions.refresh')}
        </Button>
      </div>
      <Collapse bordered={false} defaultActiveKey={[]} data-testid='terminal-collapse'>
        <Collapse.Item
          name='terminal'
          header={
            listing
              ? t('settings.agentExtensions.terminal.summary', {
                  environments: listing.environments.length,
                  global: listing.globalExtensions.extensions.length,
                })
              : t('settings.agentExtensions.terminal.reading')
          }
        >
          <div className='flex flex-col gap-12px'>
            {failure && <Alert type='warning' content={t(failureKey(failure))} />}
            {!listing && loading && <Spin className='self-center' />}
            {listing && (
              <>
                {(listing.timedOut || listing.truncated) && (
                  <Alert
                    type='info'
                    content={t(
                      listing.timedOut
                        ? 'settings.agentExtensions.terminal.timedOut'
                        : 'settings.agentExtensions.terminal.truncated'
                    )}
                  />
                )}
                {listing.environments.length === 0 ? (
                  <div className='text-13px text-t-secondary' data-testid='terminal-none'>
                    {t('settings.agentExtensions.terminal.none')}
                  </div>
                ) : (
                  listing.environments.map((environment) => (
                    <TerminalEnvironment
                      key={environment.location}
                      environment={environment}
                      selections={environment.id ? selections[environment.id] : undefined}
                      {...actions}
                    />
                  ))
                )}
                <div className='flex flex-col gap-6px' data-testid='terminal-global'>
                  <span className='text-13px text-t-primary'>
                    {t('settings.agentExtensions.terminal.globalTitle', { location: global?.location ?? '' })}
                  </span>
                  {global?.status === 'unreadable' ? (
                    <span className='text-12px text-t-secondary'>
                      {t('settings.agentExtensions.terminal.globalUnreadable')}
                    </span>
                  ) : global?.status !== 'listed' || global.extensions.length === 0 ? (
                    <span className='text-12px text-t-secondary'>
                      {t('settings.agentExtensions.terminal.globalEmpty')}
                    </span>
                  ) : (
                    <div className='flex flex-wrap gap-6px'>
                      {global.extensions.map((extension) => (
                        <Tag key={extension.name} size='small' bordered>
                          {extension.name} · {t(`settings.agentExtensions.terminal.kinds.${extension.kind}`)}
                        </Tag>
                      ))}
                    </div>
                  )}
                  {manageable && global?.status === 'listed' && global.extensions.length > 0 && (
                    <span className='text-12px text-t-secondary' data-testid='terminal-global-hint'>
                      {t('settings.agentExtensions.terminal.globalHint')}
                    </span>
                  )}
                  {global?.truncated && (
                    <span className='text-12px text-t-secondary'>
                      {t('settings.agentExtensions.terminal.truncatedGlobal')}
                    </span>
                  )}
                </div>
                <Collapse
                  bordered={false}
                  defaultActiveKey={listing.environments.length === 0 ? ['searched'] : []}
                  data-testid='terminal-searched'
                >
                  <Collapse.Item name='searched' header={t('settings.agentExtensions.terminal.searched')}>
                    <ul className='m-0 ps-16px text-12px font-mono text-t-secondary'>
                      {listing.searched.map((place) => (
                        <li key={place} className='break-all'>
                          {place}
                        </li>
                      ))}
                    </ul>
                  </Collapse.Item>
                </Collapse>
              </>
            )}
          </div>
        </Collapse.Item>
      </Collapse>
    </section>
  );
};

export default TerminalSection;
