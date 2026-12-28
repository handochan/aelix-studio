/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * Aelix profiles as the Studio management helper returns them, and assistants that follow them.
 */

import type { AelixProfileRef, Assistant } from '@/common/types/agent/assistantTypes';
import { vi } from 'vitest';

const revision = (digit: string) => `sha256:${digit.repeat(64)}`;

export const REVIEWER: AelixProfileRef = { name: 'reviewer', scope: 'user', revision: revision('1') };
export const REVIEWER_EDITED: AelixProfileRef = { ...REVIEWER, revision: revision('2') };
export const WRITER: AelixProfileRef = { name: 'writer', scope: 'bundled', revision: revision('3') };

type HelperCommand = { action: string; name?: string; cursor?: string };
type HelperReply = Record<string, unknown>;
/** Settings that differ from the plain profile below, in the shape of `profiles/show`. */
export type ProfileChanges = { profile?: Record<string, unknown>; policy?: Record<string, unknown> };

export const listReply = (refs: AelixProfileRef[], nextCursor: string | null = null): HelperReply => ({
  ok: true,
  data: {
    profiles: refs.map((ref) => ({ ref, description: `${ref.name} description` })),
    diagnostics: [],
    nextCursor,
  },
});

export const failedReply = (): HelperReply => ({ ok: false, code: 'RUNTIME_UNAVAILABLE' });

export const showReply = (ref: AelixProfileRef, changes: ProfileChanges = {}): HelperReply => ({
  ok: true,
  data: {
    profile: {
      ref,
      source: `${ref.scope}:agents/${ref.name}.md`,
      description: `${ref.name} description`,
      promptMode: 'append',
      promptPreview: `${ref.name} prompt`,
      promptTruncated: false,
      provider: null,
      model: null,
      tools: ['read'],
      skills: null,
      approvalMode: 'inherit',
      ...changes.profile,
      policy: {
        builtinTools: true,
        excludeTools: [],
        inheritSkills: true,
        extensions: [],
        inheritExtensions: false,
        contextFiles: true,
        thinking: null,
        role: 'leaf',
        outputCap: 51200,
        timeoutMs: null,
        agents: null,
        ...changes.policy,
      },
    },
  },
});

/** Answer the management helper with the profiles currently in `state`, as files on disk would. */
export function installProfileHelper(initial: AelixProfileRef[] = []) {
  const state = { profiles: initial, changes: {} as ProfileChanges, failing: false };
  const request = vi.fn(async (command: HelperCommand): Promise<HelperReply> => {
    if (state.failing) return failedReply();
    if (command.action === 'profiles/list') return listReply(state.profiles);
    const found = state.profiles.find(({ name }) => name === command.name);
    return found ? showReply(found, state.changes) : { ok: false, code: 'PROFILE_UNAVAILABLE' };
  });
  window.__studioNativeResources = { request: (command) => request(command as HelperCommand) };
  return {
    state,
    request,
    listed: () => request.mock.calls.filter(([{ action }]) => action === 'profiles/list').length,
  };
}

export const aelixAssistant = (overrides: Partial<Assistant> = {}): Assistant => ({
  id: 'assistant-reviewer',
  source: 'user',
  name: 'Aelix · reviewer',
  name_i18n: {},
  description_i18n: {},
  enabled: true,
  sort_order: 1,
  agent_id: 'builtin-aelix',
  agent: { type: 'acp', source: 'builtin', acp_backend: 'aelix' },
  enabled_skills: [],
  custom_skill_names: [],
  disabled_builtin_skills: [],
  context_i18n: {},
  prompts: [],
  prompts_i18n: {},
  models: [],
  agent_status: 'online',
  team_selectable: true,
  deletable: true,
  aelix_profile: REVIEWER,
  ...overrides,
});
