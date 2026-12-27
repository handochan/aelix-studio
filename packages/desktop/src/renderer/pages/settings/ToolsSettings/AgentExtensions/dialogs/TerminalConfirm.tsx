/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { Alert, Modal } from '@arco-design/web-react';
import React from 'react';
import { useTranslation } from 'react-i18next';
import type { TerminalQuestion } from './questions';

type Props = { question?: TerminalQuestion };

/**
 * The confirmation before each change to the user's terminal CLI, and before reading its state
 * (Studio #165; ADR A8: consent at every press). It says what is done where and what runs for
 * it. Turning an extension off or on, and reading the state, run that CLI with the extensions
 * installed in it (2026-12-27 user decision): the text says so plainly. Studio can neither
 * check nor undo a change there; reading the state changes nothing. Unlocking an environment
 * names what still runs there and what can go wrong.
 */
const TerminalConfirm: React.FC<Props> = ({ question }) => {
  const { t } = useTranslation();
  const change = question?.change;
  const kind = change?.kind ?? 'install';
  const runs = kind === 'disable' || kind === 'enable' ? 'change' : kind;
  return (
    <Modal
      unmountOnExit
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
          {t(`settings.agentExtensions.terminal.confirm.body.${kind}`, { subject: change?.subject ?? '' })}
        </span>
        <span className='text-12px font-mono text-t-secondary break-all' data-testid='terminal-confirm-location'>
          {change?.location}
        </span>
        <Alert
          type='warning'
          content={t(`settings.agentExtensions.terminal.confirm.runs.${runs}`)}
          data-testid='terminal-confirm-runs'
        />
        {kind !== 'state' && kind !== 'release' && (
          <span className='text-12px text-t-secondary'>{t('settings.agentExtensions.terminal.confirm.noUndo')}</span>
        )}
      </div>
    </Modal>
  );
};

export default TerminalConfirm;
