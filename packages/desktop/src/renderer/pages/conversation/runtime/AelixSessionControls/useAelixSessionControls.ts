/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { wsEmitter } from '@/common/adapter/httpBridge';
import {
  createNativeResources,
  type ExtensionOverride,
  type NativeSessionResources,
  type ProfileCatalogView,
  type ProfilePreview,
  type ProfileRef,
  type ResourceFailure,
  type ResourceResult,
  type SessionCapabilities,
  type SessionExtensions,
  type SessionProfiles,
  type SessionSelections,
  type WriteReport,
} from '@/renderer/services/runtime/NativeResources';
import type { HostTurnState } from '@/renderer/services/runtime/RunningInput/decideSend';
import { useLatestRef } from '@/renderer/hooks/ui/useLatestRef';
import { onConversationRuntimeReady } from '@/renderer/pages/conversation/utils/ensureConversationRuntime';
import { Message } from '@arco-design/web-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { bringsLockedTools, extensionNotice, leavesAgentStopped } from '../AelixExtensions/notice';
import { KEY, sameRef } from './labels';

/** Upper bound on continuation reads for one list, so a misbehaving cursor chain cannot spin. */
const PAGE_LIMIT = 25;

/** The Host refused a write with one of these before it sent anything. */
const NOT_SENT = ['EXT_UNAVAILABLE', 'EXT_RATE_LIMITED'];

/** The user has to hear about a write like this, also when another runtime took over right after it. */
const isUnsaved = (outcome: ResourceResult<unknown>): outcome is ResourceFailure =>
  outcome.status === 'unknown' || outcome.status === 'refused';

export type Availability =
  | { kind: 'checking' }
  | { kind: 'detached' }
  | { kind: 'update-required' }
  | { kind: 'sign-in' }
  | { kind: 'error' }
  | { kind: 'ready'; capabilities: SessionCapabilities };

export type ControlsPanel = 'profile' | 'tools' | 'extensions';
export type WriteTarget = 'profile' | 'tools' | 'extension' | 'restore';
export type ControlsNotice = {
  tone: 'success' | 'info' | 'warning' | 'error';
  /** Key under `conversation.aelixControls.notice`. */
  key: string;
  values?: Record<string, string | number>;
};

/** What the user last confirmed before a write, kept so recovery can restore only picked items. */
export type Baseline = {
  profile: ProfileRef | null;
  activeAgent: string | null;
  /** `undefined` when the tool override was never read; `null` means inherit; `[]` means no tools. */
  toolOverride: readonly string[] | null | undefined;
};

export type RecoveryState = { failure: ResourceFailure; baseline: Baseline };
export type RestoreChoice = { profile: boolean; tools: boolean };

export type AelixSessionControlsOptions = {
  conversationId: string;
  /** Builtin Aelix conversation outside Team mode. Other agents never mount the controls. */
  enabled: boolean;
  hostState: HostTurnState;
  /** Existing model controls own their refresh; this asks them to read again after a profile change. */
  onProfileApplied?: () => void;
};

export type AelixSessionControls = {
  conversationId: string;
  enabled: boolean;
  availability: Availability;
  profiles?: ProfileCatalogView<SessionProfiles>;
  profilesFailure?: ResourceFailure;
  tools?: SessionSelections;
  toolsFailure?: ResourceFailure;
  skills?: SessionSelections;
  extensions?: SessionExtensions;
  extensionsFailure?: ResourceFailure;
  /** The extension change that waits for its approval or is being applied. The row keeps its value until then. */
  changing?: { id: string; value: ExtensionOverride };
  /** An extension change left this conversation without a running agent. Only a restarted agent takes prompts. */
  agentStopped?: boolean;
  preview?: ProfilePreview;
  previewName: string | null;
  previewFailure?: ResourceFailure;
  writing: WriteTarget | null;
  /** Counts accepted writes (profile, tools, restore) so editors can drop drafts made before them. */
  acceptedWrites: number;
  /** Writes only run while the conversation is idle and attached, and not while it is re-read. */
  writeBlocked: 'busy' | 'not-idle' | 'checking' | null;
  notice?: ControlsNotice;
  conflict?: ResourceFailure;
  recovery?: RecoveryState;
  panel: ControlsPanel | null;
  openPanel: (panel: ControlsPanel | null) => void;
  refresh: () => Promise<void>;
  inspect: (name: string) => Promise<void>;
  /**
   * `inheritTools` marks a profile write made to return this conversation's tools to inherited.
   * Resolves true only when the runtime accepted the profile.
   */
  applyProfile: (ref: ProfileRef | null, bindingId: string, options?: { inheritTools?: boolean }) => Promise<boolean>;
  /** Resolves true only when the runtime accepted the selection. */
  saveTools: (names: readonly string[], snapshot: SessionSelections) => Promise<boolean>;
  /**
   * Set one extension for this conversation. `name` is how the row shows it. The agent restarts after the
   * user approves, so every list is read again.
   */
  changeExtension: (bindingId: string, id: string, value: ExtensionOverride, name: string) => Promise<void>;
  reselect: (bindingId: string) => Promise<void>;
  keepCurrent: (bindingId: string) => void;
  restore: (choice: RestoreChoice, bindingId: string) => Promise<void>;
  dismissNotice: () => void;
  dismissRecovery: () => void;
};

