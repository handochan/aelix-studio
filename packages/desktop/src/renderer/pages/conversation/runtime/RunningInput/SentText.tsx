/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { Button, Typography } from '@arco-design/web-react';
import React from 'react';
import { useTranslation } from 'react-i18next';
import styles from './SentText.module.css';

/** An input as it was typed, never rendered as Markdown: its first lines, and all of it on hover or on request. */
const SentText: React.FC<{ text: string; rows: number; news: string }> = ({ text, rows, news }) => {
  const { t } = useTranslation();
  return (
    <div className={styles.text} data-testid='running-input-text' data-news={news}>
      <Typography.Ellipsis
        rows={rows}
        expandable={{ single: true }}
        className='whitespace-pre-wrap text-t-primary'
        expandRender={(expanded) => (
          <Button size='mini' type='text' className='flex! h-18px! px-4px! text-12px!'>
            {t(expanded ? 'common.collapse' : 'common.expandMore')}
          </Button>
        )}
      >
        {text}
      </Typography.Ellipsis>
    </div>
  );
};

export default SentText;
