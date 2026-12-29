import { Button, Card, Typography } from '@arco-design/web-react';
import { Attention, CheckOne, Forbid, Help } from '@icon-park/react';
import classNames from 'classnames';
import React, { useId, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  MAX_QUESTION_RETRIES,
  questionBlock,
  type ChildQuestion,
  type QuestionBlock,
  type QuestionOption,
  type QuestionResult,
} from '@/renderer/services/runtime/ChildRecords';
import { useMessageList } from '../../../hooks';
import { normalizePermissionOperationKind, useIsStepOver } from '../../../components/MessagePermission';
import styles from '../../../components/MessagePermission/PermissionRequestPanel.module.css';
import { useChildRecordsActions, useChildRecordsState } from '../ChildRecordsContext';
import { optionKey, questionCardId, questionDetail, questionOrigin, visibleText } from './questionText';

const { Text } = Typography;

const RESULT_KEYS = {
  answered: 'acp.subagents.approval.result.answered',
  allowed: 'acp.subagents.approval.result.allowed',
  denied: 'acp.subagents.approval.result.denied',
  withdrawn: 'acp.subagents.approval.result.withdrawn',
  unconfirmed: 'acp.subagents.approval.result.unconfirmed',
  closed: 'acp.subagents.approval.result.closed',
  replaced: 'acp.subagents.approval.result.replaced',
} as const satisfies Record<QuestionResult, string>;
const BLOCK_KEYS = {
  reconnecting: 'acp.subagents.approval.reconnecting',
  ended: 'acp.subagents.approval.ended',
  off: 'acp.subagents.approval.off',
} as const satisfies Record<QuestionBlock, string>;
const PROBLEM_KEYS = {
  notSent: 'acp.subagents.approval.notSent',
  unconfirmed: 'acp.subagents.approval.unconfirmed',
} as const satisfies Record<NonNullable<ChildQuestion['problem']>, string>;

/** How a settled question ended, in the same words in every open view. */
const Result: React.FC<{ question: ChildQuestion; choice: string }> = ({ question, choice }) => {
  const { t } = useTranslation();
  const result = question.result ?? 'closed';
  const kind = question.options.find((option) => option.id === question.choice)?.kind;
  const allowed = result === 'allowed' || (result === 'answered' && kind?.startsWith('allow'));
  const Icon = allowed ? CheckOne : result === 'unconfirmed' ? Help : Forbid;
  return (
    <div
      className={classNames(styles.feedback, allowed && styles.success)}
      role='status'
      aria-live='polite'
      data-testid='message-acp-permission-status'
      data-question-result={result}
    >
      <Icon theme='outline' size='16' aria-hidden='true' />
      <span>{t(RESULT_KEYS[result], result === 'answered' || result === 'unconfirmed' ? { choice } : {})}</span>
    </div>
  );
};

/**
 * One scoped permission question (Studio #93), the parent's own or a child's. The model
 * owns its state, so the card cannot offer an answer that the current connection, binding
 * or child no longer takes, and every open view shows how it ended.
 */