type State = Omit<
  AelixSessionControls,
  | 'conversationId'
  | 'enabled'
  | 'writeBlocked'
  | 'panel'
  | 'openPanel'
  | 'refresh'
  | 'inspect'
  | 'applyProfile'
  | 'saveTools'
  | 'changeExtension'
  | 'reselect'
  | 'keepCurrent'
  | 'restore'
  | 'dismissNotice'
  | 'dismissRecovery'
> & { conflictBaseline?: Baseline; rereading?: boolean };

const INITIAL: State = {
  availability: { kind: 'checking' },
  previewName: null,
  writing: null,
  acceptedWrites: 0,
};

const clearBindingView: Partial<State> = {
  profiles: undefined,
  tools: undefined,
  skills: undefined,
  extensions: undefined,
  extensionsFailure: undefined,
  changing: undefined,
  agentStopped: undefined,
  preview: undefined,
  previewName: null,
  previewFailure: undefined,
  profilesFailure: undefined,
  toolsFailure: undefined,
  conflict: undefined,
  conflictBaseline: undefined,
  recovery: undefined,
  notice: undefined,
};

type Session = { conversationId: string; resources: NativeSessionResources };
/** The lists of one read that a write outcome is explained with. A list that could not be read is missing. */
type Lists = { tools?: SessionSelections; extensions?: SessionExtensions };
type ApplyOptions = {
  /** This write is the single decision-2 reselection. */
  reselected?: boolean;
  done?: ControlsNotice;
  /** Show the ref first and write only if the runtime still resolves exactly this ref. */
  verify?: { onMismatch: (shown: ProfileRef) => void; stillWanted?: () => boolean };
};
type VerifiedRef =
  | { status: 'match' }
  | { status: 'mismatch'; current: ProfileRef }
  | { status: 'failure'; failure: ResourceFailure };

function availabilityFor(failure: ResourceFailure): Availability | undefined {
  switch (failure.status) {
    case 'detached':
      return { kind: 'detached' };
    case 'unsupported':
      return { kind: 'update-required' };
    case 'unauthenticated':
      return { kind: 'sign-in' };
    case 'stale':
      // A newer discovery superseded this one, or the client was disposed.
      return undefined;
    default:
      return { kind: 'error' };
  }
}

async function completeProfiles(
  resources: NativeSessionResources,
  first: ResourceResult<SessionProfiles>
): Promise<ResourceResult<SessionProfiles>> {
  let page = first;
  for (let read = 0; page.status === 'success' && !page.data.complete && read < PAGE_LIMIT; read++) {
    // oxlint-disable-next-line no-await-in-loop -- each continuation needs the previous page's cursor
    page = await resources.nextProfiles(page.data);
  }
  return page;
}

async function completeSelections(
  resources: NativeSessionResources,
  first: ResourceResult<SessionSelections> | undefined
): Promise<ResourceResult<SessionSelections> | undefined> {
  let page = first;
  for (let read = 0; page?.status === 'success' && !page.data.complete && read < PAGE_LIMIT; read++) {
    // oxlint-disable-next-line no-await-in-loop -- each continuation needs the previous page's cursor
    page = await resources.nextSelections(page.data);
  }
  return page;
}

function refusalNotice(failure: ResourceFailure, target: WriteTarget, tools?: SessionSelections): ControlsNotice {
  if (failure.status === 'unknown') return { tone: 'warning', key: 'outcomeUnknown' };
  if (failure.status === 'detached') return { tone: 'info', key: 'openFirst' };
  if (failure.status === 'stale') return { tone: 'warning', key: 'stale' };
  if (failure.status === 'unauthenticated') return { tone: 'warning', key: 'signIn' };
  if (failure.status === 'unsupported') return { tone: 'warning', key: 'updateRequired' };
  switch (failure.reason) {
    case 'busy':
      return { tone: 'warning', key: 'busy' };
    case 'tool-locked':
    case 'tool-unavailable': {
      const label = tools?.items.find((row) => row.key === failure.key)?.label;
      return label
        ? {
            tone: 'error',
            key: failure.reason === 'tool-locked' ? 'toolLocked' : 'toolUnavailable',
            values: { name: label },
          }
        : { tone: 'error', key: 'toolsFailed' };
    }
    case 'profile-unavailable':
      return { tone: 'error', key: 'profileUnavailable', values: { name: failure.name ?? '' } };
    case 'profile-refused':
      return { tone: 'error', key: failure.detail ? 'profileUndisplayable' : 'profileRefused' };
    case 'EXT_UNAVAILABLE':
    case 'EXT_RATE_LIMITED':
      return { tone: 'warning', key: 'notSent' };
    case 'write-failed':
      return { tone: 'error', key: 'writeFailed' };
    default:
      return { tone: 'error', key: target === 'tools' ? 'toolsFailed' : 'profileFailed' };
  }
}

