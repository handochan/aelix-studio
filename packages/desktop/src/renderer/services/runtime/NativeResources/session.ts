import { createRequestId, isRecord, requestRelay } from '../RunningInput/transport';
import {
  extensionApplied,
  extensionId,
  extensionOverride,
  extensionPage,
  extensionRefusal,
  readExtensions,
  type ExtensionOverride,
  type SessionExtensions,
} from './ExtensionOverrides';
import {
  decode,
  names,
  pageLimit,
  profileApplied,
  profileName,
  profilePreview,
  profileRef,
  projectWrite,
  relayMethods,
  relayRefusal,
  resourceKind,
  selectionChanges,
  sessionProfiles,
  sessionSelections,
  token,
  toolsApplied,
} from './parse';
import {
  byteLength,
  createPages,
  createProfilePages,
  failure,
  invalidInput,
  invalidReply,
  reconcileWrite,
  RELAY_REQUEST_BYTES,
  RELAY_RESPONSE_BYTES,
  rpcFailure,
  staleBinding,
  stalePage,
  success,
  transportFailure,
  unsupported,
  type Receipt,
} from './recovery';
import type {
  ProfileRef,
  ResourceChange,
  ResourceKind,
  ResourceMismatch,
  ResourceResult,
  SessionCapabilities,
  SessionProfiles,
  SessionSelections,
  SessionSource,
  WriteReport,
} from './types';

const methods = {
  profilesList: '_aelix/session/profiles/list',
  profilesShow: '_aelix/session/profiles/show',
  profilesUse: '_aelix/session/profiles/use',
  setActiveTools: '_aelix/session/tools/set-active',
  selectionsList: '_aelix/session/selections/list',
  selectionsSet: '_aelix/session/selections/set',
  extensionsList: '_aelix/session/extensions/overrides/list',
  extensionsSet: '_aelix/session/extensions/overrides/set',
  lookup: '_aelix/session/requests/lookup',
} as const;

/** Two minutes of receipt reads, on top of the two minutes that the Host waits for the reply itself. */
const RECEIPT_READS = 60;
const RECEIPT_INTERVAL_MS = 2_000;

const kinds = ['tool', 'skill', 'mcp'] as const;
type Method = keyof typeof methods;
type WriteMethod = 'profilesUse' | 'setActiveTools' | 'selectionsSet' | 'extensionsSet';
type Binding = {
  source: SessionSource;
  capabilities: SessionCapabilities;
  lifetime: AbortController;
};

function capabilities(value: unknown): SessionCapabilities | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined;
  const bindingId = decode(token, value.bindingId);
  const requests = decode(relayMethods, value.requests);
  const notifications = decode(relayMethods, value.notifications);
  if (!bindingId || !requests || !notifications) return undefined;
  // These features use no notification, so other names are ignored. A name in both directions is malformed.
  if (notifications.some((name) => requests.includes(name))) return undefined;
  return Object.freeze({
    bindingId,
    profilesList: requests.includes(methods.profilesList),
    profilesShow: requests.includes(methods.profilesShow),
    profilesUse: requests.includes(methods.profilesUse),
    setActiveTools: requests.includes(methods.setActiveTools),
    selectionsList: requests.includes(methods.selectionsList),
    selectionsSet: requests.includes(methods.selectionsSet),
    extensionsList: requests.includes(methods.extensionsList),
    extensionsSet: requests.includes(methods.extensionsSet),
    lookup: requests.includes(methods.lookup),
  });
}

function result<T>(
  value: unknown,
  parse: (value: unknown) => T,
  method: Method,
  writing: boolean
): ResourceResult<T> | undefined {
  if (isRecord(value) && value.accepted === false) {
    return decode(
      (reply) =>
        method === 'extensionsList' || method === 'extensionsSet'
          ? extensionRefusal(reply, writing)
          : relayRefusal(reply, method, writing),
      value
    );
  }
  const data = decode(parse, value);
  return data === undefined ? undefined : success(data);
}

function writeMismatches(outcome: ResourceResult<{ mismatches: readonly ResourceMismatch[] }>) {
  return outcome.status === 'success' ? outcome.data.mismatches : outcome.mismatches;
}

