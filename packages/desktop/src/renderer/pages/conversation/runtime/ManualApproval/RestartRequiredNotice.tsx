/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { useAcpRuntimeRestart } from '@/renderer/components/agent/AcpRuntimeRestartButton';
import { Alert, Button } from '@arco-design/web-react';
import React from 'react';
import { useTranslation } from 'react-i18next';

/**
 * Shown while the Host refuses prompts after a Stop it could not confirm. The wording is that of the
 * refusal a prompt would get, and restarting the agent is the only way out.
 */
const RestartRequiredNotice: React.FC<{ conversation_id: string }> = ({ conversation_id }) => {
  const { t } = useTranslation();
  const { restart, restarting } = useAcpRuntimeRestart({ conversation_id });
  return (
    <Alert
      type='warning'
      className='mb-8px'
      data-testid='agent-restart-required'
      title={t('conversation.agentError.codes.AIONUI_STATE_INCONSISTENT.title')}
      content={t('conversation.agentError.resolution.reconnect_agent')}
      action={
        <Button
          size='mini'
          type='primary'
          loading={restarting}
          onClick={() => void restart().catch((): void => undefined)}
        >
          {t('agent.runtimeRestart.tooltip')}
        </Button>
      }
    />
  );
};

export default RestartRequiredNotice;
