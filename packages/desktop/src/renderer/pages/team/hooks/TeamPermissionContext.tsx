import { ipcBridge } from '@/common';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import BoxMode from '../permission/BoxMode';
import { openTeam } from '../permission/teamRecords';
import { useFollowers, type Follower } from '../permission/useFollowers';
import { createTeamConfigOptionsPort, type TeamConfigOptionsPort } from './teamConfigOptions';

type TeamPermissionContextValue = {
  /** Whether we are in team mode */
  isTeamMode: true;
  /** Whether the current active agent is the team leader */
  isLeaderAgent: boolean;
  /** Conversation ID of the leader agent */
  leaderConversationId: string;
  /** All agent conversation IDs in this team (for centralized confirmation listening) */
  allConversationIds: string[];
  /** Propagate a permission mode change from the leader to all member agents. `false`: some follow later. */
  propagateMode: (mode: string) => Promise<boolean>;
  /** The members that do not have the permission of the leader */
  followers: Follower[];
  /** Give a member the permission that the leader has now */
  followNow: (conversation_id: string) => Promise<void>;
  /** Trigger session warmup (idempotent, returns cached promise) */
  warmupSession: () => Promise<void>;
  /** Read/write runtime config options through the team-owned session */
  configOptionsPort: TeamConfigOptionsPort;
};

const TeamPermissionContext = createContext<TeamPermissionContextValue | null>(null);

export const TeamPermissionProvider: React.FC<{
  children: React.ReactNode;
  team_id: string;
  isLeaderAgent: boolean;
  leaderConversationId: string;
  allConversationIds: string[];
  runtimeStartingConversationIds: ReadonlySet<string>;
}> = ({
  children,
  team_id,
  isLeaderAgent,
  leaderConversationId,
  allConversationIds,
  runtimeStartingConversationIds,
}) => {
  const warmupPromiseRef = useRef<Promise<void> | null>(null);

  const { followers, followNow, propagateMode, chooseForMember, onBoxMode } = useFollowers(
    team_id,
    leaderConversationId,
    allConversationIds
  );
  useEffect(() => openTeam(team_id, leaderConversationId), [leaderConversationId, team_id]);

  const warmupSession = useCallback((): Promise<void> => {
    if (warmupPromiseRef.current) {
      return warmupPromiseRef.current;
    }

    const promise = ipcBridge.team.ensureSession.invoke({ team_id });
    // Fire-and-forget callers only use warmup as a hint; attach a no-op catch
    // so rejected warmups do not surface as unhandled promise rejections.
    void promise.catch(() => {});
    warmupPromiseRef.current = promise.finally(() => {
      warmupPromiseRef.current = null;
    });
    return warmupPromiseRef.current;
  }, [team_id]);

  // By content: every status of a member brings a new set, and with a new port every member reads its options again.
  const startingKey = [...runtimeStartingConversationIds].join('\n');
  const configOptionsPort = useMemo(() => {
    const starting = new Set(startingKey ? startingKey.split('\n') : []);
    return createTeamConfigOptionsPort({
      team_id,
      warmupSession,
      getConfigOptions: (targetTeamId, conversation_id) =>
        ipcBridge.team.getConfigOptions.invoke({ team_id: targetTeamId, conversation_id }),
      setConfigOption: (conversation_id, option_id, value) => {
        const set = () => ipcBridge.team.setConfigOption.invoke({ team_id, conversation_id, option_id, value });
        const isMode = option_id === 'permission_mode' || option_id === 'mode';
        return isMode && conversation_id !== leaderConversationId ? chooseForMember(conversation_id, set) : set();
      },
      isConfigOptionBlocked: (conversation_id, _option_id, category) =>
        starting.has(conversation_id) ||
        (conversation_id === leaderConversationId && category === 'mode' && starting.size > 0),
    });
  }, [chooseForMember, leaderConversationId, startingKey, team_id, warmupSession]);

  const value = useMemo<TeamPermissionContextValue>(
    () => ({
      isTeamMode: true,
      isLeaderAgent,
      leaderConversationId,
      allConversationIds,
      propagateMode,
      followers,
      followNow,
      warmupSession,
      configOptionsPort,
    }),
    [
      isLeaderAgent,
      leaderConversationId,
      allConversationIds,
      propagateMode,
      followers,
      followNow,
      warmupSession,
      configOptionsPort,
    ]
  );

  return (
    <TeamPermissionContext.Provider value={value}>
      {allConversationIds.map((id) => (
        <BoxMode key={id} conversation_id={id} configOptionsPort={configOptionsPort} onBoxMode={onBoxMode} />
      ))}
      {children}
    </TeamPermissionContext.Provider>
  );
};

/**
 * Returns team permission context if inside a team, or null for standalone conversations.
 * This ensures all team-only logic is gated behind a null check — no impact on single agent mode.
 */
export const useTeamPermission = (): TeamPermissionContextValue | null => {
  return useContext(TeamPermissionContext);
};
