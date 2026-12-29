/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import { assistantRuntimeKey, BUILTIN_AELIX_AGENT_ID, type AssistantDetail } from '@/common/types/agent/assistantTypes';
import { aelixStartModel, loadNativeAuthCatalog } from '@/renderer/services/runtime/nativeAuth';
import { fetchManagedAgents } from '@/renderer/utils/model/agentTypes';

/**
 * Resolve the `model` value a team agent should send to `POST /api/teams`.
 *
 * Backend `service.rs` consumes `input.model` verbatim with no default, so an
 * empty or backend-name-only value (e.g. "gemini") ends up persisted as
 * `use_model: null`. Downstream, GeminiSendBox / AionrsSendBox gate the
 * textarea on `current_model?.useModel` and render disabled. See mnemo #297.
 *
 * This resolver reads assistant-owned defaults first and then falls back to
 * backend-safe defaults when the selected assistant has no explicit model.
 * On Aelix, which does no work without a model, that is the one with which the
 * start page starts a chat.
 *
 * For ACP backends (claude, codex, acp) the model is resolved from the
 * agent's handshake data or cached model info so the backend receives a
 * valid model ID (e.g. "claude-sonnet-4-5-20250514") instead of the bare
 * backend name.
 */
export async function resolveDefaultTeamAgentModel(params: {
  assistant_id?: string;
  assistant_backend?: string;
}): Promise<string> {
  const { assistant_id, assistant_backend } = params;

  const assistantDetail = await resolveAssistantDetail(assistant_id);
  if (assistantDetail) {
    const assistantModel = resolveAssistantModel(assistantDetail);
    if (assistantModel) {
      return assistantModel;
    }

    // An Aelix profile may bring its own model, so nothing is set for it.
    if (assistantDetail.engine.agent_id === BUILTIN_AELIX_AGENT_ID && !assistantDetail.aelix_profile) {
      return (await resolveAelixStartModel()) ?? 'default';
    }

    return resolveBackendDefaultModel(assistantRuntimeKey({ agent: assistantDetail.engine.agent }));
  }

  return resolveBackendDefaultModel(assistant_backend);
}

async function resolveAssistantDetail(assistant_id?: string): Promise<AssistantDetail | undefined> {
  if (!assistant_id) return undefined;

  try {
    const detail = (await ipcBridge.assistants.get.invoke({ id: assistant_id })) as AssistantDetail | null;
    return detail ?? undefined;
  } catch {
    return undefined;
  }
}

function resolveAssistantModel(detail: AssistantDetail): string | undefined {
  if (detail.defaults.model.mode === 'fixed' && detail.defaults.model.value) {
    return detail.defaults.model.value;
  }

  // An Aelix profile brings its own model. The last used one would override it.
  if (detail.defaults.model.mode === 'auto' && !detail.aelix_profile && detail.preferences.last_model_id) {
    return detail.preferences.last_model_id;
  }

  return undefined;
}

let startModel: Promise<string | null> | undefined;

/** All members of a new Team are resolved at once and share one look at the catalogs. */
function resolveAelixStartModel(): Promise<string | null> {
  startModel ??= Promise.all([loadNativeAuthCatalog(), fetchManagedAgents()])
    .then(([catalog, agents]) =>
      aelixStartModel(
        catalog,
        agents.find(({ id }) => id === BUILTIN_AELIX_AGENT_ID)
      )
    )
    .finally(() => {
      startModel = undefined;
    });
  return startModel;
}

function resolveBackendDefaultModel(assistant_backend?: string): Promise<string> {
  if (assistant_backend === 'gemini') {
    return resolveGeminiDefaultModel();
  }

  if (assistant_backend === 'aionrs') {
    return resolveAionrsDefaultModel();
  }

  if (assistant_backend === 'antigravity') {
    return resolveAntigravityDefaultModel();
  }

  return resolveAcpDefaultModel(assistant_backend ?? 'acp');
}

async function resolveAcpDefaultModel(_assistant_backend: string): Promise<string> {
  return 'default';
}

async function resolveAntigravityDefaultModel(): Promise<string> {
  // An empty model means "no --model flag": team provisioning persists it
  // verbatim, the session layer filters empty ids to None, and agy runs on
  // its own default model — the exact path direct chat already uses. The
  // 'default' placeholder is not a real agy model id and fails every team
  // turn with UserLlmProviderModelNotFound while agy's discovery is empty.
  return '';
}

async function resolveGeminiDefaultModel(): Promise<string> {
  // The legacy 'gemini.defaultModel' config key has been removed after the
  // Gemini → ACP consolidation. Always fall back to the 'auto' alias.
  return 'auto';
}

async function resolveAionrsDefaultModel(): Promise<string> {
  return 'default';
}
