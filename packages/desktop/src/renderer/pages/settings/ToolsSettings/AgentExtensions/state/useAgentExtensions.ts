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
  TerminalCliListing,
  TerminalSelection,
} from '@aionui/web-host';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CredentialsReason } from '../dialogs/CredentialsPrompt';
import type { TerminalAsk } from '../dialogs/questions';
import { failureCode, useExtensionsChannel, type SendResult } from './channel';
import { createFlow, runFlow, type Flow, type Sender } from './flow';
import { repositoryName } from './secrets';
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
      ? repositoryName(source.url)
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
  /** Which extensions each terminal environment turns on, as its last completed read or change said. */
  const [selections, setSelections] = useState<Record<string, TerminalSelection[]>>({});
  /** The terminal environment of each change this screen started, by operation. */
  const environmentOf = useRef(new Map<string, string>());
  const settingsRef = useRef<ExtensionSettingsState | undefined>(undefined);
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

  const refreshTerminal = useCallback(
    async (flow: Flow): Promise<void> => {
      setTerminal((current) => ({ ...current, loading: true }));
      const reply = await flow.step(send({ action: 'list_terminal' }, flow));
      if (reply === 'declined') return;
      setTerminal((current) =>
        reply.ok
          ? { data: reply.data as TerminalCliListing, loading: false }
          : { data: current.data, failure: failureOf(reply), loading: false }
      );
    },
    [send]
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

  // What sends an operation again is kept with that operation (`retryOf`), never shared.
  const { operation, start, cancel, dismiss, retryOf } = useOperation(
    send,
    (finished) => {
      if (finished.action.startsWith('terminal_')) {
        // What was read before a change says nothing about after it: rows come from a change or a
        // read that ended well, and any other end takes those of its environment away.
        const environment = finished.terminal?.environmentId ?? environmentOf.current.get(finished.operationId);
        const rows = finished.phase === 'completed' ? finished.terminal?.selections : undefined;
        if (environment !== undefined)
          setSelections(({ [environment]: _before, ...others }) =>
            rows ? { ...others, [environment]: rows } : others
          );
        void runFlow(() => refreshTerminal(startFlow()));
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
    if (code === 'TERMINAL_STILL_RUNNING') await refreshTerminal(flow);
  };

  /** An offline change (update from a file, remove) in `flow`: started, or its code told. */
  const sendChange = async (flow: ScreenFlow, command: StudioExtensionsRequest): Promise<void> => {
    const reply = await flow.answer(send(command, flow));
    if (reply === 'declined') return;
    const code = failureCode(reply);
    if (code !== undefined) {
      asksRef.current.failure(code);
      // The list says what still runs there, and offers to unlock it.
      if (code === 'TERMINAL_STILL_RUNNING') await refreshTerminal(flow);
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
  const confirmTerminalInstall = (flow: Flow, location: string, source: ExtensionSource): Promise<boolean> =>
    confirmTerminal(flow, { kind: 'install', location, subject: subjectOf(source) });

  const actions = {
    install: (source: ExtensionSource) => runFlow(() => sendOnline(startFlow(true), { action: 'install', source })),
    /** Install into a terminal CLI environment, after the user confirmed this one change. */
    terminalInstall: (environment: TerminalCliEnvironment, source: ExtensionSource) =>
      runFlow(async () => {
        const flow = startFlow(true);
        const { id, location } = environment;
        if (!id || !(await confirmTerminalInstall(flow, location, source))) return;
        await sendOnline(flow, { action: 'terminal_install', environment: { id, location }, source });
      }),
    /** Remove an extension from a terminal CLI environment, after the user confirmed it. */
    terminalRemove: (environment: TerminalCliEnvironment, name: string) =>
      runFlow(async () => {
        const flow = startFlow(true);
        if (!environment.id) return;
        if (!(await confirmTerminal(flow, { kind: 'remove', location: environment.location, subject: name }))) return;
        await sendChange(flow, { action: 'terminal_remove', environmentId: environment.id, name, confirmed: true });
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
     * Let a held environment take changes again: `processes` names what still runs there, for
     * the confirmation. The answer is the list as it is then.
     */
    terminalRelease: (environment: TerminalCliEnvironment, processes: string) =>
      runFlow(async () => {
        const flow = startFlow(true);
        const { id, location } = environment;
        if (!id || !(await confirmTerminal(flow, { kind: 'release', location, subject: processes }))) return;
        const reply = await flow.answer(send({ action: 'terminal_release', environmentId: id, confirmed: true }, flow));
        if (reply === 'declined') return;
        if (reply.ok) setTerminal({ data: reply.data as TerminalCliListing, loading: false });
        else asksRef.current.failure(failureCode(reply) ?? 'UNKNOWN');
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
        const { change } = again;
        // A terminal install that ran once runs again: another press, so another confirmation.
        if (
          change.action === 'terminal_install' &&
          !(await confirmTerminalInstall(flow, change.environment.location, change.source))
        )
          return;
        await followUp(flow, code, change, again.retried);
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
    refreshTerminal: () => runFlow(() => refreshTerminal(startFlow())),
    cancel,
    dismiss,
  };

  return { transport, list, settings, terminal, selections, operation, savingSettings, actions };
}
