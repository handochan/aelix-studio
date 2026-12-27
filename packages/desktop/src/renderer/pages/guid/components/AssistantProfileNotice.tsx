/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { useOpenAssistant } from '@/renderer/hooks/assistant/useOpenAssistant';
import { Alert, Button } from '@arco-design/web-react';
import React from 'react';
import { useTranslation } from 'react-i18next';

type AssistantProfileNoticeProps = {
  assistantId: string;
  /** Why the assistant's profile holds Send back. */
  reason: string;
};

/** Says why the selected assistant cannot start a chat, and leads to the settings that fix it. */
const AssistantProfileNotice: React.FC<AssistantProfileNoticeProps> = ({ assistantId, reason }) => {
  const { t } = useTranslation();
  const openAssistant = useOpenAssistant();
  return (
    <Alert
      type='warning'
      className='mb-12px'
      data-testid='guid-assistant-profile-notice'
      content={
        <div className='flex flex-wrap items-center gap-8px'>
          <span className='min-w-220px flex-1'>{reason}</span>
          <Button size='mini' data-testid='guid-open-assistant' onClick={() => openAssistant(assistantId)}>
            {t('settings.aelixNative.assistantProfile.open')}
          </Button>
        </div>
      }
    />
  );
};

export default AssistantProfileNotice;
