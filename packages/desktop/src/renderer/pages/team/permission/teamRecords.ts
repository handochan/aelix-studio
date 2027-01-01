/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { useSyncExternalStore } from 'react';
import type { Difference } from './useFollowers';

type Ref<T> = { current: T };

/** What `useFollowers` knows of a Team. It outlives the page, because a choice is also applied without the page. */
type TeamRecord = {
  leaderConversationId: string;
  /** The page is there and applies what is still to come. Otherwise `ClosedTeams` does. */
  isOpen: boolean;
  /** Members that do not have the permission of the leader. */
  differencesRef: Ref<Record<string, Difference>>;
  /** The modes of the agents as last read, by a box of the page or by `useFollowers`. */
  liveRef: Ref<Record<string, string | undefined>>;
  versionsRef: Ref<Record<string, number>>;
  /** What the boxes show. That can be older than what was read here, so a change is read again. */
  boxesRef: Ref<Record<string, string | undefined>>;
  /**
   * The last choice in the box of the leader. What belongs to a former one must not change anything any more. `null`
   * when the user has signed out.
   */
  choiceRef: Ref<object | null>;
  attemptsRef: Ref<Map<string, Promise<void>>>;
  /** Members without an agent when a choice of the leader was refused. One can still come up with the former mode. */
  missedRef: Ref<Set<string>>;
};

let teams = new Map<string, TeamRecord>();
let version = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** To be called when `differencesRef`, `liveRef` or `missedRef` of a Team has changed. */
export const recordChanged = (): void => {
  version += 1;
  listeners.forEach((listener) => listener());
};

const recordOf = (team_id: string): TeamRecord => {
  const known = teams.get(team_id);
  if (known) return known;
  const team: TeamRecord = {
    leaderConversationId: '',
    isOpen: false,
    differencesRef: { current: {} },
    liveRef: { current: {} },
    versionsRef: { current: {} },
    boxesRef: { current: {} },
    choiceRef: { current: {} },
    attemptsRef: { current: new Map() },
    missedRef: { current: new Set() },
  };
  teams.set(team_id, team);
  return team;
};

export const useTeamRecord = (team_id: string): TeamRecord => {
  useSyncExternalStore(subscribe, () => version);
  return recordOf(team_id);
};

/** Marks the page of a Team as open. Returns what is to be done when it is closed. */
export const openTeam = (team_id: string, leaderConversationId: string): (() => void) => {
  const team = recordOf(team_id);
  Object.assign(team, { leaderConversationId, isOpen: true });
  recordChanged();
  return () => {
    team.isOpen = false;
    // Only what comes by itself goes on. For all else the agents are asked when the page is opened again.
    const automatic = Object.entries(team.differencesRef.current).filter(([, { isAutomatic }]) => isAutomatic);
    team.differencesRef.current = Object.fromEntries(automatic);
    recordChanged();
  };
};

/** The Teams without a page, with the members to which the choice of the leader still comes, or that may need it. */
export const useClosedTeams = () => {
  useSyncExternalStore(subscribe, () => version);
  return [...teams].flatMap(([team_id, { leaderConversationId, isOpen, differencesRef, missedRef }]) => {
    const automatic = Object.keys(differencesRef.current).filter((id) => differencesRef.current[id].isAutomatic);
    const memberIds = [...new Set([...automatic, ...missedRef.current])];
    return isOpen || memberIds.length === 0 ? [] : [{ team_id, leaderConversationId, memberIds }];
  });
};

/** When somebody signs out. What is still under way keeps the former records, and does not begin a change any more. */
export const forgetTeams = (): void => {
  teams.forEach(({ choiceRef }) => (choiceRef.current = null));
  teams = new Map();
  recordChanged();
};
