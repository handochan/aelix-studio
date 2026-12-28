/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import type { AelixProfileRef, Assistant } from '@/common/types/agent/assistantTypes';
import { onUserChange } from '@/renderer/hooks/context/AuthContext';
import {
  createNativeResources,
  type ProfilePreview,
  type ResourceFailure,
} from '@/renderer/services/runtime/NativeResources';
import type { TFunction } from 'i18next';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import useSWR, { mutate, useSWRConfig } from 'swr';
import { useMissingModelProblem } from './useAionCliModel';

export type AelixProfileEntry = { ref: AelixProfileRef; description: string };

/** The whole list, null when it could not be read, undefined until it was read once. */
type AelixProfileList = readonly AelixProfileEntry[] | null | undefined;

/**
 * An assistant's profile against the profiles Aelix finds now. Only a complete list can show that a
 * profile changed or is gone. Without one the state is `unknown`, which holds nothing back: the
 * runtime checks the exact profile itself and refuses to open a session it cannot apply it to.
 */
export type AelixProfileState = 'checking' | 'unknown' | 'current' | 'changed' | 'missing';

const P = 'settings.aelixNative.assistantProfile';
const PROFILES_KEY = 'studio.aelixProfiles';
const MAX_PAGES = 25;

async function loadProfiles(): Promise<AelixProfileEntry[] | null> {
  const client = createNativeResources();
  try {
    let page = await client.global.listProfiles();
    for (let read = 1; page.status === 'success' && !page.data.complete && read < MAX_PAGES; read++) {
      // oxlint-disable-next-line no-await-in-loop -- each continuation needs the previous page's cursor
      page = await client.global.nextProfiles(page.data);
    }
    return page.status === 'success' && page.data.complete ? [...page.data.profiles] : null;
  } finally {
    client.dispose();
  }
}

// The list belongs to the signed-in user.
onUserChange(() => void mutate(PROFILES_KEY, undefined));

/** The profile Aelix now resolves for a name, whatever its source or version. */
export const findAelixProfile = (profiles: AelixProfileList, name: string): AelixProfileEntry | undefined =>
  profiles?.find((entry) => entry.ref.name === name);

export function aelixProfileState(ref: AelixProfileRef, profiles: AelixProfileList): AelixProfileState {
  if (profiles === undefined) return 'checking';
  if (profiles === null) return 'unknown';
  const found = findAelixProfile(profiles, ref.name)?.ref;
  if (!found) return 'missing';
  return found.scope === ref.scope && found.revision === ref.revision ? 'current' : 'changed';
}

/** Why a new session with this profile would be refused, or undefined when nothing speaks against it. */
export function aelixProfileProblem(
  ref: AelixProfileRef,
  profiles: AelixProfileList,
  t: TFunction
): string | undefined {
  const state = aelixProfileState(ref, profiles);
  if (state !== 'changed' && state !== 'missing') return undefined;
  // Aelix brings the bundled profiles, so only a new version of Studio changes one.
  const updated =
    state === 'changed' && ref.scope === 'bundled' && findAelixProfile(profiles, ref.name)?.ref.scope === 'bundled';
  return t(`${P}.${updated ? 'updated' : state}`, { profile: ref.name });
}

/**
 * The profiles, read once for every open screen and again when the window gets focus: they are
 * edited outside Studio, for example with the Aelix CLI.
 */
export function useAelixProfiles(enabled = true): AelixProfileList {
  return useSWR(enabled ? PROFILES_KEY : null, loadProfiles, { revalidateOnFocus: true }).data;
}

/** The settings of exactly this version, once they are read. Undefined also when the file has another one. */
export function useAelixProfileSettings(ref: AelixProfileRef | null | undefined): ProfilePreview | undefined {
  return useSWR(ref ? ['studio.aelixProfile', ref.name, ref.revision] : null, async ([, name, revision]) => {
    const client = createNativeResources();
    try {
      const reply = await client.global.showProfile(name);
      return reply.status === 'success' && reply.data.ref.revision === revision ? reply.data : undefined;
    } finally {
      client.dispose();
    }
  }).data;
}

/** How a profile must write the Team tools: native puts `acp_` and the server's name before each tool of a client's MCP server. */
export const TEAM_TOOL_PREFIX = 'acp_aionui-team__';

const namesTeamTools = (tools: readonly string[] | null): boolean =>
  tools !== null && tools.some((tool) => tool.startsWith(TEAM_TOOL_PREFIX));

