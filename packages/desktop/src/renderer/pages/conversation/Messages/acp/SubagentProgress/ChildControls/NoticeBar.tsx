import { Message } from '@arco-design/web-react';
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ipcBridge } from '@/common';
import { getChatSurfaceWidthClass } from '@/renderer/pages/conversation/utils/chatSurfaceWidth';
import { canLookUp, noticeRunning, type ChildRecordsState } from '@/renderer/services/runtime/ChildRecords';
import { useChildRecordsActions, useChildRecordsState } from '../ChildRecordsContext';
import StatusLine from './StatusLine';
import { lookupKey } from './SteerStop';

/**
 * Stop the notice turn. The Host knows it as the current one until a frame has named it.
 * Once the user has sent a message, only the composer's Stop has an effect, and it ends both.
 */
const StopTurn: React.FC<{ state: ChildRecordsState }> = ({ state }) => {
  const { t } = useTranslation();
  const [stopping, setStopping] = useState(false);
  const stop = async (): Promise<void> => {
    setStopping(true);
    try {
      const turn_id = state.noticeTurn ?? '';
      await ipcBridge.conversation.stop.invoke({ conversation_id: state.conversationId, turn_id });
    } catch {
      Message.warning(t('acp.subagents.notice.stopFailed'));
    } finally {
      setStopping(false);
    }
  };
  return (
    <StatusLine
      tone='progress'
      action={
        state.parentIdle
          ? { label: t('acp.subagents.controls.stop.open'), loading: stopping, onClick: () => void stop() }
          : undefined
      }
    >
      {t('acp.subagents.notice.running')}
    </StatusLine>
  );
};

/** The parent's waiting results, in order of what matters now; null when there is nothing to say. */
const Notice: React.FC<{ state: ChildRecordsState }> = ({ state }) => {
  const { t } = useTranslation();
  const actions = useChildRecordsActions();
  if (noticeRunning(state)) return <StopTurn state={state} />;
  const { wake, heldWake, parentIdle, methods } = state;
  if (wake !== null && methods.notices && (!parentIdle || wake === heldWake)) {
    return (
      <StatusLine
        tone='waiting'
        action={parentIdle ? { label: t('acp.subagents.notice.addNow'), onClick: () => actions?.wakeNow() } : undefined}
      >
        {t(parentIdle ? 'acp.subagents.notice.held' : 'acp.subagents.notice.waiting')}
      </StatusLine>
    );
  }
  const last = state.receipts.findLast(({ kind }) => kind === 'wake');
  if (!last) return null;
  const { requestId, status, reason, lookup } = last;
  const dismiss = () => actions?.dismiss(requestId);
  if (status === 'refused') {
    return (
      <StatusLine tone='refused' onDismiss={dismiss}>
        {t(reason === 'cancelled' ? 'acp.subagents.notice.cancelled' : 'acp.subagents.notice.kept')}
      </StatusLine>
    );
  }
  const possible = canLookUp(state, last);
  const said = lookupKey(lookup, possible);
  return (
    <StatusLine
      tone='unknown'
      action={
        possible && lookup !== 'unconfirmed'
          ? {
              label: t('acp.subagents.controls.lookup.check'),
              loading: lookup === 'due' || lookup === 'checking',
              onClick: () => actions?.lookUp(requestId),
            }
          : undefined
      }
      onDismiss={dismiss}
    >
      {t('acp.subagents.notice.unknown')}
      {said && ` ${t(said)}`}
    </StatusLine>
  );
};

/**
 * Results of background children that wait in the parent's inbox, above the composer.
 * An idle parent is woken for them by itself; this says what is happening and what did not.
 */
const NoticeBar: React.FC = () => {
  const state = useChildRecordsState();
  if (!state) return null;
  return (
    <div
      className={`${getChatSurfaceWidthClass()} shrink-0`}
      role='status'
      aria-live='polite'
      data-testid='child-notice'
    >
      {(state.wake !== null || state.receipts.some(({ kind }) => kind === 'wake')) && (
        <div className='mb-6px px-10px py-6px rd-8px text-12px leading-18px bg-fill-2 text-t-secondary empty:hidden'>
          <Notice state={state} />
        </div>
      )}
    </div>
  );
};

export default NoticeBar;
