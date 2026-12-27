import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  createHostChildRecordsTransport,
  startChildRecords,
  type ChildRecordsDriver,
  type ChildRecordsState,
  type ChildRecordsTransport,
} from '@/renderer/services/runtime/ChildRecords';
import { EMPTY_CARD_RECORDS, presentCardChildren, type CardRecords } from './cardChildren';

/** What a record view may ask of the model: reads follow what the user opens. */
export type ChildRecordsActions = {
  expand: (epoch: string, childId: string, open: boolean) => void;
  retryRead: (epoch: string, childId: string) => void;
};

const ChildRecordsContext = createContext<ChildRecordsState | null>(null);
const ChildRecordsActionsContext = createContext<ChildRecordsActions | null>(null);

/**
 * Reads one conversation's S3 children (Studio #93) while its chat is open.
 * Without the provider, or for a runtime without S3, cards render as before.
 */
export const ChildRecordsProvider: React.FC<{
  conversationId: string;
  enabled: boolean;
  transport?: ChildRecordsTransport;
  children: React.ReactNode;
}> = ({ conversationId, enabled, transport, children }) => {
  const [state, setState] = useState<ChildRecordsState | null>(null);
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
    return () => {
      driver.current = null;
      started.dispose();
    };
  }, [conversationId, enabled, transport]);
  const actions = useMemo<ChildRecordsActions>(
    () => ({
      expand: (epoch, childId, open) => driver.current?.expand(epoch, childId, open),
      retryRead: (epoch, childId) => driver.current?.retryRead(epoch, childId),
    }),
    []
  );
  return (
    <ChildRecordsActionsContext.Provider value={actions}>
      <ChildRecordsContext.Provider value={state}>{children}</ChildRecordsContext.Provider>
    </ChildRecordsActionsContext.Provider>
  );
};

/** The S3 records bound to one parent card, matched to its progress rows. */
export function useCardChildRecords(cardId: string, rowIds: readonly string[], cardEpoch?: string): CardRecords {
  const state = useContext(ChildRecordsContext);
  // Child IDs are printable ASCII tokens, so the joined key is unambiguous and stable across renders.
  const rows = rowIds.join('\u0000');
  return useMemo(
    () =>
      cardId ? presentCardChildren(state, cardId, rows ? rows.split('\u0000') : [], cardEpoch) : EMPTY_CARD_RECORDS,
    [state, cardId, rows, cardEpoch]
  );
}

/** Whether this conversation's runtime offers S3 child reads. */
export const useChildRecordsSupported = (): boolean => useContext(ChildRecordsContext)?.supported === true;

export const useChildRecordsActions = (): ChildRecordsActions | null => useContext(ChildRecordsActionsContext);
