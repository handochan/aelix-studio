/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ExtensionEntry,
  ExtensionListing,
  ExtensionSettings,
  ExtensionSettingsState,
  ExtensionSource,
  ProxyCredentials,
  StudioExtensionsReply,
  StudioExtensionsRequest,
  TerminalCliEnvironment,
  TerminalCliExtension,
  TerminalCliListing,
  TerminalSelection,
} from '@aionui/web-host';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CredentialsReason } from '../dialogs/CredentialsPrompt';
import type { TerminalAsk } from '../dialogs/questions';
import { failureCode, useExtensionsChannel, type SendResult } from './channel';
import { createFlow, runFlow, type Flow, type Sender } from './flow';
import { shownAddress } from './secrets';
import {
  isCurrent,
  isLatestChange,
  isOperation,
  nextChangeRequest,
  sessionEpoch,
  useOperation,
  type Change,
} from './operation';

/** What the page asks the user through its dialogs; each resolves when the user answers. */
export type Asks = {
  /** A secret would cross the network unencrypted: go on? */
  confirmInsecure: () => Promise<boolean>;
  credentials: (
    reason: CredentialsReason,
    proxy: string
  ) => Promise<{ credentials: ProxyCredentials; save: boolean } | undefined>;
  /** A legacy package source lost its version constraint: upgrade without one? */
  confirmUnpin: (entry: ExtensionEntry) => Promise<boolean>;
  /** The version is pinned; resolves true to install another version by name. */
  pinned: (entry: ExtensionEntry) => Promise<boolean>;
  /** Show the text for the failure code of a request that ended at once. */
  failure: (code: string) => void;
  /** Open the install dialog on the name tab, prefilled (after a pinned upgrade). */
  installByName: (name: string) => void;
  /**
   * A change to the user's terminal CLI, or reading its state (Studio #165), asked before each
   * one: it runs that CLI, and Studio cannot check or undo what it does there.
   */
  confirmTerminal: (change: TerminalAsk) => Promise<boolean>;
};

/** What a terminal source is called in its confirmation. */
const subjectOf = (source: ExtensionSource): string =>
  source.kind === 'file'
    ? (source.path.split(/[\\/]/).pop() ?? source.path)
    : source.kind === 'git'
      ? shownAddress(source.url) + (source.subdirectory ? ` (${source.subdirectory})` : '')
      : 'requirement' in source
        ? source.requirement
        : source.version
          ? `${source.name}==${source.version}`
          : source.name;

export type Load<T> = { data?: T; failure?: { code: string; detail?: string[] }; loading: boolean };

const failureOf = (reply: StudioExtensionsReply): { code: string; detail?: string[] } | undefined => {
  const code = failureCode(reply);
  if (code === undefined) return undefined;
  const detail = (reply as { detail?: string[] }).detail;
  return { code, ...(detail ? { detail } : {}) };
};

export type { Change } from './operation';

/** Refusals about the proxy's credentials, and what the user is asked after each. */
const PROXY_REASONS: Record<string, CredentialsReason> = {
  PROXY_CREDENTIALS_REQUIRED: 'required',
  PROXY_CREDENTIALS_REJECTED: 'rejected',
  PROXY_CHANGED: 'changed',
};

/** The answer to a change was lost: it may have been made all the same. */
const LOST_ANSWERS = new Set(['CONNECTION_LOST', 'UNAVAILABLE']);

/** How often the terminal list is read while something still runs in one of its environments. */
export const HELD_INTERVAL_MS = 5000;

/** The extensions a terminal list shows in the environment `id`, as one text to compare. */
const extensionsIn = (listing: TerminalCliListing | undefined, id: string): string | undefined =>
  JSON.stringify(listing?.environments.find((environment) => environment.id === id)?.extensions);

/** A flow of the screen, and for a change, its request (0 for other flows). */
type ScreenFlow = Flow & { request: number };

/**
 * The state and actions of the agent extensions screen for `owner` (the signed-in user, `local`
 * in the desktop app). Reads the settings first (their reply says the transport before any
 * secret is sent), then the list and the terminal CLI.
 *
 * Every action runs as a flow (`flow.ts`) captured when it starts: the owner, the sign-in
 * (`sessionEpoch`), this screen, and, for changes, its change request (`nextChangeRequest`).
 * Every await goes through the flow's gates: nothing is asked or sent for a screen that was
 * left, a user who signed out, or a change asked for again since; an answer is taken only for
 * the same owner and sign-in, and a start only if no start of a newer request was accepted.
 */
