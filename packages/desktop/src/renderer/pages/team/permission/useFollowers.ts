/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { ipcBridge } from '@/common';
import { isBackendHttpError } from '@/common/adapter/httpBridge';
import { findConfigOption, rereadAcpConfigOptions } from '@/renderer/hooks/agent/useAcpConfigOptions';
import { getConversationOrNull } from '@/renderer/pages/conversation/utils/conversationCache';
import { isConversationProcessing } from '@/renderer/pages/conversation/utils/conversationRuntime';
import { recordChanged, useTeamRecord } from './teamRecords';

/** The names under which the agents know the mode that never asks. */
const FULL_AUTO = new Set([
  'yolo',
  'yoloNoSandbox',
  'bypassPermissions',
  'full-access',
  'agent-full-access',
  ':danger-full-access',
]);
const isFullAuto = (mode: string): boolean => FULL_AUTO.has(mode);

/** Time for a change to reach the members, before a difference is looked at. */
const SETTLE_MS = 500;
/** How often a comparison is repeated while an agent is still starting. */
const CHECK_TRIES = 60;
const CHECK_WAIT_MS = 1000;

export type Difference = {
  /** What the member did when this was found: it ran commands without asking, or it asked. */
  fullAuto: boolean;
  /** The choice of the leader was refused for it. Otherwise it is only known that the two differ. */
  isPending: boolean;
  /** The choice is applied by itself at the end of its turn. Otherwise somebody has to press the button. */
  isAutomatic: boolean;
  /** The member works, and the notice says that the choice is applied when it is done. */
  isWaiting: boolean;
};

/** A member that does not have the permission of the leader. */
export type Follower = { conversation_id: string; fullAuto: boolean; isWaiting: boolean };

type Permission = { optionId: string; value: string; values: string[] };

/** `null` if the conversation is gone, `undefined` if it cannot be read. */
const isWorking = async (id: string): Promise<boolean | null | undefined> => {
  try {
    const conversation = await getConversationOrNull(id);
    return conversation && isConversationProcessing(conversation);
  } catch {
    return undefined;
  }
};

/**
 * Knows which members do not have the permission of the leader. The Host refuses another permission for a member that
 * works, and does not apply it later. So the choice of the leader is applied again when the turn of the member ends.
 *
 * What the leader and a member have is read from their agents, not taken from memory. So the last choice wins, wherever
 * it was made, and a member that runs commands without asking while the leader asks is always named.
 *
 * To make a member ask is always safe. It is only raised by itself at the end of the turn for which that was refused.
 */
