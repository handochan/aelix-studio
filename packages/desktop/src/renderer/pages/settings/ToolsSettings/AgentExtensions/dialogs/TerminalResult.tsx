/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExtensionOperation, TerminalChangeResult } from '@aionui/web-host';
import { Alert, Collapse } from '@arco-design/web-react';
import React from 'react';
import { useTranslation } from 'react-i18next';

type Props = { operation: ExtensionOperation };

/** What changed in the environment, or that nothing did, or that it is not known. */
const Changes: React.FC<{ result: TerminalChangeResult; ended: boolean }> = ({ result, ended }) => {
  const { t } = useTranslation();
  // An environment that could not be read after the change lists nothing: not "no change".
  if (result.changes.length === 0 && result.unverified?.includes('AFTER_UNREADABLE')) return null;
  return (
    <div className='flex flex-col gap-4px'>
      <span className='text-13px text-t-primary'>{t('settings.agentExtensions.terminal.result.changes')}</span>
      {result.changes.length === 0 ? (
        <span className='text-12px text-t-secondary'>{t('settings.agentExtensions.terminal.result.noChanges')}</span>
      ) : (
        <ul className='m-0 ps-16px text-12px text-t-secondary' data-testid='terminal-result-changes'>
          {result.changes.map((change) => (
            <li key={change.name} className='break-words'>
              {change.name}{' '}
              {change.before === null
                ? t('settings.agentExtensions.terminal.result.added', { version: change.after ?? '' })
                : change.after === null
                  ? t('settings.agentExtensions.terminal.result.removed', { version: change.before })
                  : t('settings.agentExtensions.terminal.result.changed', {
                      before: change.before,
                      after: change.after,
                    })}
            </li>
          ))}
        </ul>
      )}
      {!ended && result.changes.length > 0 && (
        <span className='text-12px text-t-secondary'>{t('settings.agentExtensions.terminal.result.noRollback')}</span>
      )}
    </div>
  );
};

/**
 * What a terminal CLI change did (Studio #165), told as it is: Studio cannot check or undo it
 * there, so it shows what changed in that environment (failures included), the exit code of a
 * failed `aelix`, whether that `aelix` still starts, and what could not be established. A change
 * that ended well is shown as a success only when nothing of that is in doubt.
 */
const TerminalResult: React.FC<Props> = ({ operation }) => {
  const { t } = useTranslation();
  const { action, phase, terminal: result, detail } = operation;
  const ended = phase === 'completed';
  const doubtful = result?.cliStarts === false || (result?.unverified?.length ?? 0) > 0;
  return (
    <div className='flex flex-col gap-8px' data-testid='terminal-result'>
      {result && ended && (
        <Alert
          type={doubtful ? 'info' : 'success'}
          content={t(`settings.agentExtensions.terminal.result.done.${action}`)}
          data-testid='terminal-result-done'
        />
      )}
      {result?.exitCode === 3 && (
        <Alert type='info' content={t('settings.agentExtensions.terminal.result.manifestUnbound')} />
      )}
      {result?.cliStarts === false && (
        <Alert
          type='error'
          content={t('settings.agentExtensions.terminal.result.cliBroken')}
          data-testid='terminal-result-broken'
        />
      )}
      {result?.unverified?.map((code) => (
        <Alert
          key={code}
          type='warning'
          content={t(`settings.agentExtensions.terminal.result.unverified.${code}`)}
          data-testid='terminal-result-unverified'
        />
      ))}
      {result && (action === 'terminal_install' || action === 'terminal_remove') && (
        <Changes result={result} ended={ended} />
      )}
      {phase === 'failed' && result?.exitCode !== undefined && (
        <span className='text-12px text-t-secondary' data-testid='terminal-result-exit'>
          {t('settings.agentExtensions.terminal.result.exitCode', { code: result.exitCode })}
        </span>
      )}
      {phase === 'failed' && detail && detail.length > 0 && (
        <Collapse bordered={false}>
          <Collapse.Item name='detail' header={t('settings.agentExtensions.runtime.details')}>
            <pre className='m-0 max-h-160px overflow-auto whitespace-pre-wrap break-all text-12px text-t-secondary'>
              {detail.join('\n')}
            </pre>
          </Collapse.Item>
        </Collapse>
      )}
    </div>
  );
};

export default TerminalResult;