/**
 * Conversation-side state for the builtin Aelix profile and per-conversation tool controls.
 * It discovers the host relay without creating a turn, re-reads after attach, writes only on
 * an explicit choice while idle, and never re-sends a write or a prompt by itself.
 */
export function useAelixSessionControls({
  conversationId,
  enabled,
  hostState,
  onProfileApplied,
}: AelixSessionControlsOptions): AelixSessionControls {
  const { t } = useTranslation();
  const [session, setSession] = useState<Session | null>(null);
  const [state, setState] = useState<State>(INITIAL);
  const [panel, setPanel] = useState<ControlsPanel | null>(null);
  const sessionRef = useLatestRef(session);
  const stateRef = useLatestRef(state);
  const panelRef = useLatestRef(panel);
  const hostRef = useLatestRef(hostState);
  const appliedRef = useLatestRef(onProfileApplied);
  const readRun = useRef(0);
  /** The binding whose lists were all read, until discovery finds another one or none. */
  const readBinding = useRef<string | undefined>(undefined);
  const writingRef = useRef(false);
  const discovering = useRef<number | undefined>(undefined);

  useEffect(() => {
    setState(INITIAL);
    setPanel(null);
    readBinding.current = undefined;
    if (!enabled) return;
    const client = createNativeResources();
    let next: Session;
    try {
      next = { conversationId, resources: client.session(conversationId) };
    } catch {
      client.dispose();
      setState({ ...INITIAL, availability: { kind: 'error' } });
      return;
    }
    setSession(next);
    return () => {
      readRun.current++;
      client.dispose();
      // Nothing renders again once the conversation is closed, so the ref is cleared here. A change that still
      // runs must not report over the next screen: only its request ends now, the host finishes the change.
      if (sessionRef.current === next) sessionRef.current = null;
      setSession((current) => (current === next ? null : current));
    };
  }, [conversationId, enabled, sessionRef]);

  const current = useCallback((target: Session) => sessionRef.current === target, [sessionRef]);

  const isBindingCurrent = useCallback(
    (target: Session, bindingId: string) => current(target) && target.resources.currentBindingId() === bindingId,
    [current]
  );

  const patch = useCallback(
    (target: Session, update: Partial<State> | ((previous: State) => Partial<State>)) => {
      if (!current(target)) return;
      setState((previous) => ({ ...previous, ...(typeof update === 'function' ? update(previous) : update) }));
    },
    [current]
  );

  /** Read profiles, tools, skills, and extensions to completion. Lists the runtime does not offer stay empty. */
  const readLists = useCallback(
    async (target: Session, capabilities: SessionCapabilities, run: number): Promise<Lists | undefined> => {
      const { resources } = target;
      const profiles = capabilities.profilesList
        ? resources.listProfiles().then((first) => completeProfiles(resources, first))
        : undefined;
      const tools = capabilities.selectionsList
        ? resources.listSelections('tool').then((first) => completeSelections(resources, first))
        : undefined;
      const skills = capabilities.selectionsList
        ? resources.listSelections('skill').then((first) => completeSelections(resources, first))
        : undefined;
      const extensions = capabilities.extensionsList ? resources.listExtensions() : undefined;
      const [profileList, toolList, skillList, extensionList] = await Promise.all([
        profiles,
        tools,
        skills,
        extensions,
      ]);
      if (readRun.current !== run) return undefined;
      const complete = [profileList, toolList, skillList, extensionList].every(
        (list) => list === undefined || list.status === 'success'
      );
      readBinding.current = complete ? capabilities.bindingId : undefined;
      const lists: Lists = {
        tools: toolList?.status === 'success' ? toolList.data : undefined,
        extensions: extensionList?.status === 'success' ? extensionList.data : undefined,
      };
      patch(target, (previous) => ({
        ...lists,
        profiles: profileList?.status === 'success' ? resources.profileView() : undefined,
        profilesFailure: profileList && profileList.status !== 'success' ? profileList : undefined,
        toolsFailure: toolList && toolList.status !== 'success' ? toolList : undefined,
        skills: skillList?.status === 'success' ? skillList.data : previous.skills,
        extensionsFailure: extensionList && extensionList.status !== 'success' ? extensionList : undefined,
      }));
      const name = stateRef.current.previewName;
      if (name && capabilities.profilesShow && profileList?.status === 'success') {
        const shown = await resources.showProfile(name);
        // The user may have picked another profile while this re-read was in flight.
        if (readRun.current !== run || stateRef.current.previewName !== name) return lists;
        patch(target, {
          preview: shown.status === 'success' ? shown.data : undefined,
          previewFailure: shown.status === 'success' ? undefined : shown,
        });
      }
      return lists;
    },
    [patch, stateRef]
  );

  /**
   * Discover the binding again and read its lists, or only those of a new binding.
   * Undefined when nothing was read: discovery failed, or a newer read took over.
   */
  const reread = useCallback(
    async (newBindingOnly = false): Promise<Lists | undefined> => {
      const target = sessionRef.current;
      if (!target || writingRef.current) return undefined;
      const run = ++readRun.current;
      discovering.current = run;
      patch(target, (previous) =>
        previous.availability.kind === 'ready'
          ? { rereading: true }
          : { availability: { kind: 'checking' } as const, rereading: true }
      );
      try {
        const found = await target.resources.discover();
        if (readRun.current !== run || !current(target)) return undefined;
        if (found.status !== 'success') {
          readBinding.current = undefined;
          const availability = availabilityFor(found);
          if (availability) patch(target, { ...clearBindingView, availability });
          return undefined;
        }
        if (newBindingOnly && readBinding.current === found.data.bindingId) return undefined;
        patch(target, (previous) => ({
          ...(previous.availability.kind === 'ready' &&
          previous.availability.capabilities.bindingId === found.data.bindingId
            ? {}
            : clearBindingView),
          availability: { kind: 'ready', capabilities: found.data },
        }));
        return await readLists(target, found.data, run);
      } finally {
        if (discovering.current === run) {
          discovering.current = undefined;
          patch(target, { rereading: false });
        }
      }
    },
    [current, patch, readLists, sessionRef]
  );

  const refresh = useCallback(async () => {
    await reread();
  }, [reread]);

  // Discover on mount and again whenever the host turn state moves, which covers the first
  // attach after `EXT_NO_LIVE_TASK`. Discovery is a GET and never starts a turn.
  const lastHost = useRef<{ session: Session; host: HostTurnState } | null>(null);
  useEffect(() => {
    if (!session) return;
    const previous = lastHost.current?.session === session ? lastHost.current.host : null;
    lastHost.current = { session, host: hostState };
    if (previous !== null) {
      if (previous === hostState) return;
      const { agentStopped, availability } = stateRef.current;
      // A refused restart moves the host state too. If the host has let the agent go, the next message starts it.
      if (availability.kind === 'ready' && hostState !== 'unknown' && !agentStopped) return;
      if (hostState === 'unknown' && !writingRef.current) session.resources.invalidate();
    }
    void refresh();
  }, [session, hostState, refresh, stateRef]);

  // The host reports idle before and after it starts a session, so its turn state never moves for a conversation
  // that was opened without a running agent. A restarted agent has a new binding, without a turn as well.
  useEffect(() => {
    if (!session) return;
    return onConversationRuntimeReady(session.conversationId, () => void reread(true));
  }, [session, reread]);

  useEffect(() => {
    if (!session) return;
    return wsEmitter('realtime.reconnected').on(() => {
      if (writingRef.current) return;
      session.resources.invalidate();
      void refresh();
    });
  }, [session, refresh]);

  const openPanel = useCallback(
    (next: ControlsPanel | null) => {
      setPanel(next);
      // Re-list on screen return so changes made by the CLI or another tab show up.
      if (next) void refresh();
    },
    [refresh]
  );

  const inspect = useCallback(
    async (name: string) => {
      const target = sessionRef.current;
      const bindingId = target?.resources.currentBindingId();
      const { availability } = stateRef.current;
      if (!target || !bindingId || availability.kind !== 'ready' || availability.capabilities.bindingId !== bindingId)
        return;
      patch(target, { previewName: name, preview: undefined, previewFailure: undefined });
      const shown = await target.resources.showProfile(name);
      if (!isBindingCurrent(target, bindingId) || stateRef.current.previewName !== name) return;
      patch(target, {
        preview: shown.status === 'success' ? shown.data : undefined,
        previewFailure: shown.status === 'success' ? undefined : shown,
      });
    },
    [isBindingCurrent, patch, sessionRef, stateRef]
  );

  const baseline = useCallback((): Baseline => {
    const { profiles, tools } = stateRef.current;
    return {
      profile: profiles?.activeRef ?? null,
      activeAgent: profiles?.activeAgent ?? null,
      toolOverride: tools ? tools.toolOverride : undefined,
    };
  }, [stateRef]);

  const writable = useCallback(
    (target: Session, bindingId: string) => {
      const { availability } = stateRef.current;
      return (
        availability.kind === 'ready' &&
        availability.capabilities.bindingId === bindingId &&
        discovering.current === undefined &&
        !writingRef.current &&
        hostRef.current === 'idle' &&
        isBindingCurrent(target, bindingId)
      );
    },
    [hostRef, isBindingCurrent, stateRef]
  );

  /** Show the lists the write reported, finishing pagination from the exact DTO it returned. */
  const settleLists = useCallback(
    async (
      target: Session,
      profileRefresh?: ResourceResult<SessionProfiles>,
      toolRefresh?: ResourceResult<SessionSelections>
    ) => {
      const { resources } = target;
      const run = ++readRun.current;
      const [profileList, toolList, skillList] = await Promise.all([
        profileRefresh ? completeProfiles(resources, profileRefresh) : undefined,
        completeSelections(resources, toolRefresh ?? peek(resources, 'tool')),
        completeSelections(resources, peek(resources, 'skill')),
      ]);
      if (readRun.current !== run) return;
      patch(target, (previous) => ({
        profiles: profileList?.status === 'success' ? resources.profileView() : previous.profiles,
        tools: toolList?.status === 'success' ? toolList.data : toolRefresh ? undefined : previous.tools,
        toolsFailure: toolList && toolList.status !== 'success' ? toolList : undefined,
        skills: skillList?.status === 'success' ? skillList.data : previous.skills,
      }));
    },
    [patch]
  );

  const runWrite = useCallback(
    async <T, S>(
      target: Session,
      kind: WriteTarget,
      write: () => Promise<WriteReport<T, S>>
    ): Promise<WriteReport<T, S> | undefined> => {
      writingRef.current = true;
      patch(target, { writing: kind, notice: undefined });
      try {
        return await write();
      } finally {
        writingRef.current = false;
        patch(target, { writing: null });
      }
    },
    [patch]
  );

  /** Turn a write outcome into what the user sees. Never retries the write. */
  const settle = useCallback(
    async (
      target: Session,
      kind: WriteTarget,
      outcome: ResourceFailure | { status: 'success' },
      before: Baseline,
      done: ControlsNotice,
      reselected = false,
      toolSnapshot?: SessionSelections
    ) => {
      if (outcome.status === 'success') {
        patch(target, (previous) => ({
          notice: done,
          conflict: undefined,
          conflictBaseline: undefined,
          acceptedWrites: previous.acceptedWrites + 1,
        }));
        return;
      }
      if (outcome.status === 'conflict' && outcome.reason === 'profile-changed') {
        if (reselected) {
          // Decision 2 allows one reselection. A second change ends in recovery, not another offer.
          const failure: ResourceFailure = {
            ...outcome,
            status: 'recovery-required',
            reason: 'changed-again',
            action: 'restore-original-and-reopen',
            // An explicit `original: null` from the runtime means no profile; keep it.
            original: outcome.recovery ? outcome.recovery.original : before.profile,
          };
          patch(target, {
            conflict: undefined,
            conflictBaseline: undefined,
            recovery: { failure, baseline: before },
          });
          return;
        }
        patch(target, { conflict: outcome, conflictBaseline: before, recovery: undefined });
        return;
      }
      if (outcome.status === 'recovery-required' || outcome.status === 'unknown') {
        patch(target, {
          recovery: { failure: outcome, baseline: before },
          conflict: undefined,
          notice: outcome.status === 'unknown' ? refusalNotice(outcome, kind) : undefined,
        });
        return;
      }
      // A one-off `unsupported` refusal is reported, but only a missing capability disables the control.
      patch(target, { notice: refusalNotice(outcome, kind, toolSnapshot) });
      const availability = availabilityFor(outcome);
      if (outcome.status === 'detached' || outcome.status === 'unauthenticated') {
        if (availability) patch(target, { availability });
      }
      if (outcome.status === 'stale') await refresh();
    },
    [patch, refresh]
  );

  /**
   * Inspect a ref right before writing it. Until the native guard ships, ACP applies only a ref it
   * has just previewed, so reselect and restore must show it first. A different ref means the
   * profile changed again; a failed show is reported without writing.
   */
  const verifyRef = useCallback(async (target: Session, ref: ProfileRef): Promise<VerifiedRef> => {
    const shown = await target.resources.showProfile(ref.name);
    if (shown.status !== 'success') return { status: 'failure', failure: shown };
    return sameRef(shown.data.ref, ref) ? { status: 'match' } : { status: 'mismatch', current: shown.data.ref };
  }, []);

  /** Decision 2 allows one reselection; a profile that changed again ends in recovery without a write. */
  const changedAgain = useCallback(
    (target: Session, failure: ResourceFailure, before: Baseline, original: ProfileRef | null) => {
      patch(target, {
        conflict: undefined,
        conflictBaseline: undefined,
        recovery: {
          failure: {
            ...failure,
            status: 'recovery-required',
            reason: 'changed-again',
            action: 'restore-original-and-reopen',
            original,
          },
          baseline: before,
        },
      });
    },
    [patch]
  );

  const applyProfileWith = useCallback(
    async (
      ref: ProfileRef | null,
      bindingId: string,
      before: Baseline,
      options: ApplyOptions = {}
    ): Promise<boolean> => {
      const target = sessionRef.current;
      if (!target || !writable(target, bindingId)) return false;
      // Hold the write lock across the preview too, so a second click or a change of mind
      // while the show is in flight cannot start another write.
      writingRef.current = true;
      patch(target, { writing: 'profile', notice: undefined });
      let report: Awaited<ReturnType<NativeSessionResources['useProfile']>>;
      try {
        if (options.verify && ref) {
          const checked = await verifyRef(target, ref);
          if (!isBindingCurrent(target, bindingId) || (options.verify.stillWanted && !options.verify.stillWanted()))
            return false;
          if (checked.status === 'failure') {
            patch(target, { notice: refusalNotice(checked.failure, 'profile') });
            return false;
          }
          if (checked.status === 'mismatch') {
            options.verify.onMismatch(checked.current);
            return false;
          }
        }
        report = await target.resources.useProfile(bindingId, ref);
      } finally {
        writingRef.current = false;
        patch(target, { writing: null });
      }
      if (!current(target)) return false;
      if (!isBindingCurrent(target, bindingId)) {
        await refresh();
        if (isUnsaved(report.outcome)) patch(target, { notice: refusalNotice(report.outcome, 'profile') });
        return false;
      }
      await settleLists(target, report.refresh);
      if (!isBindingCurrent(target, bindingId)) return false;
      if (report.outcome.status === 'success' || report.outcome.status === 'unknown') appliedRef.current?.();
      await settle(
        target,
        'profile',
        report.outcome,
        before,
        options.done ??
          (ref
            ? { tone: 'success', key: 'profileApplied', values: { name: ref.name } }
            : { tone: 'success', key: 'profileCleared' }),
        options.reselected
      );
      if (report.outcome.status !== 'success') return false;
      patch(target, { preview: undefined, previewName: null });
      return true;
    },
    [appliedRef, current, isBindingCurrent, patch, refresh, sessionRef, settle, settleLists, verifyRef, writable]
  );

  const applyProfile = useCallback(
    (ref: ProfileRef | null, bindingId: string, options?: { inheritTools?: boolean }) => {
      const { profiles, preview } = stateRef.current;
      if (profiles?.bindingId !== bindingId) return Promise.resolve(false);
      if (!options?.inheritTools && ref && !sameRef(preview?.ref ?? null, ref)) return Promise.resolve(false);
      if (options?.inheritTools && !sameRef(profiles.activeRef, ref)) return Promise.resolve(false);
      const before = baseline();
      if (!options?.inheritTools) return applyProfileWith(ref, bindingId, before);
      // "Use inherited tools" reapplies the active profile, which the user has not just previewed.
      // The interim runtime applies only a freshly shown ref, so inspect it first.
      const target = sessionRef.current;
      return applyProfileWith(ref, bindingId, before, {
        done: { tone: 'success', key: 'toolsInherited' },
        verify: {
          onMismatch: (shown) => {
            if (!target || !ref) return;
            const conflict: ResourceFailure = {
              status: 'conflict',
              reason: 'profile-changed',
              action: 'refresh-and-choose',
              retryWrite: false,
              recorded: ref,
              candidate: shown,
              differences: [{ field: 'revision', before: ref.revision, after: shown.revision }],
              recovery: { action: 'restore-original-and-reopen', original: ref },
            };
            patch(target, { conflict, conflictBaseline: before, recovery: undefined });
          },
        },
      });
    },
    [applyProfileWith, baseline, patch, sessionRef, stateRef]
  );

  const saveTools = useCallback(
    async (names: readonly string[], snapshot: SessionSelections) => {
      const target = sessionRef.current;
      const { bindingId } = snapshot;
      if (
        !target ||
        !writable(target, bindingId) ||
        stateRef.current.tools !== snapshot ||
        target.resources.peekSelections('tool') !== snapshot
      )
        return false;
      const before = baseline();
      const report = await runWrite(target, 'tools', () => target.resources.setActiveTools(bindingId, names));
      if (!report || !current(target)) return false;
      if (!isBindingCurrent(target, bindingId)) {
        await refresh();
        if (isUnsaved(report.outcome)) patch(target, { notice: refusalNotice(report.outcome, 'tools') });
        return false;
      }
      await settleLists(target, undefined, report.refresh);
      if (!isBindingCurrent(target, bindingId)) return false;
      await settle(
        target,
        'tools',
        report.outcome,
        before,
        names.length === 0
          ? { tone: 'success', key: 'toolsSavedEmpty' }
          : { tone: 'success', key: 'toolsSaved', values: { count: names.length } },
        false,
        snapshot
      );
      return report.outcome.status === 'success';
    },
    [baseline, current, isBindingCurrent, patch, refresh, runWrite, sessionRef, settle, settleLists, stateRef, writable]
  );

  const changeExtension = useCallback(
    async (bindingId: string, id: string, value: ExtensionOverride, name: string) => {
      const target = sessionRef.current;
      if (!target || !writable(target, bindingId)) return;
      const { tools } = stateRef.current;
      patch(target, { changing: { id, value } });
      const report = await runWrite(target, 'extension', async () => {
        const written = await target.resources.setExtension(bindingId, id, value);
        // Set before the write ends, or the composer would send a waiting message while the lists are read again.
        patch(target, { agentStopped: leavesAgentStopped(written) });
        return written;
      });
      if (!report || !current(target)) return;
      const lists = await reread();
      if (!current(target)) return;
      const notice = extensionNotice(report, value, name, {
        reread: lists?.extensions !== undefined,
        toolsLocked: bringsLockedTools(tools, lists?.tools),
      });
      const stopped = leavesAgentStopped(report);
      // Answering the card in the conversation closes the panel, so the result has to come to the user. That
      // the agent stopped stays above the composer instead, unless discovery found that the host let it go.
      const shown = stopped ? lists !== undefined : panelRef.current === 'extensions';
      patch(target, { changing: undefined, ...(shown && !stopped ? { notice } : {}) });
      if (!shown) Message[notice.tone](t(`${KEY}.notice.${notice.key}`, notice.values));
    },
    [current, panelRef, patch, reread, runWrite, sessionRef, stateRef, t, writable]
  );

  const reselect = useCallback(
    async (bindingId: string) => {
      const { conflict, conflictBaseline } = stateRef.current;
      const candidate = conflict?.candidate;
      const target = sessionRef.current;
      if (!conflict || !candidate || !target) return;
      const before = conflictBaseline ?? baseline();
      // One explicit choice; the runtime asks for the single standard approval in the conversation.
      await applyProfileWith(candidate, bindingId, before, {
        reselected: true,
        verify: {
          // "Keep current environment" during the preview withdraws the choice.
          stillWanted: () => stateRef.current.conflict === conflict,
          onMismatch: (shown) => {
            const original = conflict.recovery ? conflict.recovery.original : before.profile;
            changedAgain(target, { ...conflict, recorded: candidate, candidate: shown }, before, original);
          },
        },
      });
    },
    [applyProfileWith, baseline, changedAgain, sessionRef, stateRef]
  );

  const keepCurrent = useCallback(
    (bindingId: string) => {
      const target = sessionRef.current;
      const { conflict, conflictBaseline } = stateRef.current;
      if (!target || !conflict || !isBindingCurrent(target, bindingId)) return;
      patch(target, {
        conflict: undefined,
        conflictBaseline: undefined,
        recovery: { failure: conflict, baseline: conflictBaseline ?? baseline() },
      });
    },
    [baseline, isBindingCurrent, patch, sessionRef, stateRef]
  );

  const restore = useCallback(
    async (choice: RestoreChoice, bindingId: string) => {
      const target = sessionRef.current;
      const { recovery, profiles, tools } = stateRef.current;
      if (!target || !writable(target, bindingId) || !recovery) return;
      const plan = withToolState(restorePlan(recovery, profiles), tools);
      const profileStep = choice.profile && plan.profile.restorable ? plan.profile : undefined;
      const toolStep = choice.tools && plan.tools.restorable ? plan.tools : undefined;
      if (!profileStep && !toolStep) return;
      writingRef.current = true;
      patch(target, { writing: 'restore', notice: undefined });
      let failure: ResourceFailure | undefined;
      let mismatch: ProfileRef | undefined;
      let profileRestored = false;
      try {
        if (profileStep) {
          const checked = profileStep.ref ? await verifyRef(target, profileStep.ref) : { status: 'match' as const };
          if (checked.status === 'failure') failure = checked.failure;
          else if (checked.status === 'mismatch') mismatch = checked.current;
          else {
            const report = await target.resources.useProfile(bindingId, profileStep.ref);
            if (report.outcome.status !== 'success') failure = report.outcome;
            else {
              profileRestored = true;
              appliedRef.current?.();
            }
          }
        }
        if (!failure && !mismatch && toolStep?.names) {
          const report = await target.resources.setActiveTools(bindingId, toolStep.names);
          if (report.outcome.status !== 'success') failure = report.outcome;
        }
      } finally {
        writingRef.current = false;
        patch(target, { writing: null });
      }
      if (!current(target)) return;
      await refresh();
      if (!isBindingCurrent(target, bindingId)) return;
      if (mismatch) {
        // The saved profile no longer resolves to the same source and revision: nothing was written.
        changedAgain(target, { ...recovery.failure, candidate: mismatch }, recovery.baseline, plan.profile.ref);
        return;
      }
      // "Nothing changed" would be wrong once the profile is restored and only its tools were not sent.
      const toolsNotSent = profileRestored && NOT_SENT.includes(failure?.reason ?? '');
      patch(target, (previous) =>
        failure
          ? { notice: toolsNotSent ? { tone: 'error', key: 'toolsFailed' } : refusalNotice(failure, 'restore', tools) }
          : {
              notice: { tone: 'success', key: 'restored' },
              recovery: undefined,
              conflict: previous.conflict,
              acceptedWrites: previous.acceptedWrites + 1,
            }
      );
    },
    [appliedRef, changedAgain, current, isBindingCurrent, patch, refresh, sessionRef, stateRef, verifyRef, writable]
  );

  const dismissNotice = useCallback(() => {
    const target = sessionRef.current;
    if (target) patch(target, { notice: undefined });
  }, [patch, sessionRef]);

  const dismissRecovery = useCallback(() => {
    const target = sessionRef.current;
    if (target) patch(target, { recovery: undefined });
  }, [patch, sessionRef]);

  const writeBlocked =
    hostState === 'busy' ? 'busy' : hostState !== 'idle' ? 'not-idle' : state.rereading ? 'checking' : null;

  return useMemo(
    () => ({
      conversationId,
      enabled,
      ...state,
      writeBlocked,
      panel,
      openPanel,
      refresh,
      inspect,
      applyProfile,
      saveTools,
      changeExtension,
      reselect,
      keepCurrent,
      restore,
      dismissNotice,
      dismissRecovery,
    }),
    [
      conversationId,
      enabled,
      state,
      writeBlocked,
      panel,
      openPanel,
      refresh,
      inspect,
      applyProfile,
      saveTools,
      changeExtension,
      reselect,
      keepCurrent,
      restore,
      dismissNotice,
      dismissRecovery,
    ]
  );
}

