/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import type { AelixProfileRef, Assistant } from '@/common/types/agent/assistantTypes';
import { onUserChange } from '@/renderer/hooks/context/AuthContext';
import { createNativeResources, type ResourceFailure } from '@/renderer/services/runtime/NativeResources';
import type { TFunction } from 'i18next';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import useSWR, { mutate, useSWRConfig } from 'swr';

export type AelixProfileEntry = { ref: AelixProfileRef; description: string };

/** The whole list, null when it could not be read, undefined until it was read once. */
type AelixProfileList = readonly AelixProfileEntry[] | null | undefined;

/**
 * An assistant's profile against the profiles Aelix finds now. Only a complete list can show that a
 * profile changed or is gone. Without one the state is `unknown`, which holds nothing back: the
 * runtime checks the exact profile itself and refuses to open a session it cannot apply it to.
 */
export type AelixProfileState = 'checking' | 'unknown' | 'current' | 'changed' | 'missing';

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
  return t(`settings.aelixNative.assistantProfile.${state}`, { profile: ref.name });
}

/**
 * The profiles, read once for every open screen and again when the window gets focus: they are
 * edited outside Studio, for example with the Aelix CLI.
 */
export function useAelixProfiles(enabled = true): AelixProfileList {
  return useSWR(enabled ? PROFILES_KEY : null, loadProfiles, { revalidateOnFocus: true }).data;
}

/** Read the list again, for example after a preview found a newer version than the list holds. */
export function useRefreshAelixProfiles(): () => void {
  const { mutate: refresh } = useSWRConfig();
  return useCallback(() => void refresh(PROFILES_KEY), [refresh]);
}

/** Why a new session with this assistant would be refused because of its profile. */
export function useAssistantProfileProblem(
  assistant: Pick<Assistant, 'aelix_profile'> | null | undefined
): string | undefined {
  const { t } = useTranslation();
  const ref = assistant?.aelix_profile;
  const profiles = useAelixProfiles(Boolean(ref));
  return ref ? aelixProfileProblem(ref, profiles, t) : undefined;
}

/**
 * Why Aelix refused a session although the profile is the version the assistant refers to: it does not
 * load that profile in a session, or the project has its own profile of the same name.
 */
function refusedProfileProblem(ref: AelixProfileRef, refusal: ResourceFailure, t: TFunction): string | undefined {
  if (refusal.reason === 'profile-unavailable' && refusal.name === ref.name) {
    return t('settings.aelixNative.assistantProfile.unusable', { profile: ref.name });
  }
  if (refusal.original?.revision === ref.revision) {
    return t('settings.aelixNative.assistantProfile.shadowed', { profile: ref.name });
  }
  return undefined;
}

/**
 * The same by assistant id, for screens that know only the id, and with the refusal where it is known.
 * `needed` once a session did not open, so nothing is read while everything works.
 */
export function useProfileProblemOf(
  needed: boolean
): (assistantId: string | undefined, refusal?: ResourceFailure) => string | undefined {
  const { t } = useTranslation();
  const { data: assistants } = useSWR(needed ? 'assistants.list' : null, () => ipcBridge.assistants.list.invoke());
  const profiles = useAelixProfiles(Boolean(assistants?.some(({ aelix_profile }) => aelix_profile)));
  return (assistantId, refusal) => {
    const ref = assistants?.find(({ id }) => id === assistantId)?.aelix_profile;
    if (!ref) return undefined;
    return refusal && aelixProfileState(ref, profiles) === 'current'
      ? refusedProfileProblem(ref, refusal, t)
      : aelixProfileProblem(ref, profiles, t);
  };
}
