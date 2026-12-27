import type React from 'react';
import { useEffect } from 'react';
import type { IMessageAcpPermission, TMessage } from '@/common/chat/chatLib';
import type { ChildQuestion } from '@/renderer/services/runtime/ChildRecords';
import { useMessageList, useUpdateMessageList } from '../../../hooks';
import { useChildRecordsState } from '../ChildRecordsContext';

const PREFIX = 'question:';
const NO_QUESTIONS: readonly ChildQuestion[] = [];

/** Whether a message only marks the place of a scoped question; `QuestionCard` shows it by `msg_id`. */
export const isQuestionRow = (message: Pick<TMessage, 'id' | 'type'>): boolean =>
  message.type === 'acp_permission' && message.id.startsWith(PREFIX);

const rowOf = (conversationId: string, { id, callId, title }: ChildQuestion): IMessageAcpPermission => ({
  id: PREFIX + id,
  msg_id: id,
  type: 'acp_permission',
  position: 'left',
  conversation_id: conversationId,
  created_at: Date.now(),
  content: { session_id: '', options: [], tool_call: { tool_call_id: callId, title: title ?? undefined } },
});

/**
 * Every open question has one row, in the order they were asked, and no row remains without its question. A settled one
 * keeps its row, but does not get it back: it goes with its turn when the agent loads its session again.
 */
function placeRows(list: TMessage[], conversationId: string, questions: readonly ChildQuestion[]): TMessage[] {
  const wanted = new Set(questions.map((question) => PREFIX + question.id));
  const kept = list.filter((message) => !isQuestionRow(message) || wanted.has(message.id));
  const placed = new Set(kept.filter(isQuestionRow).map((message) => message.id));
  const missing = questions.filter(({ id, status }) => status !== 'settled' && !placed.has(PREFIX + id));
  if (missing.length === 0 && kept.length === list.length) return list;
  return [...kept, ...missing.map((question) => rowOf(conversationId, question))];
}

/** Gives each scoped question its place among the chat's messages, as other permission cards have. */
const QuestionRows: React.FC = () => {
  const state = useChildRecordsState();
  const questions = state?.questions ?? NO_QUESTIONS;
  const conversationId = state?.conversationId ?? '';
  const list = useMessageList();
  const update = useUpdateMessageList();
  useEffect(() => {
    if (placeRows(list, conversationId, questions) === list) return;
    // The list may have moved on since this render, so place the rows on its latest value.
    update((latest) => placeRows(latest, conversationId, questions));
  }, [conversationId, list, questions, update]);
  return null;
};

export default QuestionRows;
