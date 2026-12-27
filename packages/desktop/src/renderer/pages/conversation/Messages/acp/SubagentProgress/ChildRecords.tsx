import { Button, Tag } from '@arco-design/web-react';
import { Down, Right } from '@icon-park/react';
import React, { useId } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChildEnd, ChildState } from '@/renderer/services/runtime/ChildRecords';
import { ApprovalMark, SteerStop } from './ChildControls';
import { useChildRecordsActions } from './ChildRecordsContext';
import type {
  ChildApprovalStep,
  ChildRecordItem,
  ChildRecordStatus,
  ChildRecordView,
  ChildToolStatus,
} from './cardChildren';

const STATE_KEYS = {
  starting: 'acp.subagents.states.starting',
  running: 'acp.subagents.states.running',
  done: 'acp.subagents.states.done',
  error: 'acp.subagents.states.error',
  stopped: 'acp.subagents.states.stopped',
} as const satisfies Record<ChildState, string>;
const END_KEYS = {
  completed: 'acp.subagents.records.ends.completed',
  wrapped_up: 'acp.subagents.records.ends.wrappedUp',
  stopped: 'acp.subagents.records.ends.stopped',
  cancelled: 'acp.subagents.records.ends.cancelled',
  failed: 'acp.subagents.records.ends.failed',
} as const satisfies Record<NonNullable<ChildEnd>, string>;
const TOOL_KEYS = {
  running: 'acp.subagents.records.toolStatus.running',
  ok: 'acp.subagents.records.toolStatus.ok',
  error: 'acp.subagents.records.toolStatus.error',
  noResult: 'acp.subagents.records.toolStatus.noResult',
  other: 'acp.subagents.records.toolStatus.other',
} as const satisfies Record<ChildToolStatus, string>;
const APPROVAL_KEYS = {
  asked: 'acp.subagents.records.approvalAsked',
  allowed: 'acp.subagents.records.approvalAllowed',
  denied: 'acp.subagents.records.approvalDenied',
  withdrawn: 'acp.subagents.records.approvalWithdrawn',
  closed: 'acp.subagents.records.approvalClosed',
} as const satisfies Record<ChildApprovalStep, string>;

const STATUS_KEYS = {
  retrying: 'acp.subagents.records.retrying',
  failed: 'acp.subagents.records.failed',
  unavailable: 'acp.subagents.records.unavailable',
} as const satisfies Partial<Record<ChildRecordStatus, string>>;
/** What an open list without records says; a failure is already named next to the toggle. */
function emptyKey(status: ChildRecordStatus) {
  if (status === 'idle') return 'acp.subagents.records.empty' as const;
  return status === 'loading' || status === 'retrying' ? ('acp.subagents.records.loading' as const) : null;
}

const RecordItem: React.FC<{ item: ChildRecordItem }> = ({ item }) => {
  const { t } = useTranslation();
  switch (item.kind) {
    case 'text':
      return <span className='whitespace-pre-wrap text-t-primary'>{item.text}</span>;
    case 'tool':
      return (
        <span className='flex flex-col min-w-0'>
          <span>
            {t('acp.subagents.records.tool', {
              name: item.name || item.callId,
              status: t(TOOL_KEYS[item.status]),
            })}
          </span>
          {item.args && <span className='truncate opacity-80'>{item.args}</span>}
        </span>
      );
    case 'state':
      return (
        <span>
          {item.end
            ? t('acp.subagents.records.stateEnded', { state: t(STATE_KEYS[item.state]), end: t(END_KEYS[item.end]) })
            : t('acp.subagents.records.state', { state: t(STATE_KEYS[item.state]) })}
        </span>
      );
    case 'wrapUp':
      return (
        <span>
          {t(item.requested ? 'acp.subagents.records.wrapUpRequested' : 'acp.subagents.records.wrapUpCleared')}
        </span>
      );
    case 'approval':
      return <span>{t(APPROVAL_KEYS[item.step], { name: item.toolName })}</span>;
    case 'stuck':
      return <span>{t('acp.subagents.records.stuck', { value: item.stuck })}</span>;
    case 'gap':
      return (
        <span className='italic'>{t('acp.subagents.records.gap', { from: item.from, through: item.through })}</span>
      );
    default:
      return null;
  }
};

/**
 * One child's own text and tool records, collapsed until asked for, with its controls.
 * The model keeps the open state and reads only open children. `name` is what its row
 * calls it.
 */
const ChildRecords: React.FC<{ view: ChildRecordView; name: string }> = ({ view, name }) => {
  const { t } = useTranslation();
  const actions = useChildRecordsActions();
  const open = view.expanded;
  const regionId = useId();
  const status = view.status === 'idle' || view.status === 'loading' ? undefined : view.status;
  const empty = view.items.length === 0 ? emptyKey(view.status) : null;
  return (
    <div className='mt-4px min-w-0' data-child-records={view.id} data-child-live={view.live}>
      <div className='flex flex-wrap items-center gap-8px'>
        <Button
          size='mini'
          type='text'
          className='!px-0'
          aria-expanded={open}
          aria-controls={regionId}
          icon={open ? <Down theme='outline' size='12' /> : <Right theme='outline' size='12' />}
          onClick={() => actions?.expand(view.epoch, view.id, !open)}
        >
          {t(open ? 'acp.subagents.records.hide' : 'acp.subagents.records.show')}
        </Button>
        {!view.live && (
          <Tag size='small' data-child-last-confirmed='true'>
            {t('acp.subagents.records.lastConfirmed')}
          </Tag>
        )}
        <ApprovalMark view={view} />
        {status && <span data-child-status={status}>{t(STATUS_KEYS[status])}</span>}
        {status === 'failed' && (
          <Button size='mini' type='text' className='!px-0' onClick={() => actions?.retryRead(view.epoch, view.id)}>
            {t('acp.subagents.records.retry')}
          </Button>
        )}
        <SteerStop view={view} name={name} />
      </div>
      {open && (
        <div
          id={regionId}
          role='list'
          aria-label={t('acp.subagents.records.title', { id: view.id })}
          className='flex flex-col gap-4px mt-4px ps-12px border-s-2 border-s-solid border-3'
        >
          {view.trimmed && (
            <div role='listitem' className='italic'>
              {t('acp.subagents.records.trimmed')}
            </div>
          )}
          {empty && <div role='listitem'>{t(empty)}</div>}
          {view.items.map((item) => (
            <div key={item.key} role='listitem' data-record-kind={item.kind} className='min-w-0 break-words'>
              <RecordItem item={item} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default React.memo(ChildRecords);
