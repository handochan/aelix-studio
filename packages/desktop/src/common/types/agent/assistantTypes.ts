/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

// Mirror of aionui-api-types/src/assistant.rs.
// Any shape change on either side requires a same-PR update on the other.

export type AssistantSource = 'builtin' | 'generated' | 'user';
export type AssistantAgentStatus = 'missing' | 'online' | 'offline' | 'unchecked';
export type AssistantAgentSource = 'internal' | 'builtin' | 'extension' | 'custom';

export const BUILTIN_AELIX_AGENT_ID = 'builtin-aelix';

/** Identify the generated picker entry for Studio's built-in Aelix agent. */
export function isBuiltinAelixAssistant(assistant?: Pick<Assistant, 'source' | 'agent_id'>): boolean {
  return assistant?.source === 'generated' && assistant.agent_id === BUILTIN_AELIX_AGENT_ID;
}

/**
 * The native Aelix profile an assistant follows: its name, where Aelix found it and the exact file
 * version the user chose. The profile file keeps the settings; an assistant holds no copy of them.
 */
export type AelixProfileRef = {
  name: string;
  scope: 'bundled' | 'user' | 'project';
  revision: string;
};

/**
 * Whether the host keeps a profile on assistants and opens their sessions with it. A host that
 * does returns the field on every assistant, `null` when unset. Without it an assistant named
 * after a restricted profile would run as plain Aelix, so nothing offers profiles then.
 */
export function supportsAelixProfiles(assistants: readonly Pick<Assistant, 'aelix_profile'>[]): boolean {
  return assistants.some((assistant) => assistant.aelix_profile !== undefined);
}

/** Whether an assistant starts the built-in Aelix agent: its own entry, and every other assistant that runs on it. */
export function startsBuiltinAelix(assistant?: Pick<Assistant, 'agent_id' | 'aelix_profile'>): boolean {
  return assistant?.agent_id === BUILTIN_AELIX_AGENT_ID || Boolean(assistant?.aelix_profile);
}

/** Whether an assistant can be selected to start a conversation. */
export function canStartAssistantConversation(assistant: Pick<Assistant, 'enabled' | 'agent_status'>): boolean {
  return assistant.enabled !== false && assistant.agent_status !== 'missing' && assistant.agent_status !== 'offline';
}

export type AssistantAgent = {
  type: string;
  source: AssistantAgentSource;
  acp_backend?: string;
};

export function assistantRuntimeKey(assistant?: Pick<Assistant, 'agent'> | null): string {
  return assistant?.agent?.acp_backend || assistant?.agent?.type || '';
}

export function isAionrsAssistant(assistant?: Pick<Assistant, 'agent'> | null): boolean {
  return assistant?.agent?.type === 'aionrs';
}

/**
 * Whether the agent of an assistant asks before it runs a command as long as its permission has the mode `default`.
 * Known only of the two agents that come with Studio: others follow their own rules, and some never ask.
 */
export function asksBeforeCommands(
  assistant?: Pick<Assistant, 'agent_id' | 'aelix_profile' | 'agent'> | null
): boolean {
  return startsBuiltinAelix(assistant ?? undefined) || isAionrsAssistant(assistant);
}

export interface Assistant {
  id: string;
  source: AssistantSource;
  name: string;
  name_i18n: Record<string, string>;
  description?: string;
  description_i18n: Record<string, string>;
  avatar?: string;
  enabled: boolean;
  sort_order: number;
  agent_id: string;
  agent?: AssistantAgent;
  enabled_skills: string[];
  custom_skill_names: string[];
  disabled_builtin_skills: string[];
  context?: string;
  context_i18n: Record<string, string>;
  prompts: string[];
  prompts_i18n: Record<string, string[]>;
  models: string[];
  last_used_at?: number;
  agent_status: AssistantAgentStatus;
  agent_status_message?: string;
  team_selectable: boolean;
  team_block_reason?: string;
  deletable: boolean;
  /** `null` when the assistant follows no profile; absent when the host cannot start one with a profile. */
  aelix_profile?: AelixProfileRef | null;
}

export interface AssistantProfile {
  name: string;
  name_i18n: Record<string, string>;
  description?: string;
  description_i18n: Record<string, string>;
  avatar?: string;
}

export interface AssistantState {
  enabled: boolean;
  sort_order: number;
  last_used_at?: number;
}

export interface AssistantEngine {
  agent_id: string;
  agent?: AssistantAgent;
}

export interface AssistantRules {
  content: string;
  storage_mode: string;
}

export interface AssistantPrompts {
  recommended: string[];
  recommended_i18n: Record<string, string[]>;
}

export interface AssistantDefaultScalar {
  mode: string;
  value?: string;
}

export interface AssistantDefaultList {
  mode: string;
  value: string[];
}

export interface AssistantDefaults {
  model: AssistantDefaultScalar;
  permission: AssistantDefaultScalar;
  thought_level: AssistantDefaultScalar;
  skills: AssistantDefaultList;
  mcps: AssistantDefaultList;
}

export interface AssistantDefaultsRequest {
  model?: AssistantDefaultScalar;
  permission?: AssistantDefaultScalar;
  thought_level?: AssistantDefaultScalar;
  skills?: AssistantDefaultList;
  mcps?: AssistantDefaultList;
}

export interface AssistantCapabilities {
  default_skill_ids: string[];
  custom_skill_names: string[];
  default_disabled_builtin_skill_ids: string[];
}

export interface AssistantPreferences {
  last_model_id?: string;
  last_permission_value?: string;
  last_thought_level_value?: string;
  last_skill_ids: string[];
  last_disabled_builtin_skill_ids: string[];
  last_mcp_ids: string[];
}

export interface AssistantDetail {
  id: string;
  source: AssistantSource;
  agent_status: AssistantAgentStatus;
  agent_status_message?: string;
  team_selectable: boolean;
  team_block_reason?: string;
  deletable: boolean;
  aelix_profile?: AelixProfileRef | null;
  profile: AssistantProfile;
  state: AssistantState;
  engine: AssistantEngine;
  rules: AssistantRules;
  prompts: AssistantPrompts;
  defaults: AssistantDefaults;
  capabilities: AssistantCapabilities;
  preferences: AssistantPreferences;
}

export interface CreateAssistantRequest {
  id?: string;
  name: string;
  description?: string;
  avatar?: string;
  agent_id?: string;
  enabled_skills?: string[];
  custom_skill_names?: string[];
  disabled_builtin_skills?: string[];
  prompts?: string[];
  models?: string[];
  name_i18n?: Record<string, string>;
  description_i18n?: Record<string, string>;
  prompts_i18n?: Record<string, string[]>;
  recommended_prompts?: string[];
  recommended_prompts_i18n?: Record<string, string[]>;
  defaults?: AssistantDefaultsRequest;
  /** Left out, an update keeps the stored profile; `null` clears it. */
  aelix_profile?: AelixProfileRef | null;
}

export type UpdateAssistantRequest = Partial<Omit<CreateAssistantRequest, 'id'>> & {
  id: string;
};

export interface SetAssistantStateRequest {
  id: string;
  enabled?: boolean;
  sort_order?: number;
  last_used_at?: number;
}

export interface ImportAssistantsRequest {
  assistants: CreateAssistantRequest[];
}

export interface ImportError {
  id: string;
  error: string;
}

export interface ImportAssistantsResult {
  imported: number;
  skipped: number;
  failed: number;
  errors: ImportError[];
}
