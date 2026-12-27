import { Button, Tag } from '@arco-design/web-react';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { dispatchChatMessageJump } from '@/renderer/utils/chat/chatMinimapEvents';
import { useChildRecordsState } from '../ChildRecordsContext';
import type { ChildRecordView } from '../cardChildren';
import { questionCardId } from './questionText';

/** Marks a child that waits for the user, whose request may be far below its card. */
const ApprovalMark: React.FC<{ view: ChildRecordView }> = ({ view }) => {
  const { t } = useTranslation();
  const state = useChildRecordsState();
  const question = state?.questions.find(
    ({ status, child }) => status !== 'settled' && child?.id === view.id && child.epoch === view.epoch
  );
  if (!state || !question) return null;
  const show = (): void => {
    dispatchChatMessageJump({ conversation_id: state.conversationId, msgId: question.id, align: 'center' });
    // The card as a whole takes the focus, so that Enter does not answer it by accident.
    document.getElementById(questionCardId(question.id))?.focus({ preventScroll: true });
  };
  return (
    <>
      <Tag size='small' color='orange' data-child-waiting={question.id}>
        {t('acp.subagents.approval.waiting')}
      </Tag>
      <Button size='mini' type='text' className='!px-0' onClick={show}>
        {t('acp.subagents.approval.show')}
      </Button>
    </>
  );
};

export default ApprovalMark;
