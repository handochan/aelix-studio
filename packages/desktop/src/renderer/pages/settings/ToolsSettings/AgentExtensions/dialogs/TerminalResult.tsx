/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExtensionOperation, TerminalChangeResult, TerminalUnverified } from '@aionui/web-host';
import { Alert } from '@arco-design/web-react';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { needsChecking, processNames } from '../messages';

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
 * that ended well is told as a success only when nothing of that needs a look (`needsChecking`).
 */
const TerminalResult: React.FC<Props> = ({ operation }) => {
  const { t } = useTranslation();
  const { action, phase, terminal: result } = operation;
  const ended = phase === 'completed';
  const doubtful = needsChecking(result);
  const installs = action === 'terminal_install' || action === 'terminal_remove';
  // What an installer left holds the environment; what an extension left is only told.
  const unverifiedKey = (code: TerminalUnverified): string =>
    code === 'PROCESSES_REMAINING' && !result?.held ? 'extensionProcesses' : `unverified.${code}`;
  const processes = processNames(result?.processes, t('settings.agentExtensions.terminal.unnamedProcess'));
  return (
    <div className='flex flex-col gap-8px' data-testid='terminal-result'>
      {result && ended && (
        <Alert
          type={doubtful ? 'warning' : 'success'}
          content={t(`settings.agentExtensions.terminal.result.${doubtful ? 'check' : 'done'}.${action}`)}
          data-testid='terminal-result-done'
        />
      )}
      {result?.exitCode === 3 && (
        <Alert
          type='warning'
          content={t('settings.agentExtensions.terminal.result.manifestUnbound')}
          data-testid='terminal-result-unbound'
        />
      )}
      {result?.cliStarts === false && (
        <Alert
          type='error'
          content={t('settings.agentExtensions.terminal.result.cliBroken')}
          data-testid='terminal-result-broken'
        />
      )}
      {/* No list of packages shows it. A change that failed for it says so already. */}
      {result?.startup && operation.code !== 'STARTUP_CODE' && (
        <Alert
          type='warning'
          content={t('settings.agentExtensions.terminal.errors.STARTUP_CODE')}
          data-testid='terminal-result-startup'
        />
      )}
      {result?.unverified?.map((code) => (
        <Alert
          key={code}
          type='warning'
          content={t(`settings.agentExtensions.terminal.result.${unverifiedKey(code)}`, { processes })}
          data-testid='terminal-result-unverified'
        />
      ))}
      {result && installs && <Changes result={result} ended={ended} />}
      {result?.commit && (
        <span className='text-12px text-t-secondary break-all' data-testid='terminal-result-commit'>
          {t('settings.agentExtensions.terminal.result.commit', { commit: result.commit })}
        </span>
      )}
      {phase === 'failed' && result?.exitCode !== undefined && (
        <span className='text-12px text-t-secondary' data-testid='terminal-result-exit'>
          {t('settings.agentExtensions.terminal.result.exitCode', { code: result.exitCode })}
        </span>
      )}
    </div>
  );
};

export default TerminalResult;
