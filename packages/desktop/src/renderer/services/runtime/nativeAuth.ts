import type { NativeAuthCatalog, NativeAuthCommand, NativeAuthReply } from '@aionui/web-host';
import {
  buildAgentRuntimeModelInfo,
  getReportedCurrentModelId,
  type AgentRuntimeCatalog,
} from '@/renderer/utils/model/agentRuntimeCatalog';

export const NATIVE_AUTH_CATALOG_KEY = 'studio.nativeAuth.catalog';

/** ACP uses the provider-qualified identifier, including any slashes in the model ID. */
export const aelixModelId = (provider: string, model: string): string => `${provider}/${model}`;

/** The provider to start with: the one that the helper names, if the user is signed in there. */
export const nativeStartProvider = (catalog: NativeAuthCatalog): NativeAuthCatalog['providers'][number] | undefined =>
  catalog.providers.find(({ id, configured, source }) => id === catalog.defaultProvider && (configured || source));

/** The model that Settings → Model shows before the user picks one: a default saved for Aelix comes first. */
export function nativeStartModel(catalog: NativeAuthCatalog): string | null {
  const provider = nativeStartProvider(catalog);
  return provider?.defaultModel ? aelixModelId(provider.id, provider.defaultModel) : null;
}

/**
 * The model with which something new on Aelix starts while none is picked, fixed or remembered: a chat of the start
 * page and a member of a Team. Null when there is none that can be used. `agent` is the catalog row of Aelix.
 */
export function aelixStartModel(
  catalog: NativeAuthCatalog | null | undefined,
  agent: AgentRuntimeCatalog | null | undefined
): string | null {
  const usable = (catalog?.providers ?? []).flatMap(({ id, models }) =>
    models.filter(({ available }) => available).map((model) => aelixModelId(id, model.id))
  );
  const advertised = buildAgentRuntimeModelInfo(agent)?.available_models.map(({ id }) => id) ?? [];
  // The agent also uses what the helper does not see: the models of extensions, and a key that stands only in
  // the shell profile. If the last session ran on such a model, the start stays with it.
  const lastModelId = getReportedCurrentModelId(agent);
  if (lastModelId && advertised.includes(lastModelId) && !usable.includes(lastModelId)) return lastModelId;
  const modelId = catalog ? nativeStartModel(catalog) : null;
  return modelId && (usable.includes(modelId) || advertised.includes(modelId)) ? modelId : null;
}

export async function loadNativeAuthCatalog(): Promise<NativeAuthCatalog | null> {
  const reply = await requestNativeAuth({ action: 'catalog' });
  return reply.ok && 'providers' in reply.data ? reply.data : null;
}

declare global {
  interface Window {
    __studioNativeAuth?: { request: (command: NativeAuthCommand) => Promise<NativeAuthReply> };
  }
}

/** Secret-bearing requests bypass generic HTTP logging, interceptors and automatic replay. */
export async function requestNativeAuth(command: NativeAuthCommand): Promise<NativeAuthReply> {
  try {
    if (window.__studioNativeAuth) return await window.__studioNativeAuth.request(command);
    const response = await fetch('/api/studio/native-auth', {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Studio-Auth': '1' },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(25000),
    });
    if (!response.ok) return { ok: false, code: response.status === 401 ? 'UNAUTHENTICATED' : 'UNAVAILABLE' };
    return (await response.json()) as NativeAuthReply;
  } catch {
    // A lost response may follow a committed mutation. Never replay credentials.
    return { ok: false, code: 'CONNECTION_LOST' };
  }
}