/** A tool list keeps the Team tools from an assistant unless it names them. */
export const leavesOutTeamTools = (tools: readonly string[] | null): boolean =>
  tools !== null && !namesTeamTools(tools);

/**
 * Why chats cannot start with a profile, as far as its settings tell. Native loads a profile's own
 * extensions only at launch, and it refuses a tool that does not exist: the Team tools exist only for
 * the members of a Team.
 */
export function profileStartProblem({ tools, policy }: ProfilePreview): 'extensions' | 'teamOnly' | undefined {
  if (policy.extensions.length > 0) return 'extensions';
  return namesTeamTools(tools) ? 'teamOnly' : undefined;
}

/** Read the list again, for example after a preview found a newer version than the list holds. */
export function useRefreshAelixProfiles(): () => void {
  const { mutate: refresh } = useSWRConfig();
  return useCallback(() => void refresh(PROFILES_KEY), [refresh]);
}

/** Why a new session with this assistant would be refused because of its profile. */
export function useProfileProblem(assistant: Pick<Assistant, 'aelix_profile'> | null | undefined): string | undefined {
  const { t } = useTranslation();
  const ref = assistant?.aelix_profile;
  const profiles = useAelixProfiles(Boolean(ref));
  return ref ? aelixProfileProblem(ref, profiles, t) : undefined;
}

/**
 * Why the first screen holds back a message to this assistant: its profile, or an agent without a model.
 * The screen shows the reason, keeps the text and leads to the settings of the assistant, which solve both.
 */
export function useAssistantProfileProblem(assistant: Assistant | null | undefined): string | undefined {
  const profileProblem = useProfileProblem(assistant);
  const modelProblem = useMissingModelProblem(assistant);
  return profileProblem ?? modelProblem;
}

/** The assistants, for screens that know only an id. Read once a session did not open, not before. */
const useAssistantsOnce = (needed: boolean): readonly Assistant[] | undefined =>
  useSWR(needed ? 'assistants.list' : null, () => ipcBridge.assistants.list.invoke()).data;

/** Why new sessions with an assistant would be refused because of its profile, by assistant id. */
export function useProfileProblemOf(needed: boolean): (assistantId: string | undefined) => string | undefined {
  const { t } = useTranslation();
  const assistants = useAssistantsOnce(needed);
  const profiles = useAelixProfiles(Boolean(assistants?.some(({ aelix_profile }) => aelix_profile)));
  return (assistantId) => {
    const ref = assistants?.find(({ id }) => id === assistantId)?.aelix_profile;
    return ref ? aelixProfileProblem(ref, profiles, t) : undefined;
  };
}

export type RefusedProfileAdvice = {
  text: string;
  /** Whether the user solves it in the settings of the assistant. */
  inAssistant: boolean;
};

/** What helps after Aelix refused to open a chat of this assistant because of a profile. */
export function useRefusedProfileAdvice(
  assistantId: string | undefined,
  refusal: ResourceFailure | undefined
): RefusedProfileAdvice | undefined {
  const { t } = useTranslation();
  const ref = useAssistantsOnce(refusal !== undefined)?.find(({ id }) => id === assistantId)?.aelix_profile;
  const profiles = useAelixProfiles(Boolean(ref));
  const notLoaded = refusal?.reason === 'profile-unavailable' && refusal.name === ref?.name;
  const settings = useAelixProfileSettings(notLoaded ? ref : undefined);
  if (!ref || !refusal) return undefined;
  const problem = aelixProfileProblem(ref, profiles, t);
  if (problem) return { text: problem, inAssistant: true };
  if (aelixProfileState(ref, profiles) !== 'current') return undefined;

  // The profile is the version the assistant refers to, so the reason lies in this chat or its folder.
  const refused = refusal.original ?? undefined;
  if (notLoaded) {
    const cause = (settings && profileStartProblem(settings)) ?? 'unusable';
    return { text: t(`${P}.${cause}`, { profile: ref.name }), inAssistant: true };
  }
  if (refused?.revision === ref.revision) {
    return { text: t(`${P}.shadowed`, { profile: ref.name }), inAssistant: false };
  }
  // The chat keeps the reference it was created with, also after the assistant got another one.
  return refused || refusal.name ? { text: t(`${P}.outdated`), inAssistant: false } : undefined;
}
