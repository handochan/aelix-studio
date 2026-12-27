/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExtensionOperation } from '@aionui/web-host';
import { Alert, Button, Collapse, Modal, Steps } from '@arco-design/web-react';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { detailNamesPackage, needsChecking, operationFailureKey } from '../messages';
import { isFinished } from '../state/operation';
import { firstClicksOnly } from './questions';
import TerminalResult from './TerminalResult';

/** The stages a change goes through, in order; progress shows the stage only (no R8, A10). */
const STAGES = ['checking', 'preparing', 'installing', 'verifying', 'switched'] as const;
/** A terminal CLI change has no generation to prepare or switch to (Studio #165). */
const TERMINAL_STAGES = ['checking', 'installing', 'verifying', 'completed'] as const;
/** Reading the terminal state changes nothing. */
const STATE_STAGES = ['checking', 'verifying', 'completed'] as const;

const stagesOf = (action: ExtensionOperation['action']): readonly string[] =>
  action === 'terminal_state' ? STATE_STAGES : action.startsWith('terminal_') ? TERMINAL_STAGES : STAGES;

type Props = {
  operation?: ExtensionOperation;
  /** What can follow a failure (ask again, reconcile, …), shown once the change has ended. */
  followUps?: React.ReactNode;
  onCancel: () => void;
  onClose: () => void;
};

/** Text of the helper or the installer, folded away under a header of the screen's own. */
const Folded: React.FC<{ name: string; header: string; text: string }> = ({ name, header, text }) => (
  <Collapse bordered={false}>
    <Collapse.Item name={name} header={header}>
      <pre className='m-0 max-h-240px overflow-auto whitespace-pre-wrap break-all text-12px text-t-secondary'>
        {text}
      </pre>
    </Collapse.Item>
  </Collapse>
);

/**
 * A running change and how it ended: the stages, a cancel button while it runs, and on failure
 * the text for its code with the end of the installer output folded away.
 */
const OperationView: React.FC<Props> = ({ operation, followUps, onCancel, onClose }) => {
  const { t } = useTranslation();
  if (!operation) return null;
  const finished = isFinished(operation);
  const { phase } = operation;
  const succeeded = phase === 'switched' || phase === 'already_latest' || phase === 'completed';
  const terminal = operation.action.startsWith('terminal_');
  const stages = stagesOf(operation.action);
  // A change that needs a look is not one whose stages all went well.
  const staged = !finished || (succeeded && !needsChecking(operation.terminal));
  // Stopped before that, or while it only asked that CLI something, a change left nothing.
  const installerRan =
    operation.terminal && (operation.action === 'terminal_install' || operation.action === 'terminal_remove');
  // Arco counts steps from 1: the stage in progress, or one past the last when all are done.
  const step = succeeded ? stages.length + 1 : stages.indexOf(operation.phase) + 1;
  return (
    <Modal
      {...firstClicksOnly}
      visible
      style={{ maxWidth: '92vw' }}
      title={t(`settings.agentExtensions.progress.title.${operation.action}`)}
      closable={finished}
      maskClosable={false}
      onCancel={finished ? onClose : undefined}
      footer={
        finished ? (
          <>
            {followUps}
            <Button type='primary' onClick={onClose} data-testid='operation-close'>
              {t('settings.agentExtensions.actions.close')}
            </Button>
          </>
        ) : (
          <Button onClick={onCancel} data-testid='operation-cancel'>
            {t('settings.agentExtensions.progress.cancel')}
          </Button>
        )
      }
    >
      <div className='flex flex-col gap-16px' data-testid='operation-view'>
        {staged && (
          <Steps size='small' current={Math.max(step, 1)} data-testid='operation-steps'>
            {stages.map((stage) => (
              <Steps.Step key={stage} title={t(`settings.agentExtensions.progress.phases.${stage}`)} />
            ))}
          </Steps>
        )}
        {operation.phase === 'switched' && (
          <Alert type='success' content={t('settings.agentExtensions.progress.switched')} />
        )}
        {phase === 'already_latest' && (
          <Alert type='info' content={t('settings.agentExtensions.progress.alreadyLatest')} />
        )}
        {operation.phase === 'cancelled' && (
          <Alert
            type='info'
            content={t(
              installerRan
                ? 'settings.agentExtensions.terminal.result.cancelled'
                : 'settings.agentExtensions.progress.cancelled'
            )}
          />
        )}
        {operation.phase === 'failed' && (
          <Alert
            type='error'
            content={
              <div className='flex flex-col gap-4px'>
                <span>
                  {t(
                    operation.gitDiagnostic
                      ? `settings.agentExtensions.gitDiagnostic.${operation.gitDiagnostic}`
                      : operationFailureKey(operation)
                  )}
                </span>
                {operation.gitDiagnostic && operation.gitStep && (
                  <span data-testid='operation-git-step'>
                    {t(`settings.agentExtensions.gitStep.${operation.gitStep}`)}
                  </span>
                )}
              </div>
            }
            data-testid='operation-failure'
          />
        )}
        {finished && terminal && <TerminalResult operation={operation} />}
        {/* What is left in a terminal environment has to be repaired by hand: its reasons are always shown. */}
        {operation.phase === 'failed' && operation.detail && (terminal || detailNamesPackage(operation.code)) && (
          <Folded
            name='detail'
            header={t('settings.agentExtensions.runtime.details')}
            text={operation.detail.join('\n')}
          />
        )}
        {finished && !operation.gitDiagnostic && operation.output && (
          <Folded name='output' header={t('settings.agentExtensions.progress.output')} text={operation.output} />
        )}
      </div>
    </Modal>
  );
};

export default OperationView;
