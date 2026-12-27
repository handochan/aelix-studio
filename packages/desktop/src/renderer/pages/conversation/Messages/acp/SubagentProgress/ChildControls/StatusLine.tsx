import { Button } from '@arco-design/web-react';
import { Attention, CheckOne, CloseSmall, Help, Loading, Time } from '@icon-park/react';
import React from 'react';
import { useTranslation } from 'react-i18next';

type StatusTone = 'waiting' | 'progress' | 'done' | 'refused' | 'unknown';

const TONE_CLASS: Record<StatusTone, string> = {
  waiting: '',
  progress: 'animate-spin',
  done: 'text-success',
  refused: 'text-warning',
  unknown: 'text-warning',
};
const TONE_ICON = { waiting: Time, progress: Loading, done: CheckOne, refused: Attention, unknown: Help };

/** One line about something this view asked for: its state in words, and what can be done about it. */
const StatusLine: React.FC<{
  tone: StatusTone;
  children: React.ReactNode;
  action?: { label: string; onClick: () => void; loading?: boolean };
  onDismiss?: () => void;
}> = ({ tone, children, action, onDismiss }) => {
  const { t } = useTranslation();
  const Icon = TONE_ICON[tone];
  return (
    <div className='flex items-center gap-6px min-w-0' data-status-tone={tone}>
      <Icon theme='outline' size='14' className={`flex shrink-0 ${TONE_CLASS[tone]}`} aria-hidden='true' />
      <span className='flex-1 min-w-0 break-words'>{children}</span>
      {action && (
        <Button size='mini' type='text' className='shrink-0' loading={action.loading} onClick={action.onClick}>
          {action.label}
        </Button>
      )}
      {onDismiss && (
        <Button
          size='mini'
          type='text'
          className='shrink-0'
          icon={<CloseSmall theme='outline' size='14' />}
          aria-label={t('acp.subagents.controls.dismiss')}
          onClick={onDismiss}
        />
      )}
    </div>
  );
};

export default StatusLine;
