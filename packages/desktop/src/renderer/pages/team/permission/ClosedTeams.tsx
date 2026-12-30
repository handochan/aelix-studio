/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect } from 'react';
import { forgetTeams, useClosedTeams } from './teamRecords';
import { useFollowers } from './useFollowers';

type Props = ReturnType<typeof useClosedTeams>[number];

const ClosedTeam: React.FC<Props> = ({ team_id, leaderConversationId, memberIds }) => {
  useFollowers(team_id, leaderConversationId, memberIds);
  return null;
};

/**
 * Applies the choice of the leader at the end of a turn also when the page of the Team is closed, by the same rule. It
 * is there for as long as somebody is signed in, and has a Team only while something is still to come.
 */
const ClosedTeams: React.FC = () => {
  const teams = useClosedTeams();
  useEffect(() => forgetTeams, []);
  return teams.map((team) => <ClosedTeam key={team.team_id} {...team} />);
};

export default ClosedTeams;