export function useFollowers(team_id: string, leaderConversationId: string, allConversationIds: string[]) {
  const memberKey = allConversationIds.filter((id) => id !== leaderConversationId).join('\n');
  const memberIds = useMemo(() => (memberKey ? memberKey.split('\n') : []), [memberKey]);

  const { differencesRef, liveRef, versionsRef, boxesRef, choiceRef, attemptsRef, missedRef } = useTeamRecord(team_id);
  const differences = differencesRef.current;
  const live = liveRef.current;
  const note = useCallback(
    (id: string, difference: Difference | undefined) => {
      const { [id]: _known, ...others } = differencesRef.current;
      differencesRef.current = difference ? { ...others, [id]: difference } : others;
      recordChanged();
    },
    [differencesRef]
  );
  const learn = useCallback(
    (id: string, mode: string | undefined) => {
      versionsRef.current[id] = (versionsRef.current[id] ?? 0) + 1;
      if (liveRef.current[id] === mode) return;
      liveRef.current = { ...liveRef.current, [id]: mode };
      recordChanged();
    },
    [liveRef, versionsRef]
  );

  /** `null` for an agent without such an option. */
  const read = useCallback(
    async (conversation_id: string): Promise<Permission | null> => {
      for (;;) {
        const version = versionsRef.current[conversation_id];
        const { config_options } = await ipcBridge.team.getConfigOptions.invoke({ team_id, conversation_id });
        const option = findConfigOption(config_options, 'mode', ['mode']);
        const value = option?.current_value || undefined;
        // If something else has been learned since, this answer can be the older one. Only another one can tell.
        const isNewest = versionsRef.current[conversation_id] === version || liveRef.current[conversation_id] === value;
        if (!isNewest) continue;
        learn(conversation_id, value);
        if (!option || !value) return null;
        return { optionId: option.id, value, values: (option.options ?? []).map((choice) => choice.value) };
      }
    },
    [learn, team_id]
  );
  const onBoxMode = useCallback(
    (id: string, mode: string | undefined) => {
      boxesRef.current[id] = mode;
      // A box that goes with its page says nothing about the agent.
      if (mode === undefined) return;
      const isKnown = liveRef.current[id] === mode;
      learn(id, mode);
      if (!isKnown) void read(id).catch(() => {});
    },
    [learn, read]
  );
  /** `undefined` without an agent. The next one starts with the stored permission. */
  const readIfRunning = useCallback(
    (id: string) =>
      read(id).catch((error: unknown): undefined => {
        if (isBackendHttpError(error) && (error.status === 404 || error.status === 409)) return undefined;
        throw error;
      }),
    [read]
  );
  /** Without an agent, what was last seen of the leader counts, but only if it asks. */
  const readLeaderMode = useCallback(async (): Promise<string | null | undefined> => {
    const leader = await readIfRunning(leaderConversationId);
    if (leader !== undefined) return leader && leader.value;
    const last = liveRef.current[leaderConversationId];
    return last !== undefined && !isFullAuto(last) ? last : undefined;
  }, [leaderConversationId, readIfRunning]);

  const give = useCallback(
    async (id: string, { optionId, values }: Permission, mode: string) => {
      const value = values.includes(mode) ? mode : isFullAuto(mode) ? 'yolo' : 'default';
      await ipcBridge.team.setConfigOption.invoke({ team_id, conversation_id: id, option_id: optionId, value });
      learn(id, value);
    },
    [learn, team_id]
  );

  /** Gives a member the permission that the leader has now. If that fails, the member stays named. */
  const follow = useCallback(
    (id: string): Promise<void> => {
      const running = attemptsRef.current.get(id);
      if (running) return running;
      const choice = choiceRef.current;
      if (!choice) return Promise.resolve();
      const attempt = async () => {
        const wanted = await readLeaderMode();
        const member = await readIfRunning(id);
        if (choiceRef.current !== choice) return;
        if (!wanted) throw new Error('The permission of the leader is not known.');
        if (member === undefined) missedRef.current.add(id);
        const isRaise = isFullAuto(wanted);
        // A member is only raised if this is what is still to come for it.
        const isMeant = !isRaise || differencesRef.current[id]?.fullAuto === false;
        if (member && isRaise !== isFullAuto(member.value) && isMeant) {
          await give(id, member, wanted);
          if (isRaise) {
            // Another device can have gone back to asking since the leader was read. Then the member goes back, too.
            const now = await read(leaderConversationId).catch((): null => null);
            if (!now || !isFullAuto(now.value)) await give(id, member, now?.value ?? 'default');
            if (!now) throw new Error('The permission of the leader is not known any more.');
          }
        }
        if (choiceRef.current === choice) note(id, undefined);
      };
      const promise = attempt()
        .catch(async () => {
          // If the next turn has begun at once, its end is the next chance.
          const isNextTurn = (await isWorking(id)) === true;
          const known = differencesRef.current[id];
          if (choiceRef.current !== choice || !known) return;
          const isAutomatic = known.isAutomatic && (known.fullAuto || isNextTurn);
          note(id, { ...known, isAutomatic, isWaiting: false });
        })
        .finally(() => {
          attemptsRef.current.delete(id);
          rereadAcpConfigOptions(id);
          rereadAcpConfigOptions(leaderConversationId);
        });
      attemptsRef.current.set(id, promise);
      return promise;
    },
    [give, leaderConversationId, note, read, readIfRunning, readLeaderMode]
  );

  /** For a member whose turn may have ended unseen. */
  const followIfIdle = useCallback(
    async (id: string) => {
      if ((await isWorking(id)) !== true) await follow(id);
    },
    [follow]
  );

  /**
   * A raise is only made by itself at the end of the turn for which it was refused. If that has ended unheard, or events
   * were missed, somebody can have made the member ask on purpose since. Then the raise is only offered.
   */
  const offerRaise = useCallback(
    async (id: string, hasGap: boolean) => {
      const known = differencesRef.current[id];
      if (!known?.isAutomatic || known.fullAuto || (!hasGap && (await isWorking(id)) === true)) return;
      if (differencesRef.current[id] === known) note(id, { ...known, isAutomatic: false, isWaiting: false });
    },
    [differencesRef, note]
  );

  /** Somebody asks for it. If the member works, it is applied when it is done, like a choice of the leader. */
  const followNow = useCallback(
    async (id: string) => {
      const known = differencesRef.current[id];
      if (!known) return;
      const mode = liveRef.current[id];
      const fullAuto = mode === undefined ? known.fullAuto : isFullAuto(mode);
      note(id, { ...known, fullAuto, isPending: true, isAutomatic: true });
      await follow(id);
      const left = differencesRef.current[id];
      if (left?.isAutomatic && !left.isWaiting && (await isWorking(id)) && differencesRef.current[id] === left) {
        note(id, { ...left, isWaiting: true });
      }
    },
    [follow, note]
  );

  /**
   * Passes the choice of the leader on to the members. Resolves to `false` if there is no success to report: some of
   * them could not follow yet, which the notice then says, or there has been another choice since.
   */
  const propagateMode = useCallback(
    async (mode: string): Promise<boolean> => {
      if (!choiceRef.current) return false;
      const choice = {};
      choiceRef.current = choice;
      // An attempt that has begun before must not land after this choice.
      await Promise.all(attemptsRef.current.values());
      if (choiceRef.current !== choice) return false;
      try {
        await ipcBridge.team.setSessionMode.invoke({ team_id, session_mode: mode });
        if (choiceRef.current === choice) {
          missedRef.current.clear();
          memberIds.forEach((id) => note(id, undefined));
        }
        return true;
      } catch (error) {
        const members = await Promise.all(
          memberIds.map(async (id): Promise<{ id: string; isBehind?: boolean; isMissed?: boolean }> => {
            const permission = await readIfRunning(id).catch((): 'unknown' => 'unknown');
            if (permission === 'unknown') return { id };
            if (permission === null) return { id, isBehind: false };
            if (permission) return { id, isBehind: isFullAuto(permission.value) !== isFullAuto(mode) };
            // An agent that is starting for a turn can still come up with the former permission, whatever the last one had.
            learn(id, undefined);
            const isStarting = await isWorking(id);
            return isStarting === null ? { id, isBehind: false } : { id, isBehind: isStarting, isMissed: true };
          })
        );
        const leader = await readIfRunning(leaderConversationId).catch((): undefined => undefined);
        if (choiceRef.current !== choice) return false;
        for (const { id, isBehind, isMissed } of members) {
          if (isMissed) missedRef.current.add(id);
          else missedRef.current.delete(id);
          if (isBehind) {
            note(id, { fullAuto: !isFullAuto(mode), isPending: true, isAutomatic: true, isWaiting: true });
          } else if (isBehind === false) note(id, undefined);
        }
        const behind = members.filter(({ isBehind }) => isBehind);
        behind.forEach(({ id }) => void followIfIdle(id));
        // The notice compares with the leader. It cannot say anything if the leader does not have the choice itself.
        if (leader && isFullAuto(leader.value) !== isFullAuto(mode)) {
          rereadAcpConfigOptions(leaderConversationId);
          throw error;
        }
        if (behind.length > 0) return false;
        // The Host also refuses it for a member that works and has this permission already, and for one without an
        // agent, for which it keeps the choice. Then all is as chosen.
        const isRefusal = isBackendHttpError(error) && error.status === 400;
        if (!isRefusal || members.some(({ isBehind }) => isBehind === undefined)) throw error;
        return true;
      } finally {
        // Nothing reports that the members have another permission now, so their boxes ask. A box reports nothing if it
        // has shown the same before, so what is known here is read again as well.
        memberIds.forEach(rereadAcpConfigOptions);
        const known = memberIds.filter((id) => liveRef.current[id] !== undefined);
        [leaderConversationId, ...known].forEach((id) => void read(id).catch(() => {}));
      }
    },
    [followIfIdle, leaderConversationId, learn, memberIds, note, read, readIfRunning, team_id]
  );

  /** A choice in the box of a member counts more than the one of the leader before it. */
  const chooseForMember = useCallback(
    async <T>(id: string, choose: () => Promise<T>): Promise<T> => {
      await attemptsRef.current.get(id);
      const result = await choose();
      missedRef.current.delete(id);
      note(id, undefined);
      void read(id).catch(() => {});
      return result;
    },
    [note, read]
  );

  /**
   * Compares a member with the leader. One that runs commands without asking while the leader asks is always named,
   * whoever has made it so. Resolves to `false` if it has to be done again.
   */
  const check = useCallback(
    async (id: string): Promise<boolean> => {
      const choice = choiceRef.current;
      let member: string | undefined;
      let leader: string | null | undefined;
      try {
        const permission = await readIfRunning(id);
        if (permission === undefined) {
          learn(id, undefined);
          const isStarting = await isWorking(id);
          if (isStarting === null) {
            // The member is gone, so nothing is to come for it any more.
            missedRef.current.delete(id);
            note(id, undefined);
          }
          // Without a turn there is nothing to compare. In a turn, the agent is still starting.
          return isStarting === false || isStarting === null;
        }
        if (permission === null) return true;
        member = permission.value;
        leader = await readLeaderMode();
        if (leader === null) return true;
      } catch {
        // If an agent cannot be asked, what was last seen of it counts.
      }
      member ??= liveRef.current[id];
      leader ??= liveRef.current[leaderConversationId];
      // A box that shows something else would not see the next change either.
      if (member !== boxesRef.current[id]) rereadAcpConfigOptions(id);
      if (leader !== boxesRef.current[leaderConversationId]) rereadAcpConfigOptions(leaderConversationId);
      if (choiceRef.current !== choice || !member || !leader) return false;
      if (differencesRef.current[id]) return true;

      const isMissed = missedRef.current.delete(id);
      if (isMissed) recordChanged();
      const fullAuto = isFullAuto(member);
      if (isFullAuto(leader) === fullAuto || (!fullAuto && !isMissed)) return true;
      const isAutomatic = isMissed && fullAuto;
      note(id, { fullAuto, isPending: isMissed, isAutomatic, isWaiting: isAutomatic });
      if (isAutomatic) void followIfIdle(id);
      return true;
    },
    [followIfIdle, leaderConversationId, learn, note, readIfRunning, readLeaderMode]
  );

  const isOpenRef = useRef(true);
  useEffect(() => {
    isOpenRef.current = true;
    return () => {
      isOpenRef.current = false;
    };
  }, []);
  const checkUntilDone = useCallback(
    async (id: string) => {
      for (let tries = 0; tries < CHECK_TRIES && isOpenRef.current; tries += 1) {
        if (await check(id)) return;
        await new Promise((resolve) => setTimeout(resolve, CHECK_WAIT_MS));
      }
    },
    [check]
  );

  useEffect(() => {
    // A member can only run something in a turn. So it is compared whenever one starts, whatever the boxes know.
    const stopStarts = ipcBridge.acpConversation.responseStream.on(({ type, conversation_id }) => {
      if (type === 'start' && memberIds.includes(conversation_id)) void checkUntilDone(conversation_id);
    });
    const stopTurns = ipcBridge.conversation.turnCompleted.on(({ session_id }) => {
      if (memberIds.includes(session_id) && differencesRef.current[session_id]?.isAutomatic) void follow(session_id);
    });
    // Events can have been missed, and other devices can have made a choice. A member that has to ask is made to do so.
    const lookAgain = (hasGap: boolean) => {
      if (hasGap) {
        missedRef.current.clear();
        recordChanged();
      }
      for (const id of memberIds) {
        const known = differencesRef.current[id];
        if (known?.isAutomatic && known.fullAuto) void followIfIdle(id);
        else {
          void offerRaise(id, hasGap);
          void checkUntilDone(id);
        }
      }
    };
    lookAgain(false);
    const stopReconnects = ipcBridge.realtime.reconnected.on(() => lookAgain(true));
    const onVisible = () => {
      if (document.visibilityState !== 'hidden') lookAgain(false);
    };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopStarts();
      stopTurns();
      stopReconnects();
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [checkUntilDone, follow, followIfIdle, memberIds, offerRaise]);

  const leaderMode = live[leaderConversationId];
  const suspects =
    leaderMode !== undefined && !isFullAuto(leaderMode)
      ? memberIds.filter((id) => isFullAuto(live[id] ?? '') && !differences[id]).join('\n')
      : '';
  // A suspicion is looked into until it is settled: the member is named, it has followed, or it has no agent.
  const suspectsRef = useRef(suspects);
  suspectsRef.current = suspects;
  const isSuspicious = suspects !== '';
  useEffect(() => {
    if (!isSuspicious) return;
    const timer = setInterval(() => suspectsRef.current.split('\n').forEach((id) => void check(id)), SETTLE_MS);
    return () => clearInterval(timer);
  }, [check, isSuspicious]);

  const followers = useMemo(
    () =>
      memberIds.flatMap((conversation_id): Follower[] => {
        const difference = differences[conversation_id];
        if (!difference) return [];
        const mode = live[conversation_id];
        const fullAuto = mode === undefined ? difference.fullAuto : isFullAuto(mode);
        if (leaderMode !== undefined && isFullAuto(leaderMode) === fullAuto) return [];
        // A member that asks although the leader does not is only named while the choice of the leader is still to come.
        if (!fullAuto && !difference.isPending) return [];
        return [{ conversation_id, fullAuto, isWaiting: difference.isWaiting }];
      }),
    [differences, leaderMode, live, memberIds]
  );

  return { followers, followNow, propagateMode, chooseForMember, onBoxMode };
}
