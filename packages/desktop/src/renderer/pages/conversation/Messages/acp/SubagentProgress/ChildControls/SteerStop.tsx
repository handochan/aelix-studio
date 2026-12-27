import { Button, Input } from '@arco-design/web-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  canLookUp,
  writeBlock,
  type ChildLookup,
  type ChildReceipt,
  type ChildRefusalReason,
  type SteerResult,
} from '@/renderer/services/runtime/ChildRecords';
import { useChildRecordsActions, useChildRecordsState } from '../ChildRecordsContext';
import type { ChildRecordView } from '../cardChildren';
import StatusLine from './StatusLine';

const REASON_KEYS = {
  ended: 'acp.subagents.controls.reasons.ended',
  stale: 'acp.subagents.controls.reasons.stale',
  changing: 'acp.subagents.controls.reasons.changing',
  interrupted: 'acp.subagents.controls.reasons.interrupted',
  unavailable: 'acp.subagents.controls.reasons.unavailable',
  busy: 'acp.subagents.controls.reasons.busy',
  notSent: 'acp.subagents.controls.reasons.notSent',
  failed: 'acp.subagents.controls.reasons.failed',
  // The wake has its own words; these never reach a child's receipt.
  kept: 'acp.subagents.controls.reasons.failed',
  cancelled: 'acp.subagents.controls.reasons.failed',
} as const satisfies Record<ChildRefusalReason, string>;
const PROBLEM_KEYS = {
  unavailable: 'acp.subagents.controls.gone',
  invalid: 'acp.subagents.controls.invalid',
  tooLarge: 'acp.subagents.controls.tooLarge',
} as const satisfies Record<Extract<SteerResult, { problem: string }>['problem'], string>;
const STEER_KEYS = {
  waiting: 'acp.subagents.controls.steer.sending',
  sent: 'acp.subagents.controls.steer.sending',
  accepted: 'acp.subagents.controls.steer.accepted',
  refused: 'acp.subagents.controls.steer.refused',
  unknown: 'acp.subagents.controls.steer.unknown',
} as const satisfies Record<ChildReceipt['status'], string>;
const STOP_KEYS = {
  waiting: 'acp.subagents.controls.stop.sending',
  sent: 'acp.subagents.controls.stop.sending',
  accepted: 'acp.subagents.controls.stop.accepted',
  refused: 'acp.subagents.controls.stop.refused',
  unknown: 'acp.subagents.controls.stop.unknown',
} as const satisfies Record<ChildReceipt['status'], string>;
const TONES = {
  waiting: 'progress',
  sent: 'progress',
  accepted: 'done',
  refused: 'refused',
  unknown: 'unknown',
} as const satisfies Record<ChildReceipt['status'], string>;

/** What a lookup said about an uncertain write; null while nobody asked. */
export function lookupKey(lookup: ChildLookup, possible: boolean) {
  if (lookup === 'pending') return 'acp.subagents.controls.lookup.pending' as const;
  if (lookup === 'failed') return 'acp.subagents.controls.lookup.failed' as const;
  return lookup === 'unconfirmed' || !possible ? ('acp.subagents.controls.lookup.unconfirmed' as const) : null;
}

/** One write to this child: what is known about it, and a lookup when that is not enough. */
const ReceiptLine: React.FC<{ receipt: ChildReceipt; possible: boolean }> = ({ receipt, possible }) => {
  const { t } = useTranslation();
  const actions = useChildRecordsActions();
  const { kind, status, reason, lookup, requestId } = receipt;
  const said = status === 'unknown' ? lookupKey(lookup, possible) : null;
  return (
    <StatusLine
      tone={TONES[status]}
      action={
        status === 'unknown' && possible && lookup !== 'unconfirmed'
          ? {
              label: t('acp.subagents.controls.lookup.check'),
              loading: lookup === 'due' || lookup === 'checking',
              onClick: () => actions?.lookUp(requestId),
            }
          : undefined
      }
      onDismiss={status === 'waiting' || status === 'sent' ? undefined : () => actions?.dismiss(requestId)}
    >
      {t((kind === 'steer' ? STEER_KEYS : STOP_KEYS)[status], reason ? { reason: t(REASON_KEYS[reason]) } : {})}
      {said && ` ${t(said)}`}
    </StatusLine>
  );
};

/**
 * Steer and stop for one child, next to its records. A control appears only while the
 * runtime offers it for this running child. The draft stays in the editor until the
 * child's inbox has taken that very line, and nothing is sent twice.
 */
