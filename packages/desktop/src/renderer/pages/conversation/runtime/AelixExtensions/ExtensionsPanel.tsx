/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { useAcpRuntimeRestart } from '@/renderer/components/agent/AcpRuntimeRestartButton';
import type { ExtensionOverride, SessionExtension } from '@/renderer/services/runtime/NativeResources';
import { Alert, Button, Radio, Spin, Tag } from '@arco-design/web-react';
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import AvailabilityNotice, {
  UpdateRequired,
  WriteNotice,
  writeBlockedText,
} from '../AelixSessionControls/AvailabilityNotice';
import { KEY } from '../AelixSessionControls/labels';
import type { AelixSessionControls } from '../AelixSessionControls/useAelixSessionControls';
import { AGENT_STOPPED } from './notice';
import { useInstalledExtensions } from './useInstalledExtensions';

/** State tags in the theme's meaning colors, as the extension settings use them. */
const STATE_CLASS: Partial<Record<SessionExtension['state'], string>> = {
  active: '!bg-success-light-1 !text-success-6',
  unavailable: '!bg-warning-light-1 !text-warning-6',
  error: '!bg-danger-light-1 !text-danger-6',
};

type RowProps = {
  row: SessionExtension;
  name: string;
  /** The app default now. It can be newer than the one the agent was started with. */
  appDefault: boolean | null;
  /** The choice being applied, shown until the outcome is known. */
  pending?: ExtensionOverride;
  disabled: boolean;
  onChange: (value: ExtensionOverride) => void;
};

const ExtensionRow: React.FC<RowProps> = ({ row, name, appDefault, pending, disabled, onChange }) => {
  const { t } = useTranslation();
  // An extension that is not installed can only drop the choice made for it.
  const installed = row.state !== 'unavailable';
  return (
    <div className='flex flex-col gap-4px' data-testid={`aelix-extension-${row.extensionId}`}>
      <div className='flex flex-wrap items-center gap-8px'>
        <span className='min-w-0 break-all text-13px text-t-primary'>{name}</span>
        <Tag size='small' className={STATE_CLASS[row.state]} data-testid='aelix-extension-state'>
          {t(`${KEY}.extensions.state.${row.state}`, { code: row.reason ?? '' })}
        </Tag>
      </div>
      <Radio.Group
        type='button'
        size='mini'
        value={pending ?? row.override}
        disabled={disabled}
        onChange={onChange}
        aria-label={name}
      >
        <Radio value='inherit'>
          {appDefault === null
            ? t(`${KEY}.extensions.inheritUnknown`)
            : t(`${KEY}.extensions.inherit`, { value: t(appDefault ? `${KEY}.row.on` : `${KEY}.row.off`) })}
        </Radio>
        <Radio value='on' disabled={disabled || !installed}>
          {t(`${KEY}.extensions.on`)}
        </Radio>
        <Radio value='off' disabled={disabled || !installed}>
          {t(`${KEY}.extensions.off`)}
        </Radio>
      </Radio.Group>
    </div>
  );
};