export function useAgentExtensions(asks: Asks, owner: string) {
  const asksRef = useRef(asks);
  asksRef.current = asks;
  const confirmInsecure = useCallback(() => asksRef.current.confirmInsecure(), []);
  const { send, transport } = useExtensionsChannel(confirmInsecure);
  const [list, setList] = useState<Load<ExtensionListing>>({ loading: true });
  const [settings, setSettings] = useState<Load<ExtensionSettingsState>>({ loading: true });
  const [terminal, setTerminal] = useState<Load<TerminalCliListing>>({ loading: true });
  const [savingSettings, setSavingSettings] = useState(false);
  /**
   * Which extensions each terminal environment turns on, as its last completed read or change
   * said. Rows go as soon as something says they may hold no more: a change that ended, an
   * answer that was lost, another list, or the user reading the list again.
   */
  const [selections, setSelections] = useState<Record<string, TerminalSelection[]>>({});
  /** The terminal environment of each change this screen started, by operation. */
  const environmentOf = useRef(new Map<string, string>());
  const settingsRef = useRef<ExtensionSettingsState | undefined>(undefined);
  /** The terminal list as shown now, for what a question says of the user's other environments. */
  const terminalRef = useRef(terminal.data);
  terminalRef.current = terminal.data;
  /** The screen was left: its flows go no further. */
  const left = useRef(false);

  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
    };
  }, []);

  /** Start a flow; `change` for a change request, which takes the place of earlier ones. */
  const startFlow = useCallback(
    (change = false): ScreenFlow => {
      const sender: Sender = { owner, epoch: sessionEpoch() };
      const request = change ? nextChangeRequest() : 0;
      // Answers count while the owner and sign-in hold (which start wins is the store's call:
      // the newest one the host accepted). Asking and sending more stop for a newer change too.
      const current = (): boolean => isCurrent(sender);
      const valid = (): boolean => !left.current && current() && (!change || isLatestChange(request));
      return { ...createFlow(sender, { current, valid }), request };
    },
    [owner]
  );

  const refreshList = useCallback(
    async (flow: Flow): Promise<void> => {
      setList((current) => ({ ...current, loading: true }));
      const reply = await flow.step(send({ action: 'list' }, flow));
      if (reply === 'declined') return;
      setList(
        reply.ok
          ? { data: reply.data as ExtensionListing, loading: false }
          : { failure: failureOf(reply), loading: false }
      );
    },
    [send]
  );

  const showSettings = useCallback((state: ExtensionSettingsState) => {
    settingsRef.current = state;
    setSettings({ data: state, loading: false });
  }, []);

  const refreshSettings = useCallback(
    async (flow: Flow): Promise<void> => {
      const reply = await flow.step(send({ action: 'get_settings' }, flow));
      if (reply === 'declined') return;
      if (reply.ok) showSettings(reply.data as ExtensionSettingsState);
      else setSettings({ failure: failureOf(reply), loading: false });
    },
    [send, showSettings]
  );

  /**
   * Show a terminal list. The on/off rows of an environment go when it has other extensions now
   * than the list before said. Those of `settled` stay: the change that just ended said them.
   */
  const showTerminal = useCallback((listing: TerminalCliListing, settled?: string) => {
    const before = terminalRef.current;
    setTerminal({ data: listing, loading: false });
    setSelections((known) =>
      Object.fromEntries(
        Object.entries(known).filter(([id]) => id === settled || extensionsIn(before, id) === extensionsIn(listing, id))
      )
    );
  }, []);

  /**
   * Read the terminal list and show it (`showTerminal`); `quiet` for a read nobody asked for, which
   * shows no progress. The list, if it came.
   */
  const refreshTerminal = useCallback(
    async (
      flow: Flow,
      { quiet = false, settled }: { quiet?: boolean; settled?: string } = {}
    ): Promise<TerminalCliListing | undefined> => {
      if (!quiet) setTerminal((current) => ({ ...current, loading: true }));
      const reply = await flow.step(send({ action: 'list_terminal' }, flow));
      if (reply === 'declined') return undefined;
      if (!reply.ok) {
        setTerminal((current) => ({ data: current.data, failure: failureOf(reply), loading: false }));
        return undefined;
      }
      const listing = reply.data as TerminalCliListing;
      showTerminal(listing, settled);
      return listing;
    },
    [send, showTerminal]
  );

  useEffect(() => {
    // The settings first: their reply carries the transport the screen warns by. Left before
    // they came, nothing more is asked for.
    const flow = startFlow();
    void runFlow(async () => {
      await refreshSettings(flow);
      await Promise.all([refreshList(flow), refreshTerminal(flow)]);
    });
  }, [startFlow, refreshSettings, refreshList, refreshTerminal]);

  useEffect(() => {
    // A held environment unlocks by itself once nothing runs there: the list is read until it says so.
    if (!terminal.data?.environments.some(({ heldBy }) => heldBy)) return;
    const timer = setTimeout(
      () => void runFlow(async () => void (await refreshTerminal(startFlow(), { quiet: true }))),
      HELD_INTERVAL_MS
    );
    return () => clearTimeout(timer);
  }, [terminal, refreshTerminal, startFlow]);

  // What sends an operation again is kept with that operation (`retryOf`), never shared.
  const { operation, start, cancel, dismiss, retryOf } = useOperation(
    send,
    (finished) => {
      if (finished.action.startsWith('terminal_')) {
        // What was read before a change says nothing about after it: rows come from a change or a
        // read that ended well, and any other end takes those of its environment away. On and off
        // are kept once for every terminal aelix, so a change of them takes the others' away too.
        const environment = finished.terminal?.environmentId ?? environmentOf.current.get(finished.operationId);
        const rows = finished.phase === 'completed' ? finished.terminal?.selections : undefined;
        setSelections((known) => {
          const kept = finished.action === 'terminal_set_enabled' ? {} : { ...known };
          if (environment !== undefined) delete kept[environment];
          return environment !== undefined && rows ? { ...kept, [environment]: rows } : kept;
        });
        void runFlow(async () => void (await refreshTerminal(startFlow(), { settled: environment })));
        return;
      }
      void runFlow(() => refreshList(startFlow()));
    },
    owner
  );

  /** A settings reply: shown, or its code told. Whether it was ok. */
  const applySettings = (reply: SendResult): boolean => {
    if (reply === 'declined') return false;
    if (!reply.ok) {
      asksRef.current.failure(failureCode(reply) ?? 'UNKNOWN');
      return false;
    }
    showSettings(reply.data as ExtensionSettingsState);
    return true;
  };

  /**
   * The credentials an online change brings: null for none (no proxy authentication, or saved
   * ones the helper uses), undefined when the user stopped. Asked before sending when nothing is
   * saved here (memory-only, or no saved credentials), and always for a `reason` (the host asked
   * for them) while there is a proxy.
   */
  const credentialsFor = async (
    flow: Flow,
    reason?: CredentialsReason
  ): Promise<ProxyCredentials | null | undefined> => {
    const state = settingsRef.current;
    const proxy = state?.settings.proxy;
    if (!state || !proxy) return null;
    if (reason === undefined && !state.settings.proxyAuthentication) return null;
    if (reason === undefined && state.credentialMode === 'keychain' && state.hasSavedCredentials) return null;
    const answer = await flow.ask(() => asksRef.current.credentials(reason ?? 'required', proxy));
    if (!answer) return undefined;
    if (!answer.save) return answer.credentials;
    // Kept in the keychain first; the change then uses the saved ones.
    const saved = await flow.step(send({ action: 'set_proxy_credentials', credentials: answer.credentials }, flow));
    return applySettings(saved) ? null : undefined;
  };

  /** Send an online change in `flow`; `retried` once it was sent again after a proxy refusal. */
  const sendOnline = async (
    flow: ScreenFlow,
    change: Change,
    reason?: CredentialsReason,
    retried = false
  ): Promise<void> => {
    if (!flow.valid()) return;
    const online = change.action === 'upgrade' || change.source.kind !== 'file';
    const credentials = online ? await credentialsFor(flow, reason) : null;
    if (credentials === undefined) return;
    const extra = credentials ? { proxyCredentials: credentials } : {};
    const command: StudioExtensionsRequest =
      change.action === 'terminal_install'
        ? {
            action: 'terminal_install',
            environmentId: change.environment.id,
            source: change.source,
            ...(change.privateGit ? { privateGit: true } : {}),
            confirmed: true,
            ...extra,
          }
        : change.action === 'install'
          ? {
              action: 'install',
              source: change.source,
              ...(change.replaceIncompatible ? { replaceIncompatible: true } : {}),
              ...extra,
            }
          : {
              action: 'upgrade',
              name: change.entry.name,
              ...(change.allowUnpin ? { allowUnpin: true } : {}),
              ...extra,
            };
    // The channel decides from the request whether it carries a secret.
    const reply = await flow.answer(send(command, flow));
    if (reply === 'declined') return;
    const code = failureCode(reply);
    if (code !== undefined) await followUp(flow, code, change, retried);
    else if (reply.ok && isOperation(reply.data)) {
      if (change.action === 'terminal_install')
        environmentOf.current.set(reply.data.operationId, change.environment.id);
      start(reply.data, { ...flow.sender, request: flow.request, change, retried });
    }
  };

  /**
   * What a failure code of a change leads to: asking again, confirming, or its text. A proxy
   * refusal reads the settings again (they may be stale), asks once and sends once more; the
   * same kind of refusal after that, at once or from the change it started, is told, not sent
   * again: one retry per change. Questions and sends stay in the change's flow.
   */
  const followUp = async (flow: ScreenFlow, code: string, change: Change, retried = false): Promise<void> => {
    const reason = PROXY_REASONS[code];
    if (reason) {
      if (retried) return asksRef.current.failure(code);
      await refreshSettings(flow);
      return sendOnline(flow, change, reason, true);
    }
    if (change.action === 'upgrade' && code === 'PIN_UNKNOWN') {
      if (await flow.ask(() => asksRef.current.confirmUnpin(change.entry)))
        await sendOnline(flow, { ...change, allowUnpin: true });
      return;
    }
    if (change.action === 'upgrade' && code === 'PINNED') {
      if (await flow.ask(() => asksRef.current.pinned(change.entry)))
        asksRef.current.installByName(change.entry.distribution);
      return;
    }
    asksRef.current.failure(code);
    if (change.action === 'terminal_install') await checkLost(flow, code);
  };

  /** When the answer to a terminal change was lost, the user is told to check the list: it is read again. */
  const checkLost = async (flow: Flow, code: string): Promise<void> => {
    if (!LOST_ANSWERS.has(code)) return;
    setSelections({});
    await refreshTerminal(flow);
  };

  /** An offline change (update from a file, remove) in `flow`: started, or its code told. */
  const sendChange = async (flow: ScreenFlow, command: StudioExtensionsRequest): Promise<void> => {
    const reply = await flow.answer(send(command, flow));
    if (reply === 'declined') return;
    const code = failureCode(reply);
    if (code !== undefined) {
      asksRef.current.failure(code);
      if ('environmentId' in command) await checkLost(flow, code);
    } else if (reply.ok && isOperation(reply.data)) {
      if ('environmentId' in command) environmentOf.current.set(reply.data.operationId, command.environmentId);
      start(reply.data, { ...flow.sender, request: flow.request, retried: false });
    }
  };

  /** A change answered at once (rollback, reconcile): its code told, the list read again. */
  const sendDirect = (command: StudioExtensionsRequest): Promise<void> =>
    runFlow(async () => {
      const flow = startFlow(true);
      const reply = await flow.answer(send(command, flow));
      if (reply === 'declined') return;
      const code = failureCode(reply);
      if (code !== undefined) asksRef.current.failure(code);
      await refreshList(flow);
    });

  /** Ask before a terminal change; whether the user went on. */
  const confirmTerminal = (flow: Flow, change: TerminalAsk): Promise<boolean> =>
    flow.ask(() => asksRef.current.confirmTerminal(change));
  /** Ask before an install into a terminal CLI: the change as the user confirmed it, if they did. */
  const confirmTerminalInstall = async (
    flow: Flow,
    environment: { id: string; location: string },
    source: ExtensionSource
  ): Promise<Change | undefined> => {
    // The helper checks out and builds a subdirectory, and with private Git any repository
    // (`needsCheckout`). Whether it uses the user's Git access is part of what is asked: as the
    // settings say now, read without touching the form on the screen. The change says what was asked.
    const reply = source.kind === 'git' ? await flow.step(send({ action: 'get_settings' }, flow)) : undefined;
    const now = reply && reply !== 'declined' && reply.ok ? (reply.data as ExtensionSettingsState) : undefined;
    const privateGit = source.kind === 'git' && (now ?? settingsRef.current)?.settings.privateGit === true;
    const checkout = privateGit || (source.kind === 'git' && source.subdirectory !== undefined);
    const { location } = environment;
    const confirmed = await confirmTerminal(flow, {
      kind: 'install',
      location,
      subject: subjectOf(source),
      ...(source.kind !== 'file' && source.indexUrl ? { index: shownAddress(source.indexUrl) } : {}),
      others: (terminalRef.current?.environments ?? [])
        .filter((other) => other.id && other.location !== location && other.foundBy.includes('uv_tool'))
        .map((other) => other.location),
      ...(checkout ? { checkout: { privateGit } } : {}),
    });
    return confirmed ? { action: 'terminal_install', environment, source, privateGit } : undefined;
  };

  const actions = {
    install: (source: ExtensionSource) => runFlow(() => sendOnline(startFlow(true), { action: 'install', source })),
    /** Install into a terminal CLI environment, after the user confirmed this one change. */
    terminalInstall: (environment: TerminalCliEnvironment, source: ExtensionSource) =>
      runFlow(async () => {
        const flow = startFlow(true);
        const { id, location } = environment;
        const change = id && (await confirmTerminalInstall(flow, { id, location }, source));
        if (change) await sendOnline(flow, change);
      }),
    /**
     * Remove an extension from a terminal CLI environment, after the user confirmed it: aelix
     * removes its package, with every extension in it. The list is read again first, so that the
     * question names what is there now, and the request names what the question did: the helper
     * removes nothing else.
     */
    terminalRemove: ({ location }: TerminalCliEnvironment, { name, distribution }: TerminalCliExtension) =>
      runFlow(async () => {
        const flow = startFlow(true);
        const now = (await refreshTerminal(flow))?.environments.find(
          (environment) => environment.location === location
        );
        // A list that could not be read, or a lock, is shown.
        if (!now?.id || now.heldBy) return;
        const extensions = now.extensions
          .filter((extension) => extension.distribution === distribution)
          .map((extension) => extension.name);
        if (!extensions.includes(name)) return asksRef.current.failure('NOT_INSTALLED');
        const removes = { package: distribution, others: extensions.filter((other) => other !== name) };
        if (!(await confirmTerminal(flow, { kind: 'remove', location, subject: name, removes }))) return;
        await sendChange(flow, {
          action: 'terminal_remove',
          environmentId: now.id,
          distribution,
          extensions,
          confirmed: true,
        });
      }),
    /**
     * Read which extensions a terminal CLI turns on: only when the user asks, after confirming,
     * since it starts that CLI with its extensions. Opening the screen reads files only.
     */
    terminalState: (environment: TerminalCliEnvironment) =>
      runFlow(async () => {
        const flow = startFlow(true);
        if (!environment.id) return;
        if (!(await confirmTerminal(flow, { kind: 'state', location: environment.location }))) return;
        await sendChange(flow, { action: 'terminal_state', environmentId: environment.id, confirmed: true });
      }),
    /** Turn an extension of a terminal CLI off or on, through native's own selection. */
    terminalSetEnabled: (environment: TerminalCliEnvironment, row: TerminalSelection, enabled: boolean) =>
      runFlow(async () => {
        const flow = startFlow(true);
        if (!environment.id) return;
        const kind = enabled ? 'enable' : 'disable';
        if (!(await confirmTerminal(flow, { kind, location: environment.location, subject: row.label }))) return;
        await sendChange(flow, {
          action: 'terminal_set_enabled',
          environmentId: environment.id,
          key: row.key,
          enabled,
          confirmed: true,
        });
      }),
    /**
     * Let a held environment take changes again. What runs there may have ended since the list
     * was read: it is read again first, and without anything left there is nothing to ask. Only
     * the lock the user is shown is released, and the answer is the list as it is then.
     */
    terminalRelease: ({ location }: TerminalCliEnvironment) =>
      runFlow(async () => {
        const flow = startFlow(true);
        const listing = await refreshTerminal(flow);
        const held = listing?.environments.find((environment) => environment.location === location)?.heldBy;
        if (!held) return;
        if (!(await confirmTerminal(flow, { kind: 'release', location, processes: held.processes }))) return;
        const reply = await flow.answer(send({ action: 'terminal_release', lock: held.lock, confirmed: true }, flow));
        if (reply === 'declined') return;
        if (!reply.ok) return asksRef.current.failure(failureCode(reply) ?? 'UNKNOWN');
        const after = reply.data as TerminalCliListing;
        showTerminal(after);
        // Another lock took its place while the question was open: that one stays.
        if (after.environments.some((environment) => environment.location === location && environment.heldBy))
          asksRef.current.failure('TERMINAL_LOCK_CHANGED');
      }),
    /** What sends operation `operationId` again, if anything (see `retryOf`). */
    retryOf,
    /**
     * After `BUNDLE_CHANGED` on operation `operationId`, an install: install the same again,
     * replacing the other runtime's extensions. The operation is dismissed. Nothing at all once
     * that operation is no longer the one kept (a button of an earlier screen state).
     */
    installReplacing: (operationId: string) =>
      runFlow(async () => {
        const again = retryOf(operationId);
        if (again?.change.action !== 'install') return;
        dismiss(operationId);
        await sendOnline(startFlow(true), { ...again.change, replaceIncompatible: true });
      }),
    /**
     * After operation `operationId` ended with a code that asks the user something (the proxy
     * refused or changed, a version constraint is unknown or pinned): ask, and send the change
     * that started that operation again. The operation is dismissed. Nothing at all once that
     * operation is no longer the one kept (a button of an earlier screen state).
     */
    retryAfter: (operationId: string, code: string) =>
      runFlow(async () => {
        const again = retryOf(operationId);
        if (!again) return;
        dismiss(operationId);
        const flow = startFlow(true);
        // A terminal install that ran once runs again: another press, so another confirmation.
        const change =
          again.change.action === 'terminal_install'
            ? await confirmTerminalInstall(flow, again.change.environment, again.change.source)
            : again.change;
        if (change) await followUp(flow, code, change, again.retried);
      }),
    upgrade: (entry: ExtensionEntry) =>
      runFlow(async () => {
        const flow = startFlow(true);
        const availability = entry.upgrade;
        if (availability === 'pinned') {
          if (await flow.ask(() => asksRef.current.pinned(entry))) asksRef.current.installByName(entry.distribution);
          return;
        }
        if (availability === 'confirmation_required') {
          if (await flow.ask(() => asksRef.current.confirmUnpin(entry)))
            await sendOnline(flow, { action: 'upgrade', entry, allowUnpin: true });
          return;
        }
        await sendOnline(flow, { action: 'upgrade', entry });
      }),
    /** Update a file import from a wheel the user picks on the host (`pick`), in one flow. */
    updateFromFile: (entry: ExtensionEntry, pick: () => Promise<string | undefined>) =>
      runFlow(async () => {
        const flow = startFlow(true);
        const path = await flow.step(pick());
        if (!path) return;
        await sendChange(flow, { action: 'update', name: entry.name, source: { kind: 'file', path } });
      }),
    remove: (entry: ExtensionEntry) =>
      runFlow(() => sendChange(startFlow(true), { action: 'remove', name: entry.name })),
    /** The app-wide default for new conversations; the reply is the list with it changed. */
    setDefault: (entry: ExtensionEntry, enabled: boolean) =>
      runFlow(async () => {
        if (entry.managedId === undefined) return;
        const flow = startFlow();
        const reply = await flow.answer(send({ action: 'set_default', extensionId: entry.managedId, enabled }, flow));
        if (reply === 'declined') return;
        if (reply.ok) setList({ data: reply.data as ExtensionListing, loading: false });
        else asksRef.current.failure(failureCode(reply) ?? 'UNKNOWN');
      }),
    rollback: () => sendDirect({ action: 'rollback' }),
    reconcile: () => sendDirect({ action: 'reconcile_bundle' }),
    saveSettings: (next: ExtensionSettings) =>
      runFlow(async () => {
        const flow = startFlow();
        setSavingSettings(true);
        try {
          // A proxy address that may carry a user part makes this a secret request.
          applySettings(await flow.answer(send({ action: 'set_settings', settings: next }, flow)));
        } finally {
          // Only the screen that saved, for the same owner and sign-in, shows it ended.
          if (flow.valid()) setSavingSettings(false);
        }
      }),
    saveCredentials: () =>
      runFlow(async () => {
        const flow = startFlow();
        const proxy = settingsRef.current?.settings.proxy;
        if (!proxy) return;
        const answer = await flow.ask(() => asksRef.current.credentials('save', proxy));
        if (!answer) return;
        applySettings(
          await flow.answer(send({ action: 'set_proxy_credentials', credentials: answer.credentials }, flow))
        );
      }),
    clearCredentials: () =>
      runFlow(async () => {
        const flow = startFlow();
        applySettings(await flow.answer(send({ action: 'clear_proxy_credentials' }, flow)));
      }),
    /** The user reads the terminal list again: what was read of on and off before goes with the old list. */
    refreshTerminal: () =>
      runFlow(async () => {
        setSelections({});
        await refreshTerminal(startFlow());
      }),
    cancel,
    dismiss,
  };

  return { transport, list, settings, terminal, selections, operation, savingSettings, actions };
}
