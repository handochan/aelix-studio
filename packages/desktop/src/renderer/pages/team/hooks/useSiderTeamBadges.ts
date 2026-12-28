import type { TTeam } from '@/common/types/team/teamTypes';
import { useWaitingConfirmationCounts } from '@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync';
import { useMemo } from 'react';

/**
 * How many approval requests and questions wait in each Team, for the badge of its sidebar row.
 * The conversation list store hears the members of every Team, also while another chat is open.
 */
export function useSiderTeamBadges(teams: TTeam[]): Map<string, number> {
  const waiting = useWaitingConfirmationCounts();

  return useMemo(
    () =>
      new Map(
        teams.map(({ id, assistants }) => [
          id,
          assistants.reduce((sum, { conversation_id }) => sum + (waiting.get(conversation_id) ?? 0), 0),
        ])
      ),
    [teams, waiting]
  );
}
