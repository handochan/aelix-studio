/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TerminalCliEnvironment, TerminalCliExtension, TerminalSelection } from '@aionui/web-host';
import { Alert, Button, Switch, Tag } from '@arco-design/web-react';
import { Delete, Plus, Search } from '@icon-park/react';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { offAndLocked } from '../InstallSettings';
import { processNames } from '../messages';

/** Status tags in the theme's meaning colors: read, nothing to read, could not read. */
const STATUS_CLASS: Record<TerminalCliEnvironment['status'], string> = {
  listed: '!bg-success-light-1 !text-success-6',
  not_a_venv: '!bg-fill-2 !text-t-secondary',
  unresolved_launcher: '!bg-fill-2 !text-t-secondary',
  no_cli: '!bg-fill-2 !text-t-secondary',
  unreadable: '!bg-warning-light-1 !text-warning-6',
};

/** Warning tags (issue codes, a list cut short). */
export const WARNING_CLASS = '!bg-warning-light-1 !text-warning-6';

export type TerminalEnvironmentActions = {
  /** No change may start now (another one runs). */
  busy: boolean;
  onInstall: (environment: TerminalCliEnvironment) => void;
  onRemove: (environment: TerminalCliEnvironment, extension: TerminalCliExtension) => void;
  onCheckState: (environment: TerminalCliEnvironment) => void;
  onSetEnabled: (environment: TerminalCliEnvironment, row: TerminalSelection, enabled: boolean) => void;
  /** Let an environment take changes again although something still runs there (`heldBy`). */
  onRelease: (environment: TerminalCliEnvironment) => void;
};

type Props = TerminalEnvironmentActions & {
  environment: TerminalCliEnvironment;
  /** What the last state read or change of this environment gave, if any. */
  selections?: TerminalSelection[];
};

/**
 * One place the terminal CLI was found. A `listed` environment can be changed (Studio #165):
 * install into it, remove an extension, and, once its state was read on request, turn
 * extensions off or on. Each change asks first; reading the state starts that CLI too, so it
 * runs only when the user asks. While something an installer left there still runs, it takes
 * no change unless the user unlocks it. Any other place says why Studio cannot change it.
 */