const QuestionCard: React.FC<{ id: string }> = ({ id }) => {
  const { t } = useTranslation();
  const state = useChildRecordsState();
  const actions = useChildRecordsActions();
  const list = useMessageList();
  const legendId = useId();
  const listed = state?.questions.find((candidate) => candidate.id === id);
  // A question that nobody answered in time is refused, and the Host does not say so. An answer would come too late.
  const isTooLate = useIsStepOver(listed?.callId) && listed?.status === 'open';
  const question = isTooLate ? { ...listed, status: 'settled' as const, result: 'closed' as const } : listed;
  const origin = useMemo(() => (question?.child ? questionOrigin(list, question) : null), [list, question]);
  // An input can hold a whole file, and the state changes with every record of every child.
  const input = question?.input ?? null;
  const detail = useMemo(() => questionDetail(input), [input]);
  if (!state || !question) return null;

  const { child, status, problem, choice, paths } = question;
  const nameOf = (option: QuestionOption): string => {
    const key = optionKey(option, child !== null);
    return key ? t(key) : option.label;
  };
  const chosen = question.options.find((option) => option.id === choice);
  const profile = child?.profile ?? t('acp.subagents.unknownProfile');
  const who = origin?.index ? t('acp.subagents.child', { profile, index: origin.index }) : `${profile} (${child?.id})`;
  const purpose = typeof input?.description === 'string' ? visibleText(input.description) : undefined;
  const title = visibleText(question.title ?? '') || purpose || t('messages.permissionRequest');
  const answering = status === 'answering';
  const blocked = status === 'open' ? questionBlock(state, question) : null;
  const { due, request, failures } = state.questionsRead;
  // The pending list could not be read, so only the user can ask for it again.
  const stranded = !due && request === null && failures > MAX_QUESTION_RETRIES;
  const waiting =
    status === 'checking' ? 'acp.subagents.approval.checking' : blocked === null ? null : BLOCK_KEYS[blocked];

  return (
    <Card
      id={questionCardId(id)}
      className={styles.card}
      bordered={false}
      role='group'
      aria-label={title}
      tabIndex={-1}
      data-testid='message-acp-permission-card'
      data-question-id={id}
      data-question-status={status}
    >
      <div className={styles.panel} aria-busy={answering}>
        <div className={styles.heading}>
          <div className={styles.titleRow}>
            <Text className={styles.title}>{title}</Text>
            <Text className={styles.operationBadge}>
              {normalizePermissionOperationKind(question.toolKind ?? undefined)}
            </Text>
          </div>
          {child && (
            <Text className={styles.description} data-question-origin={child.id}>
              {origin?.parent
                ? t('acp.subagents.approval.from', { child: who, parent: origin.parent })
                : t('acp.subagents.approval.fromConversation', { child: who })}
            </Text>
          )}
          {purpose && purpose !== title && <Text className={styles.description}>{purpose}</Text>}
        </div>
        {detail && (
          <div className={styles.detailBlock}>
            <Text className={styles.detailLabel}>
              {t(detail.command ? 'messages.command' : 'messages.requestDetails')}
            </Text>
            <code className={styles.detail} dir='auto'>
              {detail.text}
            </code>
          </div>
        )}
        {paths.length > 0 && (
          <div className={styles.detailBlock}>
            <Text className={styles.detailLabel}>{t('acp.subagents.approval.target')}</Text>
            <code className={styles.detail} dir='auto'>
              {paths.map(visibleText).join('\n')}
            </code>
          </div>
        )}
        {(status === 'open' || answering) && (
          <fieldset className={styles.optionsFieldset} disabled={answering || blocked !== null}>
            <legend id={legendId} className={styles.optionsLegend}>
              {t('messages.chooseAction')}
            </legend>
            <div
              className={styles.optionsGroup}
              role='group'
              aria-labelledby={legendId}
              data-testid='message-acp-permission-options'
            >
              {question.options.map((option) => (
                <Button
                  key={option.id}
                  className={styles.optionButton}
                  data-testid={`message-acp-permission-option-${option.id}`}
                  data-disabled={answering || blocked !== null}
                  disabled={answering || blocked !== null}
                  loading={answering && option.id === choice}
                  onClick={() => actions?.answer(id, option.id)}
                >
                  <span className={styles.optionLabel}>{nameOf(option)}</span>
                </Button>
              ))}
            </div>
          </fieldset>
        )}
        {status === 'open' && problem && (
          <div
            className={classNames(styles.feedback, styles.error)}
            role='alert'
            data-testid='message-acp-permission-error'
          >
            <Attention theme='outline' size='16' aria-hidden='true' />
            <span>{t(PROBLEM_KEYS[problem])}</span>
          </div>
        )}
        {waiting && (
          <div className={styles.feedback} role='status' aria-live='polite' data-question-waiting='true'>
            <span className='flex-1 min-w-0'>{t(stranded ? 'acp.subagents.approval.checkFailed' : waiting)}</span>
            {stranded && (
              <Button size='mini' type='text' onClick={() => actions?.checkQuestions()}>
                {t('acp.subagents.controls.lookup.check')}
              </Button>
            )}
          </div>
        )}
        {status === 'settled' && <Result question={question} choice={chosen ? nameOf(chosen) : ''} />}
      </div>
    </Card>
  );
};

export default QuestionCard;