/** "This conversation's extensions": follow the app default, or on or off for this conversation only. */
const ExtensionsPanel: React.FC<{ controls: AelixSessionControls }> = ({ controls }) => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { availability, extensions, notice } = controls;
  const installed = useInstalledExtensions();
  const { restart, restarting } = useAcpRuntimeRestart({ conversation_id: controls.conversationId });
  const [pending, setPending] = useState<{ id: string; value: ExtensionOverride } | null>(null);
  const blocked = writeBlockedText(t, controls);

  if (availability.kind !== 'ready') return <AvailabilityNotice controls={controls} />;
  if (!availability.capabilities.extensionsList || !availability.capabilities.extensionsSet) return <UpdateRequired />;

  const rows = extensions?.extensions ?? [];
  const appDefaultOf = (row: SessionExtension) =>
    row.defaultEnabled === null ? null : (installed?.byId.get(row.extensionId)?.defaultEnabled ?? row.defaultEnabled);
  // A running agent keeps the installed set and the defaults it was started with.
  const outdated =
    installed !== undefined &&
    extensions !== undefined &&
    (installed.generation !== extensions.generation || rows.some((row) => appDefaultOf(row) !== row.defaultEnabled));

  const change = async (row: SessionExtension, name: string, value: ExtensionOverride) => {
    if (!extensions) return;
    setPending({ id: row.extensionId, value });
    await controls.changeExtension(extensions.bindingId, row.extensionId, value, name);
    setPending(null);
  };
  const reconnect = async () => {
    try {
      await restart();
    } catch {
      return; // It has already told the user.
    }
    controls.dismissNotice();
    await controls.refresh();
  };
  // Below the text: beside it, the button would leave a column too narrow to read in this panel.
  const askToReconnect = (text: string) => (
    <div className='flex flex-col items-start gap-6px'>
      {text}
      <Button
        size='mini'
        loading={restarting}
        disabled={controls.writing !== null || controls.writeBlocked === 'busy'}
        onClick={() => void reconnect()}
        data-testid='aelix-extensions-reconnect'
      >
        {t('agent.runtimeRestart.tooltip')}
      </Button>
    </div>
  );

  return (
    <div className='flex flex-col gap-10px' data-testid='aelix-extensions-panel'>
      <div className='text-12px text-t-secondary' data-testid='aelix-extensions-effect'>
        {t(`${KEY}.extensions.effect`)}
      </div>
      {controls.writing && (
        <div className='flex items-center gap-8px text-12px text-t-secondary' data-testid='aelix-controls-writing'>
          <Spin size={14} />
          {t(`${KEY}.status.applying`)}
        </div>
      )}
      {notice?.key === AGENT_STOPPED ? (
        <Alert
          type='error'
          data-testid='aelix-extensions-agent-stopped'
          content={askToReconnect(t(`${KEY}.notice.${AGENT_STOPPED}`))}
        />
      ) : (
        <WriteNotice notice={notice} onClose={controls.dismissNotice} />
      )}
      {controls.extensionsFailure && notice?.key !== AGENT_STOPPED && (
        <Alert
          type='error'
          data-testid='aelix-extensions-read-failed'
          content={t(`${KEY}.status.readFailed`)}
          action={
            <Button size='mini' onClick={() => void controls.refresh()}>
              {t(`${KEY}.action.retry`)}
            </Button>
          }
        />
      )}
      {outdated && (
        <Alert
          type='warning'
          data-testid='aelix-extensions-outdated'
          content={askToReconnect(t(`${KEY}.extensions.outdated`))}
        />
      )}
      {extensions && rows.length === 0 && (
        <div className='text-12px text-t-secondary'>{t(`${KEY}.extensions.empty`)}</div>
      )}
      <div className='flex flex-col gap-10px max-h-280px overflow-auto' data-testid='aelix-extensions-list'>
        {rows.map((row) => {
          const name = installed?.byId.get(row.extensionId)?.name ?? row.extensionId;
          return (
            <ExtensionRow
              key={row.extensionId}
              row={row}
              name={name}
              appDefault={appDefaultOf(row)}
              pending={pending?.id === row.extensionId ? pending.value : undefined}
              disabled={blocked !== null || restarting}
              onChange={(value) => void change(row, name, value)}
            />
          );
        })}
      </div>
      {blocked && !controls.writing && (
        <div className='text-12px text-t-secondary' data-testid='aelix-controls-blocked'>
          {blocked}
        </div>
      )}
      <div>
        <Button
          size='mini'
          type='text'
          data-testid='aelix-extensions-settings'
          onClick={() => {
            controls.openPanel(null);
            void navigate('/settings/tools');
          }}
        >
          {t(`${KEY}.extensions.settings`)}
        </Button>
      </div>
    </div>
  );
};

export default ExtensionsPanel;
