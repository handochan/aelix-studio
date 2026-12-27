import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  showAelixConversation,
  syncOpenQuestions,
} from '@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync';
import {
  getConversationRuntimeViewSnapshot,
  subscribeConversationRuntimeView,
  type ConversationRuntimeView,
} from '@/renderer/pages/conversation/runtime/conversationRuntimeViewStore';
import { onConversationRuntimeReady } from '@/renderer/pages/conversation/utils/ensureConversationRuntime';
import {
  createHostChildRecordsTransport,
  questionsListed,
  startChildRecords,
  type ChildRecordsCommands,
  type ChildRecordsDriver,
  type ChildRecordsState,
  type ChildRecordsTransport,
} from '@/renderer/services/runtime/ChildRecords';
import { EMPTY_CARD_RECORDS, presentCardChildren, type CardRecords } from './cardChildren';

const ChildRecordsContext = createContext<ChildRecordsState | null>(null);
const ChildRecordsActionsContext = createContext<ChildRecordsCommands | null>(null);

/** The Host confirms that the parent runs no turn; an unknown runtime is not idle. */
const isParentIdle = (view: ConversationRuntimeView): boolean =>
  view.hydrated &&
  view.hasBackendRuntime &&
  view.state === 'idle' &&
  view.activeTurnId === null &&
  !view.isProcessing &&
  view.canSendMessage;

/** Whether a question waits for the user; null without S3, undefined while that is not known. */
function hasOpenQuestion(state: ChildRecordsState | null): boolean | null | undefined {
  if (!state) return undefined;
  if (state.phase === 'unsupported') return null;
  return state.questions.some(({ status }) => status !== 'settled') || (questionsListed(state) ? false : undefined);
}

/**
 * Runs one conversation's S3 children (Studio #93) while its chat is open. Without the
 * provider, or for a runtime without S3, cards render as before.
 */
export const ChildRecordsProvider: React.FC<{
  conversationId: string;
  enabled: boolean;
  transport?: ChildRecordsTransport;
  children: React.ReactNode;
}> = ({ conversationId, enabled, transport, children }) => {
  const [latest, setState] = useState<ChildRecordsState | null>(null);
  // Never the previous chat's, not even for the render in which the chat changes.
  const state = latest?.conversationId === conversationId ? latest : null;
  const driver = useRef<ChildRecordsDriver | null>(null);
  useEffect(() => {
    setState(null);
    if (!enabled) return undefined;
    const started = startChildRecords({
      conversationId,
      transport: transport ?? createHostChildRecordsTransport(),
      onChange: setState,
    });
    driver.current = started;
    // A chat opens before its runtime is up, and a restart replaces the one it knows.
    const unlisten = onConversationRuntimeReady(conversationId, started.runtimeReady);
    return () => {
      unlisten();
      driver.current = null;
      started.dispose();
    };
  }, [conversationId, enabled, transport]);

  const readIdle = useCallback(
    () => isParentIdle(getConversationRuntimeViewSnapshot(conversationId)),
    [conversationId]
  );
  const idle = useSyncExternalStore(subscribeConversationRuntimeView, readIdle, readIdle);
  // After the effect above, so a new driver learns the current state too.
  useEffect(() => driver.current?.observeParent(idle), [conversationId, enabled, idle, transport]);

  // While the chat is open, its model hears the questions. Once it is left, the sidebar asks for them.
  useEffect(() => (enabled ? showAelixConversation(conversationId) : undefined), [conversationId, enabled]);
  const open = hasOpenQuestion(state);
  useEffect(() => {
    if (open !== undefined) syncOpenQuestions(conversationId, open);
  }, [conversationId, open]);

  const actions = useMemo<ChildRecordsCommands>(
    () => ({
      expand: (...args) => driver.current?.expand(...args),
      retryRead: (...args) => driver.current?.retryRead(...args),
      steer: (...args) => driver.current?.steer(...args) ?? { problem: 'unavailable' },
      stop: (...args) => driver.current?.stop(...args),
      lookUp: (...args) => driver.current?.lookUp(...args),
      dismiss: (...args) => driver.current?.dismiss(...args),
      answer: (...args) => driver.current?.answer(...args),
      checkQuestions: () => driver.current?.checkQuestions(),
      wakeNow: () => driver.current?.wakeNow(),
    }),
    []
  );
  return (
    <ChildRecordsActionsContext.Provider value={actions}>
      <ChildRecordsContext.Provider value={state}>{children}</ChildRecordsContext.Provider>
    </ChildRecordsActionsContext.Provider>
  );
};

/** The conversation's S3 model, or null where it does not run. */
export const useChildRecordsState = (): ChildRecordsState | null => useContext(ChildRecordsContext);

export const useChildRecordsActions = (): ChildRecordsCommands | null => useContext(ChildRecordsActionsContext);

/** The S3 records bound to one parent card, matched to its progress rows. */
export function useCardChildRecords(cardId: string, rowIds: readonly string[], cardEpoch?: string): CardRecords {
  const state = useChildRecordsState();
  // Child IDs are printable ASCII tokens, so the joined key is unambiguous and stable across renders.
  const rows = rowIds.join('\u0000');
  return useMemo(
    () =>
      cardId ? presentCardChildren(state, cardId, rows ? rows.split('\u0000') : [], cardEpoch) : EMPTY_CARD_RECORDS,
    [state, cardId, rows, cardEpoch]
  );
}

/** Whether this conversation's runtime offers S3 child reads. */
export const useChildRecordsSupported = (): boolean => useChildRecordsState()?.supported === true;