const TerminalEnvironment: React.FC<Props> = ({
  environment,
  selections,
  busy: running,
  onInstall,
  onRemove,
  onCheckState,
  onSetEnabled,
  onRelease,
}) => {
  const { t } = useTranslation();
  const manageable = environment.status === 'listed' && environment.id !== undefined;
  const { heldBy, location } = environment;
  const busy = running || heldBy !== undefined;
  /** A button's text, and for a screen reader also what it is about: every environment has the same buttons. */
  const labelled = (key: string, about = location): { 'aria-label': string } => ({
    'aria-label': `${t(key)}: ${about}`,
  });
  return (
    <div
      className='flex flex-col gap-8px px-16px py-12px bg-1 rd-8px border border-border-2'
      data-testid='terminal-environment'
    >
      <div className='flex flex-wrap items-center gap-8px'>
        <span dir='ltr' className='text-13px font-mono text-t-primary break-all'>
          {location}
        </span>
        <Tag size='small' className={STATUS_CLASS[environment.status]} data-testid='terminal-status'>
          {t(`settings.agentExtensions.terminal.status.${environment.status}`)}
        </Tag>
        {environment.foundBy.map((by) => (
          <Tag key={by} size='small' bordered>
            {t(`settings.agentExtensions.terminal.foundBy.${by}`)}
          </Tag>
        ))}
        {environment.nativeVersion && (
          <span className='text-12px text-t-secondary'>
            {t('settings.agentExtensions.terminal.nativeVersion', { version: environment.nativeVersion })}
          </span>
        )}
        {manageable && (
          <div className='ms-auto flex flex-wrap gap-8px'>
            <Button
              size='small'
              icon={<Search theme='outline' size='14' fill='currentColor' />}
              disabled={busy}
              onClick={() => onCheckState(environment)}
              {...labelled('settings.agentExtensions.terminal.actions.checkState')}
              data-testid='terminal-check-state'
            >
              {t('settings.agentExtensions.terminal.actions.checkState')}
            </Button>
            <Button
              size='small'
              type='primary'
              icon={<Plus theme='outline' size='14' fill='currentColor' />}
              disabled={busy}
              onClick={() => onInstall(environment)}
              {...labelled('settings.agentExtensions.terminal.actions.install')}
              data-testid='terminal-install'
            >
              {t('settings.agentExtensions.terminal.actions.install')}
            </Button>
          </div>
        )}
      </div>
      {environment.launchers.length > 0 && (
        <div className='text-12px text-t-secondary break-all'>
          {t('settings.agentExtensions.terminal.launchers', { launchers: environment.launchers.join(', ') })}
        </div>
      )}
      {heldBy && (
        <Alert
          type='warning'
          content={t('settings.agentExtensions.terminal.held', {
            processes: processNames(heldBy.processes, t('settings.agentExtensions.terminal.unnamedProcess')),
          })}
          action={
            <Button
              size='small'
              disabled={running}
              onClick={() => onRelease(environment)}
              {...labelled('settings.agentExtensions.terminal.actions.release')}
              data-testid='terminal-release'
            >
              {t('settings.agentExtensions.terminal.actions.release')}
            </Button>
          }
          data-testid='terminal-held'
        />
      )}
      {!manageable && environment.status !== 'no_cli' && environment.status !== 'unreadable' && (
        <div className='text-12px text-t-secondary' data-testid='terminal-unmanaged'>
          {t('settings.agentExtensions.terminal.unmanaged')}
        </div>
      )}
      {environment.status === 'listed' &&
        (environment.extensions.length === 0 ? (
          <div className='text-12px text-t-secondary'>{t('settings.agentExtensions.terminal.noExtensions')}</div>
        ) : (
          <ul className='m-0 flex flex-col gap-4px ps-0 list-none'>
            {environment.extensions.map((extension) => (
              <li
                key={`${extension.name}:${extension.distribution}`}
                className='flex flex-wrap items-center gap-8px text-13px'
                data-testid='terminal-extension'
              >
                <span className='text-t-primary'>{extension.name}</span>
                <span className='text-12px text-t-secondary'>
                  {extension.distribution} {extension.version}
                </span>
                {manageable && (
                  <Button
                    size='mini'
                    type='text'
                    status='danger'
                    icon={<Delete theme='outline' size='12' fill='currentColor' />}
                    disabled={busy}
                    onClick={() => onRemove(environment, extension)}
                    {...labelled('settings.agentExtensions.actions.remove', `${extension.name}, ${location}`)}
                    data-testid='terminal-remove'
                  >
                    {t('settings.agentExtensions.actions.remove')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ))}
      {manageable && selections && (
        <div className='flex flex-col gap-6px pt-8px border-t border-border-2' data-testid='terminal-selections'>
          <span className='text-12px text-t-secondary'>{t('settings.agentExtensions.terminal.selectionsHint')}</span>
          {selections.length === 0 ? (
            <span className='text-12px text-t-secondary'>{t('settings.agentExtensions.terminal.noSelections')}</span>
          ) : (
            <ul className='m-0 flex flex-col gap-6px ps-0 list-none'>
              {selections.map((row) => {
                const locked = busy || row.refusal !== null;
                // What a run does now, for a row that cannot be switched: its saved value need not apply.
                const on = row.refusal === null ? row.on : row.inForce;
                // The list above names an extension by its entry point, native mostly by its plugin id.
                const names = row.identities.filter(
                  (name) =>
                    name !== row.label &&
                    environment.extensions.some((extension) => [extension.name, extension.distribution].includes(name))
                );
                return (
                  <li
                    key={row.key}
                    className='flex flex-wrap items-center gap-8px text-13px'
                    data-testid='terminal-selection'
                  >
                    <label className='flex items-center gap-8px text-t-primary'>
                      <Switch
                        size='small'
                        checked={on}
                        disabled={locked}
                        className={offAndLocked(on, locked)}
                        onChange={(enabled) => onSetEnabled(environment, row, enabled)}
                        data-testid='terminal-selection-switch'
                      />
                      {row.label}
                    </label>
                    {names.length > 0 && <span className='text-12px text-t-secondary'>{names.join(', ')}</span>}
                    {/* aelix's own words: why it does not change this one, or what is wrong with it. */}
                    {row.refusal && <span className='text-12px text-t-secondary break-words'>{row.refusal}</span>}
                    {row.problem && (
                      <Tag size='small' className={WARNING_CLASS}>
                        {row.problem}
                      </Tag>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      {(environment.issues.length > 0 || environment.truncated) && (
        <div className='flex flex-wrap gap-6px'>
          {environment.issues.map((issue) => (
            <Tag key={issue} size='small' className={WARNING_CLASS} data-testid='terminal-warning'>
              {t(`settings.agentExtensions.terminal.issues.${issue}`)}
            </Tag>
          ))}
          {environment.truncated && (
            <Tag size='small' className={WARNING_CLASS} data-testid='terminal-warning'>
              {t('settings.agentExtensions.terminal.truncatedDistributions')}
            </Tag>
          )}
        </div>
      )}
    </div>
  );
};

export default TerminalEnvironment;
