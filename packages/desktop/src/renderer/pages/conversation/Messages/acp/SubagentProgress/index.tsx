import { Badge, Tag } from '@arco-design/web-react';
import React from 'react';
import { useTranslation } from 'react-i18next';
import CancelReport from './CancelReport';
import ChildRecords from './ChildRecords';
import { useCardChildRecords, useChildRecordsSupported } from './ChildRecordsContext';
import type { ChildCard } from './cardChildren';
import type { CancelReportView, SubagentProgress, SubagentState } from './types';
export { isChildCard, isShownInRecords, readCardChild, type ChildCard } from './cardChildren';
export { NoticeBar, QuestionCard, QuestionRows, isQuestionRow } from './ChildControls';
export { ChildRecordsProvider, useChildRecordsState } from './ChildRecordsContext';
export { presentSubagentTool } from './presentation';
export { presentCancelReport } from './report';
export type { CancelReportView, SubagentPresentation } from './types';

const STATUS = {
  starting: 'processing',
  running: 'processing',
  done: 'success',
  error: 'error',
  stopped: 'default',
  unknown: 'warning',
  ended: 'default',
} as const;
const STATE_KEYS = {
  starting: 'acp.subagents.states.starting',
  running: 'acp.subagents.states.running',
  done: 'acp.subagents.states.done',
  error: 'acp.subagents.states.error',
  stopped: 'acp.subagents.states.stopped',
  unknown: 'acp.subagents.states.unknown',
  ended: 'acp.subagents.states.ended',
} as const satisfies Record<SubagentState, string>;

const NO_ROWS: SubagentProgress['children'] = [];

/**
 * Render one parent call's latest snapshot. Resume is a new call, with its own rows.
 * A cancelled call's report (aelix-ai #800) follows the rows, by submitted position.
 * With S3 (Studio #93) each child bound to `card` also shows its own records, and
 * a bound child the snapshot does not list gets a row of its own.
 */
const SubagentProgressPanel: React.FC<{
  progress: SubagentProgress | null;
  report?: CancelReportView | null;
  card?: ChildCard | null;
}> = ({ progress, report, card }) => {
  const { t, i18n } = useTranslation();
  const rows = progress?.children ?? NO_ROWS;
  const records = useCardChildRecords(
    card?.id ?? '',
    rows.map((child) => child.id),
    card?.epoch
  );
  // Current ACP marks adapter-closed cards even without S3; the tag belongs to S3 chats only.
  const lastConfirmed = useChildRecordsSupported() && card?.closedByAdapter === true;
  if (!progress && records.extra.length === 0) return null;
  const number = new Intl.NumberFormat(i18n?.language, { maximumSignificantDigits: 6 });
  const tokens = new Intl.NumberFormat(i18n?.language, { maximumFractionDigits: 0 });
  const seconds = new Intl.NumberFormat(i18n?.language, { maximumFractionDigits: 1 });
  const unavailable = t('acp.subagents.unavailable');
  const nameOf = (profile: string | null | undefined, index: number): string =>
    t('acp.subagents.child', { profile: profile ?? t('acp.subagents.unknownProfile'), index });
  // The runtime's current word on a child beats the call's last snapshot, which a background child outlives.
  const stateOf = ({ id, state }: SubagentProgress['children'][number]): SubagentState =>
    records.byId[id]?.live ? records.byId[id].state : state;
  return (
    <>
      {lastConfirmed && (
        <div className='mt-8px'>
          <Tag size='small' data-card-last-confirmed='true'>
            {t('acp.subagents.records.lastConfirmed')}
          </Tag>
        </div>
      )}
      <div role='list' aria-label={t('acp.subagents.title')} className='flex flex-col gap-8px mt-8px min-w-0'>
        {rows.map((child, index) => (
          <div
            key={child.id}
            role='listitem'
            data-subagent-id={child.id}
            data-subagent-state={stateOf(child)}
            className='rounded border border-3 bg-1 p-10px text-12px text-t-secondary break-words'
          >
            <div className='flex flex-wrap items-center gap-8px text-t-primary'>
              <span className='font-medium'>{nameOf(child.profile, index + 1)}</span>
              <Badge status={STATUS[stateOf(child)]} text={t(STATE_KEYS[stateOf(child)])} />
            </div>
            <div className='flex flex-wrap gap-x-16px gap-y-4px mt-4px'>
              <span>{t('acp.subagents.tool', { value: child.currentTool ?? unavailable })}</span>
              <span title={t('acp.subagents.elapsedHint')}>
                {t(
                  child.state === 'starting' || child.state === 'running' || child.state === 'ended'
                    ? 'acp.subagents.elapsedReported'
                    : 'acp.subagents.elapsed',
                  {
                    value: child.elapsedMs === undefined ? unavailable : seconds.format(child.elapsedMs / 1000),
                  }
                )}
              </span>
              <span data-subagent-metric='tokens'>
                {t('acp.subagents.tokens', {
                  value: child.tokens === undefined ? unavailable : tokens.format(child.tokens),
                })}
              </span>
              <span data-subagent-metric='cost'>
                {t('acp.subagents.cost', { value: child.cost === undefined ? unavailable : number.format(child.cost) })}
              </span>
            </div>
            {records.byId[child.id] && (
              <ChildRecords view={records.byId[child.id]} name={nameOf(child.profile, index + 1)} />
            )}
          </div>
        ))}
        {records.extra.map((view, index) => (
          <div
            key={view.key}
            role='listitem'
            data-subagent-id={view.id}
            data-subagent-state={view.state}
            className='rounded border border-3 bg-1 p-10px text-12px text-t-secondary break-words'
          >
            <div className='flex flex-wrap items-center gap-8px text-t-primary'>
              <span className='font-medium'>{nameOf(view.profile, rows.length + index + 1)}</span>
              <Badge status={STATUS[view.state]} text={t(STATE_KEYS[view.state])} />
            </div>
            <ChildRecords view={view} name={nameOf(view.profile, rows.length + index + 1)} />
          </div>
        ))}
      </div>
      {report && <CancelReport report={report} />}
    </>
  );
};

export default React.memo(SubagentProgressPanel);
