/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { useAcpRuntimeRestart } from '@/renderer/components/agent/AcpRuntimeRestartButton';
import { Alert, Button } from '@arco-design/web-react';
import React, { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

type RestartRequiredNoticeProps = {
  conversation_id: string;
  /** The Host refuses prompts after a Stop it could not confirm, or the agent is gone. */
  required: boolean;
  /** What happened, if it was not that Stop. */
  reason?: string;
  /** Takes the focus from the restart button when this notice goes. Keep it stable between renders. */
  returnFocus: () => void;
};

const Notice: React.FC<
  Pick<RestartRequiredNoticeProps, 'reason' | 'returnFocus'> & ReturnType<typeof useAcpRuntimeRestart>
> = ({ reason, restart, restarting, returnFocus }) => {
  const { t } = useTranslation();
  const buttonRef = useRef<HTMLButtonElement>(null);

  // This cleanup runs while the button is still on the page, so its focus can be seen and handed over.
  useLayoutEffect(() => {
    const button = buttonRef.current;
    return () => {
      if (button && document.activeElement === button) returnFocus();
    };
  }, [returnFocus]);

  return (
    <Alert
      type='warning'
      className='mb-8px'
      data-testid='agent-restart-required'
      title={reason ? undefined : t('conversation.agentError.codes.AIONUI_STATE_INCONSISTENT.title')}
      content={reason ?? t('conversation.agentError.resolution.reconnect_agent')}
      action={
        <Button
          ref={buttonRef}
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

/**
 * Offers the restart that lets the Host take prompts again, in the wording of the refusal a prompt would get.
 * It stays while its own restart runs, so that the button shows the progress and keeps the focus.
 */
const RestartRequiredNotice: React.FC<RestartRequiredNoticeProps> = ({
  conversation_id,
  required,
  reason,
  returnFocus,
}) => {
  const runtimeRestart = useAcpRuntimeRestart({ conversation_id });
  // The reason is over as soon as the agent runs again, which can be before its restart has finished.
  const lastReason = useRef(reason);
  if (required) lastReason.current = reason;
  return required || runtimeRestart.restarting ? (
    <Notice {...runtimeRestart} reason={lastReason.current} returnFocus={returnFocus} />
  ) : null;
};

export default RestartRequiredNotice;
