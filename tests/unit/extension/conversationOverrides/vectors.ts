/**
 * The extension override contract that ACP and Studio share (ACP `docs/studio-extension-overrides.md`),
 * with each `$fixture` reference replaced by the earlier case it names.
 */
import path from 'node:path';
import fixtures from '@/renderer/services/runtime/NativeResources/ExtensionOverrides/studio-7-extension-overrides-v1.json';

export type Json = Record<string, unknown>;

export const VECTOR_FILE = path.resolve(
  __dirname,
  '../../../../packages/desktop/src/renderer/services/runtime/NativeResources/ExtensionOverrides',
  'studio-7-extension-overrides-v1.json'
);

const cases = new Map<string, Json>();

function expand(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expand);
  if (!value || typeof value !== 'object') return value;
  const reference = (value as Json).$fixture;
  if (typeof reference !== 'string') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, expand(entry)]));
  }
  const [id, pointer] = reference.split('#');
  const keys = pointer.split('/').slice(1);
  return structuredClone(keys.reduce<unknown>((node, key) => (node as Json)[key], cases.get(id)));
}

for (const example of fixtures as Json[]) cases.set(String(example.id), expand(example) as Json);

export function vector(id: string): Json {
  const found = cases.get(id);
  if (!found) throw new Error(`Missing vector ${id}`);
  return found;
}

/** The request that a vector answers: its own, or that of the case it builds on. */
export function postOf(id: string): { bindingId: string; method: string; payload: Json } {
  const { post, on } = vector(id);
  return (post ?? postOf(String(on))) as { bindingId: string; method: string; payload: Json };
}
