/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { Alert, Modal } from '@arco-design/web-react';
import React, { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { processNames } from '../messages';
import { firstClicksOnly, type TerminalQuestion } from './questions';

type Props = { question?: TerminalQuestion };

/**
 * The confirmation before each change to the user's terminal CLI, and before reading its state
 * (Studio #165; ADR A8: consent at every press). It says what is done where and what runs for
 * it. Turning an extension off or on, and reading the state, run that CLI with the extensions
 * installed in it (2026-12-27 user decision): the text says so plainly, and that the setting is
 * one for every terminal `aelix`; an install names the other environments it may reach, and for a
 * repository Studio checks out itself it says that Studio's Git and a build run first, and what
 * that Git may use of the user's. A removal names the package and what else goes with it. Studio
 * can neither check nor undo a change there; reading the state changes nothing. Unlocking an
 * environment names what still runs there and what can go wrong.
 */
const TerminalConfirm: React.FC<Props> = ({ question }) => {
  const { t } = useTranslation();
  // What was asked last stays on the dialog while it closes.
  const asked = useRef(question);
  if (question) asked.current = question;
  const change = asked.current?.change;
  const kind = change?.kind ?? 'install';
  const switches = kind === 'disable' || kind === 'enable';
  const subject = change?.processes
    ? processNames(change.processes, t('settings.agentExtensions.terminal.unnamedProcess'))
    : (change?.subject ?? '');
  return (
    <Modal
      {...firstClicksOnly}
      unmountOnExit
      style={{ maxWidth: '92vw' }}
      visible={question !== undefined}
      title={t(`settings.agentExtensions.terminal.confirm.title.${kind}`)}
      okText={t(`settings.agentExtensions.terminal.confirm.ok.${kind}`)}
      cancelText={t('settings.agentExtensions.actions.cancel')}
      okButtonProps={kind === 'remove' ? { status: 'danger' } : kind === 'release' ? { status: 'warning' } : undefined}
      onOk={() => question?.answer(true)}
      onCancel={() => question?.answer(false)}
      data-testid='terminal-confirm'
      data-open={question !== undefined}
    >
      <div className='flex flex-col gap-12px'>
        <span className='text-13px text-t-primary break-words'>
          {t(`settings.agentExtensions.terminal.confirm.body.${kind}`, { subject })}
        </span>
        <span
          dir='ltr'
          className='text-12px font-mono text-t-secondary break-all'
          data-testid='terminal-confirm-location'
        >
          {change?.location}
        </span>
        {change?.index && (
          <span className='text-12px text-t-secondary break-all' data-testid='terminal-confirm-index'>
            {t('settings.agentExtensions.install.indexUrl')}: <bdi>{change.index}</bdi>
          </span>
        )}
        {change?.others && change.others.length > 0 && (
          <span className='text-13px text-t-primary break-words' data-testid='terminal-confirm-others'>
            {t('settings.agentExtensions.terminal.confirm.alsoInstalls', { locations: change.others.join(', ') })}
          </span>
        )}
        {change?.removes && (
          <span className='text-13px text-t-primary break-words' data-testid='terminal-confirm-removes'>
            {t('settings.agentExtensions.terminal.confirm.package', { package: change.removes.package })}{' '}
            {change.removes.others.length > 0 &&
              t('settings.agentExtensions.terminal.confirm.alsoRemoved', {
                extensions: change.removes.others.join(', '),
              })}
          </span>
        )}
        {switches && (
          <span className='text-13px text-t-primary' data-testid='terminal-confirm-shared'>
            {t('settings.agentExtensions.terminal.confirm.shared')}
          </span>
        )}
        <Alert
          type='warning'
          content={t(
            `settings.agentExtensions.terminal.confirm.runs.${switches ? 'change' : change?.checkout ? 'checkout' : kind}`
          )}
          data-testid='terminal-confirm-runs'
        />
        {change?.checkout?.privateGit && (
          <Alert
            type='warning'
            content={t('settings.agentExtensions.terminal.confirm.privateGit')}
            data-testid='terminal-confirm-private-git'
          />
        )}
        {kind !== 'state' && kind !== 'release' && (
          <span className='text-12px text-t-secondary'>{t('settings.agentExtensions.terminal.confirm.noUndo')}</span>
        )}
      </div>
    </Modal>
  );
};

export default TerminalConfirm;