export function createSessionResources(conversationId: string, owner: AbortSignal) {
  const path = '/api/conversations/' + encodeURIComponent(conversationId) + '/acp-extensions';
  const profiles = createProfilePages<SessionProfiles>();
  const selections = {
    tool: createPages<SessionSelections>(),
    skill: createPages<SessionSelections>(),
    mcp: createPages<SessionSelections>(),
  };
  let binding: Binding | undefined;
  let discovery = 0;
  let writing = false;

  function clearPages(): void {
    profiles.clear();
    for (const kind of kinds) selections[kind].clear();
  }

  function clearBinding(): void {
    binding?.lifetime.abort();
    binding = undefined;
    clearPages();
  }

  function invalidate(): void {
    discovery++;
    clearBinding();
  }

  owner.addEventListener('abort', invalidate, { once: true });

  async function discover(): Promise<ResourceResult<SessionCapabilities>> {
    if (owner.aborted) return staleBinding();
    const run = ++discovery;
    const reply = await requestRelay(path, undefined, owner, RELAY_RESPONSE_BYTES, () => run === discovery);
    if (owner.aborted || run !== discovery) return staleBinding();
    if (reply.kind === 'failure') {
      clearBinding();
      return transportFailure(reply.failure, false);
    }
    const next = capabilities(reply.data);
    if (!next) {
      clearBinding();
      return invalidReply(false);
    }
    if (JSON.stringify(next) !== JSON.stringify(binding?.capabilities)) {
      clearBinding();
      binding = {
        source: { source: 'session', conversationId, bindingId: next.bindingId },
        capabilities: next,
        lifetime: new AbortController(),
      };
    }
    if (
      !next.profilesList &&
      !next.profilesShow &&
      !next.profilesUse &&
      !next.setActiveTools &&
      !next.selectionsList &&
      !next.selectionsSet &&
      !next.extensionsList &&
      !next.extensionsSet
    )
      return unsupported();
    return success(next);
  }

  function check(context: Binding | undefined, method: Method, expectedBinding?: string) {
    if (owner.aborted || context !== binding) return staleBinding();
    if (!context) return expectedBinding === undefined ? unsupported() : staleBinding();
    if (expectedBinding !== undefined && expectedBinding !== context.source.bindingId) return staleBinding();
    if (!context.capabilities[method]) return unsupported();
    return undefined;
  }

  async function call<T>(
    context: Binding,
    method: Method,
    payload: Record<string, unknown>,
    parse: (value: unknown) => T,
    mutation = false
  ): Promise<ResourceResult<T>> {
    const unavailable = check(context, method);
    if (unavailable) return unavailable;
    const body = JSON.stringify({ bindingId: context.source.bindingId, method: methods[method], payload });
    if (byteLength(body) > RELAY_REQUEST_BYTES) return failure('invalid-input', 'EXT_TOO_LARGE');
    const isWanted = () => context === binding;
    const reply = await requestRelay(path, body, context.lifetime.signal, RELAY_RESPONSE_BYTES, isWanted);
    if (context !== binding || owner.aborted) {
      return mutation ? failure('unknown', 'EXT_STALE_BINDING', 'lookup-and-refresh') : staleBinding();
    }
    if (reply.kind === 'success') {
      return (
        result(isRecord(reply.data) ? reply.data.result : undefined, parse, method, mutation) ?? invalidReply(mutation)
      );
    }
    const outcome = transportFailure(reply.failure, mutation);
    if (outcome.status === 'detached' || outcome.status === 'unauthenticated' || outcome.status === 'stale') {
      invalidate();
    }
    return outcome;
  }

  async function listProfiles(limit?: number): Promise<ResourceResult<SessionProfiles>> {
    if (limit !== undefined && decode(pageLimit, limit) === undefined) return invalidInput();
    const context = binding;
    if (!context) return check(context, 'profilesList') ?? unsupported();
    return profiles.first(
      (page) => call(context, 'profilesList', page, (value) => sessionProfiles(value, context.source)),
      limit
    );
  }

  async function nextProfiles(previous: SessionProfiles): Promise<ResourceResult<SessionProfiles>> {
    const context = binding;
    if (!context || previous.bindingId !== context.source.bindingId) return staleBinding();
    return profiles.next(
      (page) => call(context, 'profilesList', page, (value) => sessionProfiles(value, context.source)),
      previous
    );
  }

  async function showProfile(name: string) {
    if (!decode(profileName, name)) return invalidInput();
    const context = binding;
    if (!context) return check(context, 'profilesShow') ?? unsupported();
    return profiles.inspect(() =>
      call(context, 'profilesShow', { name }, (value) => profilePreview(value, name, false))
    );
  }

  async function listSelections(kind: ResourceKind, limit?: number, mismatches?: readonly ResourceMismatch[]) {
    if (!decode(resourceKind, kind) || (limit !== undefined && decode(pageLimit, limit) === undefined))
      return invalidInput();
    const context = binding;
    if (!context) return check(context, 'selectionsList') ?? unsupported();
    return selections[kind].first(
      (page) =>
        call(context, 'selectionsList', { kind, ...page }, (value) => sessionSelections(value, context.source, kind)),
      limit,
      mismatches && (() => mismatches)
    );
  }

  async function nextSelections(previous: SessionSelections) {
    const context = binding;
    if (!context || previous.bindingId !== context.source.bindingId) return staleBinding();
    if (!decode(resourceKind, previous.kind)) return invalidInput();
    return selections[previous.kind].next(
      (page) =>
        call(context, 'selectionsList', { kind: previous.kind, ...page }, (value) =>
          sessionSelections(value, context.source, previous.kind)
        ),
      previous
    );
  }

  async function listExtensions(): Promise<ResourceResult<SessionExtensions>> {
    const context = binding;
    if (!context) return check(context, 'extensionsList') ?? unsupported();
    return readExtensions(context.source, (page) => call(context, 'extensionsList', page, extensionPage));
  }

  async function lookup<T>(
    context: Binding,
    requestId: string,
    method: WriteMethod,
    parse: (value: unknown) => T
  ): Promise<Receipt<T>> {
    const reply = await call(context, 'lookup', { requestId }, (value): Receipt<T> => {
      if (!isRecord(value)) return { status: 'unavailable' };
      if (value.status === 'pending' || value.status === 'unknown' || value.status === 'unavailable') {
        return { status: value.status };
      }
      if (value.status === 'completed') {
        if ('result' in value && !('rpcCode' in value)) {
          const outcome = result(value.result, parse, method, true);
          if (outcome) return { status: 'completed', outcome };
        }
        if (!('result' in value) && typeof value.rpcCode === 'number' && Number.isSafeInteger(value.rpcCode)) {
          return { status: 'completed', outcome: rpcFailure(value.rpcCode, true) };
        }
      }
      return { status: 'unavailable' };
    });
    return reply.status === 'success' ? reply.data : { status: 'unavailable' };
  }

  /**
   * An approved extension change restarts the agent, which can outlast the request. Its receipt then says how it
   * ended. Reading a receipt never sends the change again.
   */
  async function settledReceipt<T>(read: () => Promise<Receipt<T>>): Promise<Receipt<T>> {
    let receipt = await read();
    for (let reads = 1; receipt.status === 'pending' && reads < RECEIPT_READS && !owner.aborted; reads++) {
      // oxlint-disable-next-line no-await-in-loop -- wait for the change to end before asking again
      await new Promise((resolve) => setTimeout(resolve, RECEIPT_INTERVAL_MS));
      // oxlint-disable-next-line no-await-in-loop -- one read at a time
      receipt = await read();
    }
    return receipt;
  }

  async function mutate<T, State>(
    context: Binding | undefined,
    method: WriteMethod,
    expectedBinding: string,
    payload: Record<string, unknown>,
    parse: (value: unknown) => T,
    refresh: (outcome: ResourceResult<T>) => Promise<ResourceResult<State>>
  ): Promise<WriteReport<T, State>> {
    const unavailable = check(context, method, expectedBinding);
    if (unavailable || !context) return { outcome: unavailable ?? staleBinding() };
    if (writing) return { outcome: failure('refused', 'busy', 'wait-idle') };
    writing = true;
    try {
      clearPages();
      const requestId = createRequestId();
      const outcome = await call(context, method, { ...payload, requestId }, parse, true);
      if (owner.aborted) return { outcome: staleBinding() };
      if (outcome.status === 'invalid-input') return { outcome };
      if (outcome.status === 'unauthenticated') return { outcome, requestId };
      let refreshedBinding: Binding | undefined;
      const report = await reconcileWrite(
        outcome,
        requestId,
        binding === context && context.capabilities.lookup
          ? () => {
              const read = () => lookup(context, requestId, method, parse);
              return method === 'extensionsSet' ? settledReceipt(read) : read();
            }
          : undefined,
        async (settled) => {
          if (owner.aborted) return staleBinding();
          if (!binding) {
            const discovered = await discover();
            if (discovered.status !== 'success') return discovered;
          }
          // A retired binding's differences must not be attributed to its replacement.
          refreshedBinding = binding;
          return refresh(context === binding ? settled : staleBinding());
        }
      );
      if (owner.aborted) return { outcome: staleBinding() };
      const fresh =
        report.refresh?.status === 'success' && refreshedBinding !== binding ? staleBinding() : report.refresh;
      const notSent =
        outcome.status === 'refused' && (outcome.reason === 'EXT_UNAVAILABLE' || outcome.reason === 'EXT_RATE_LIMITED');
      if (binding !== context && !notSent && outcome.status !== 'stale' && outcome.status !== 'detached') {
        return {
          outcome: failure('unknown', 'EXT_STALE_BINDING', 'lookup-and-refresh'),
          requestId,
          refresh: fresh,
        };
      }
      return { ...report, refresh: fresh };
    } finally {
      writing = false;
    }
  }

  return {
    discover,
    invalidate,
    currentBindingId: () => binding?.source.bindingId,
    listProfiles,
    nextProfiles,
    showProfile,
    profileView: profiles.view,
    listSelections: (kind: ResourceKind, limit?: number) => listSelections(kind, limit),
    nextSelections,
    peekSelections: (kind: ResourceKind) => selections[kind].peek(),
    async useProfile(bindingId: string, profile: ProfileRef | null) {
      const ref = profile === null ? null : decode(profileRef, profile);
      if (ref === undefined) return { outcome: invalidInput() };
      return mutate(
        binding,
        'profilesUse',
        bindingId,
        { profile: ref },
        (value) => profileApplied(value, ref),
        async () => {
          const [fresh] = await Promise.all([
            listProfiles(),
            ...(binding?.capabilities.selectionsList ? [listSelections('tool'), listSelections('skill')] : []),
          ]);
          return fresh;
        }
      );
    },
    async setActiveTools(bindingId: string, namesToSet: readonly string[]) {
      const selected = decode(names, namesToSet);
      if (!selected) return { outcome: invalidInput() };
      return mutate(
        binding,
        'setActiveTools',
        bindingId,
        { names: selected },
        (value) => toolsApplied(value, selected),
        () => listSelections('tool')
      );
    },
    listExtensions,
    /** Restarts the conversation's agent after its approval, so tool and profile lists are stale afterwards. */
    async setExtension(bindingId: string, id: string, value: ExtensionOverride) {
      if (!decode(extensionId, id) || !decode(extensionOverride, value)) return { outcome: invalidInput() };
      return mutate(
        binding,
        'extensionsSet',
        bindingId,
        { extensionId: id, value },
        (reply) => extensionApplied(reply, id, value),
        listExtensions
      );
    },
    async setProjectSelections(snapshot: SessionSelections, changes: readonly ResourceChange[]) {
      if (!decode(resourceKind, snapshot.kind)) return { outcome: invalidInput() };
      if (snapshot.bindingId !== binding?.source.bindingId) return { outcome: staleBinding() };
      if (snapshot !== selections[snapshot.kind].peek()) return { outcome: stalePage() };
      if (!snapshot.scopes.project.writable) return { outcome: failure('refused', 'scope-readonly') };
      const selected = decode((value) => selectionChanges(value, snapshot), changes);
      if (!selected) return { outcome: invalidInput() };
      const { bindingId, kind } = snapshot;
      return mutate(
        binding,
        'selectionsSet',
        bindingId,
        { scope: 'project', kind, changes: selected },
        (value) => projectWrite(value, kind),
        (outcome) => listSelections(kind, undefined, writeMismatches(outcome))
      );
    },
  };
}