/** The latest snapshot as a list result, so pagination continues from the exact DTO. */
function peek(
  resources: NativeSessionResources,
  kind: 'tool' | 'skill'
): ResourceResult<SessionSelections> | undefined {
  const snapshot = resources.peekSelections(kind);
  return snapshot && { status: 'success', data: snapshot };
}

export type RestorePlan = {
  /** The profile the conversation used before; `null` means no profile. */
  profile: {
    differs: boolean;
    restorable: boolean;
    /** The catalog still offers this exact source and revision (always true for "no profile"). */
    offered: boolean;
    ref: ProfileRef | null;
    /** Set when the original was recorded by name only. */
    legacyName?: string;
    reason?: 'changed' | 'unknown';
  };
  tools: {
    differs: boolean;
    restorable: boolean;
    names?: readonly string[];
    before: readonly string[] | null | undefined;
    reason?: 'with-profile' | 'unknown';
  };
};

/**
 * Compare what the user had before the failed write with the current effective values.
 * Only items that differ are offered. A profile is restorable only when the catalog still
 * offers that exact source and revision; otherwise the user restores the file and reopens.
 */
export function restorePlan(
  recovery: RecoveryState,
  profiles: ProfileCatalogView<SessionProfiles> | undefined
): RestorePlan {
  const { failure, baseline } = recovery;
  const original =
    failure.original !== undefined ? failure.original : failure.recovery ? failure.recovery.original : baseline.profile;
  const currentRef = profiles?.activeRef ?? null;
  const currentAgent = profiles?.activeAgent ?? null;
  // A session recorded by name only has no ref; compare it by name. When the baseline had a ref,
  // a null original is the runtime saying "no profile", not a name-only record.
  const legacyName = original === null && baseline.profile === null ? baseline.activeAgent : null;
  const profileDiffers =
    legacyName !== null
      ? currentRef !== null || currentAgent !== legacyName
      : !sameRef(original, currentRef) || (original === null && currentAgent !== null);
  const offered =
    original === null ? legacyName === null : (profiles?.profiles.some(({ ref }) => sameRef(ref, original)) ?? false);
  const profile: RestorePlan['profile'] = {
    differs: profileDiffers,
    restorable: profileDiffers && offered,
    offered,
    ref: original,
    ...(legacyName !== null ? { legacyName } : {}),
    ...(profileDiffers && !offered
      ? { reason: legacyName !== null ? ('unknown' as const) : ('changed' as const) }
      : {}),
  };
  return { profile, tools: toolPlan(baseline.toolOverride) };
}

function toolPlan(before: readonly string[] | null | undefined): RestorePlan['tools'] {
  return { differs: false, restorable: false, before, ...(before === undefined ? { reason: 'unknown' as const } : {}) };
}

/** Attach the current tool state to a plan. Kept separate so the component can pass fresh rows. */
export function withToolState(plan: RestorePlan, tools: SessionSelections | undefined): RestorePlan {
  const { before } = plan.tools;
  if (before === undefined || !tools) return plan;
  const now = tools.toolOverride;
  const same =
    before === null || now === null
      ? before === now
      : before.length === now.length && before.every((name, index) => name === now[index]);
  if (same) return { ...plan, tools: { ...plan.tools, differs: false, restorable: false } };
  if (before === null) {
    // Inherit comes back only through a profile write, which resets the override.
    return { ...plan, tools: { ...plan.tools, differs: true, restorable: false, reason: 'with-profile' } };
  }
  const loaded = new Set(tools.items.filter((row) => row.loaded === true).map((row) => row.key));
  const restorable = before.every((name) => loaded.has(name));
  return { ...plan, tools: { ...plan.tools, differs: true, restorable, names: before } };
}
