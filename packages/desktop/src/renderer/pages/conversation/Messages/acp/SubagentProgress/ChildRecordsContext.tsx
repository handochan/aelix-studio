import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import {
  createHostChildRecordsTransport,
  startChildRecords,
  type ChildRecordsState,
  type ChildRecordsTransport,
} from '@/renderer/services/runtime/ChildRecords';
import { EMPTY_CARD_RECORDS, presentCardChildren, type CardRecords } from './cardChildren';

const ChildRecordsContext = createContext<ChildRecordsState | null>(null);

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
  useEffect(() => {
    setState(null);
    if (!enabled) return undefined;
    const driver = startChildRecords({
      conversationId,
      transport: transport ?? createHostChildRecordsTransport(),
      onChange: setState,
    });
    return () => driver.dispose();
  }, [conversationId, enabled, transport]);
  return <ChildRecordsContext.Provider value={state}>{children}</ChildRecordsContext.Provider>;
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