const SteerStop: React.FC<{ view: ChildRecordView; name: string }> = ({ view, name }) => {
  const { t } = useTranslation();
  const state = useChildRecordsState();
  const actions = useChildRecordsActions();
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<keyof typeof PROBLEM_KEYS | null>(null);
  const [line, setLine] = useState<{ requestId: string; text: string } | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLDivElement>(null);
  const [refocus, setRefocus] = useState(false);
  const { id: childId, epoch } = view;
  const steer = state ? writeBlock(state, { epoch, childId }, 'steer') : 'unavailable';
  const stop = state ? writeBlock(state, { epoch, childId }, 'stop') : 'unavailable';
  const receipts = state?.receipts.filter(({ child }) => child?.id === childId && child.epoch === epoch) ?? [];
  const sent = receipts.find((receipt) => receipt.requestId === line?.requestId);
  const sending = sent?.status === 'waiting' || sent?.status === 'sent';
  const taken = sent?.status === 'accepted';

  /** The button that opens the editor takes over the focus the editor had. */
  const close = useCallback((): void => {
    setRefocus(editor.current?.contains(document.activeElement) ?? false);
    setDraft(null);
    setProblem(null);
  }, []);
  useEffect(() => {
    if (!refocus) return;
    opener.current?.focus();
    setRefocus(false);
  }, [refocus]);
  useEffect(() => {
    if (!taken || line === null) return;
    // An uncertain line can be edited until its lookup says it was taken. What it became is a new message.
    if (draft === line.text) close();
    setLine(null);
  }, [close, draft, line, taken]);

  const send = (): void => {
    if (!actions || draft === null || !draft.trim() || steer !== null || sending) return;
    const result = actions.steer(epoch, childId, draft);
    setProblem('problem' in result ? result.problem : null);
    setLine('requestId' in result ? { requestId: result.requestId, text: draft } : null);
  };

  const running = view.live && view.end === null;
  // Its own records say how an ended child ended; an accepted write has nothing to add.
  const shown = receipts.filter((receipt) => receipt.status !== 'accepted' || running);
  const reason =
    steer === 'reconnecting' || stop === 'reconnecting'
      ? t('acp.subagents.controls.reconnecting')
      : steer === 'starting'
        ? t('acp.subagents.controls.starting')
        : null;
  if (steer === 'unavailable' && stop === 'unavailable' && draft === null && shown.length === 0) return null;
  return (
    <>
      {steer !== 'unavailable' && draft === null && (
        <Button
          ref={opener}
          size='mini'
          type='text'
          className='!px-0'
          disabled={steer !== null}
          aria-label={t('acp.subagents.controls.steer.label', { name })}
          onClick={() => setDraft('')}
        >
          {t('acp.subagents.controls.steer.open')}
        </Button>
      )}
      {stop !== 'unavailable' && (
        <Button
          size='mini'
          type='text'
          status='danger'
          className='!px-0'
          disabled={stop !== null}
          aria-label={t('acp.subagents.controls.stop.label', { name })}
          onClick={() => actions?.stop(epoch, childId)}
        >
          {t('acp.subagents.controls.stop.open')}
        </Button>
      )}
      {reason && <span data-child-control-reason='true'>{reason}</span>}
      {draft !== null && (
        <div ref={editor} className='basis-full min-w-0 flex flex-col gap-6px' data-child-steer-editor={childId}>
          <Input.TextArea
            autoFocus
            autoSize={{ minRows: 1, maxRows: 6 }}
            value={draft}
            // Not disabled, which would drop the focus.
            readOnly={sending}
            placeholder={t('acp.subagents.controls.steer.placeholder')}
            aria-label={t('acp.subagents.controls.steer.label', { name })}
            onChange={(value) => {
              setDraft(value);
              setProblem(null);
            }}
            onKeyDown={(event) => {
              // Enter sends, as in the main composer. Arco holds keys back while an input method composes.
              if (event.key !== 'Enter' || event.shiftKey) return;
              event.preventDefault();
              send();
            }}
          />
          <div className='flex flex-wrap items-center gap-8px'>
            <Button
              size='mini'
              type='primary'
              loading={sending}
              disabled={steer !== null || !draft.trim()}
              onClick={send}
            >
              {t('common.send')}
            </Button>
            <Button size='mini' disabled={sending} onClick={close}>
              {t('common.cancel')}
            </Button>
            {(problem || steer === 'unavailable') && (
              <span className='text-warning' role='alert'>
                {t(PROBLEM_KEYS[problem ?? 'unavailable'])}
              </span>
            )}
          </div>
        </div>
      )}
      {shown.length > 0 && (
        <div className='basis-full min-w-0 flex flex-col gap-2px' role='status' aria-live='polite'>
          {shown.map((receipt) => (
            <ReceiptLine
              key={receipt.requestId}
              receipt={receipt}
              possible={state !== null && canLookUp(state, receipt)}
            />
          ))}
        </div>
      )}
    </>
  );
};

export default SteerStop;
