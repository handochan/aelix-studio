/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { Attention } from '@icon-park/react';
import classNames from 'classnames';
import React from 'react';
import { useTranslation } from 'react-i18next';

/**
 * An agent waits for an answer in a chat that a closed folder or section hides, or in this run. It looks like the mark
 * on the row of a chat. The build gives icons of a short import another fill and stroke, so both are named here.
 */
const WaitingMark: React.FC<{ testId: string; className?: string }> = ({ testId, className }) => {
  const { t } = useTranslation();
  return (
    <span
      role='img'
      aria-label={t('acp.subagents.approval.waiting')}
      data-testid={testId}
      className={classNames('flex-shrink-0 line-height-0', className)}
    >
      <Attention
        theme='filled'
        size='16'
        fill='currentColor'
        strokeWidth={4}
        className='line-height-0 flex-shrink-0 text-warning animate-wiggle'
      />
    </span>
  );
};

export default WaitingMark;
