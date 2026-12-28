/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { Alert, Button } from '@arco-design/web-react';
import React from 'react';
import { useTranslation } from 'react-i18next';

type MissingModelNoticeProps = {
  /** What the user has to do before the text can be sent. */
  hint: string;
  /** Opens Settings → Model. Left out while a model can be picked on this page. */
  onOpenSettings?: () => void;
};

/** Says at the text why it was not sent, and leads to the settings that fix it. */
const MissingModelNotice: React.FC<MissingModelNoticeProps> = ({ hint, onOpenSettings }) => {
  const { t } = useTranslation();
  return (
    <Alert
      type='warning'
      className='mb-8px'
      data-testid='guid-missing-model'
      content={
        <div className='flex flex-wrap items-center gap-8px'>
          <span className='min-w-220px flex-1'>{hint}</span>
          {onOpenSettings ? (
            <Button size='mini' type='primary' data-testid='guid-open-model-settings' onClick={onOpenSettings}>
              {t('conversation.agentError.actions.openModelSettings')}
            </Button>
          ) : null}
        </div>
      }
    />
  );
};

export default MissingModelNotice;
