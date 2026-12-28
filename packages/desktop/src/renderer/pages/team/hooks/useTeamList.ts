// src/renderer/pages/team/hooks/useTeamList.ts
import { ipcBridge } from '@/common';
import { useAuth } from '@renderer/hooks/context/AuthContext';
import type { TTeam } from '@/common/types/team/teamTypes';
import { useCallback, useEffect } from 'react';
import useSWR from 'swr';
import { noteListedConfirmations } from '@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync';
import { getConversationOrNull } from '@/renderer/pages/conversation/utils/conversationCache';
import { removeTeamWithCronCleanup } from '../utils/removeTeamAssistantWithCronCleanup';
import { pruneOrphanTeamStorage } from '../utils/teamStorage';

/** Every read reports the waiting requests, also one that returns the same list as before. */
const readTeams = async (user_id: string): Promise<TTeam[]> => {
  const teams = await ipcBridge.team.list.invoke({ user_id });
  for (const { conversation_id, pending_confirmations } of teams.flatMap((team) => team.assistants)) {
    if (conversation_id) noteListedConfirmations(conversation_id, pending_confirmations ?? 0);
  }
  return teams;
};

export function useTeamList() {
  const { user } = useAuth();
  const user_id = user?.id ?? 'system_default_user';

  const { data, mutate } = useSWR<TTeam[]>(`teams/${user_id}`, () => readTeams(user_id), {
    revalidateOnFocus: false,
  });
  const teams = data ?? [];

  // Refresh list when backend creates/removes a team (e.g. via MCP), when a team gets a new member,
  // and after a gap in which such events were lost
  useEffect(() => {
    const unsubListChanged = ipcBridge.team.listChanged.on(() => {
      void mutate();
    });
    const unsubCreated = ipcBridge.team.created.on(() => {
      void mutate();
    });
    const unsubRemoved = ipcBridge.team.removed.on(() => {
      void mutate();
    });
    const unsubRenamed = ipcBridge.team.renamed.on(() => {
      void mutate();
    });
    const unsubSpawned = ipcBridge.team.agentSpawned.on(() => {
      void mutate();
    });
    const unsubReconnected = ipcBridge.realtime.reconnected.on(() => {
      void mutate();
    });
    return () => {
      unsubListChanged();
      unsubCreated();
      unsubRemoved();
      unsubRenamed();
      unsubSpawned();
      unsubReconnected();
    };
  }, [mutate]);

  // Drop per-team localStorage for teams no longer present. Covers both the
  // frontend removeTeam path below and backend/MCP deletion (WS team.removed,
  // which only mutates the list), and cleans up historically-leaked keys.
  // Gate on a loaded list: SWR's pre-fetch `data` is `undefined`, and treating
  // that as "no teams" would wipe every team's prefs on each cold start.
  useEffect(() => {
    if (data === undefined) return;
    pruneOrphanTeamStorage(data.map((t) => t.id));
  }, [data]);

  const removeTeam = useCallback(
    async (id: string) => {
      const team = teams.find((item) => item.id === id);
      if (team) {
        await removeTeamWithCronCleanup({
          team,
          getConversation: getConversationOrNull,
          removeCronJob: (job_id) => ipcBridge.cron.removeJob.invoke({ job_id }),
          removeTeam: (params) => ipcBridge.team.remove.invoke(params),
        });
      } else {
        await ipcBridge.team.remove.invoke({ id });
      }
      localStorage.removeItem(`team-active-slot-${id}`);
      await mutate();
    },
    [teams, mutate]
  );

  return { teams, mutate, removeTeam };
}
