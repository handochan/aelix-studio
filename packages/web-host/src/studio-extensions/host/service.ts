import { randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FlowContext } from '../flow/candidate.js';
import { baseEnvironment } from '../flow/environment.js';
import {
  clearProxyCredentials,
  describe,
  mutate,
  reconcileBundle,
  rollback,
  saveSettings,
  setDefault,
  setProxyCredentials,
  type MutationRequest,
} from '../flow/mutate.js';
import { privateGitEnvironment } from '../flow/online/credentials.js';
import {
  hasSavedCredentials,
  MEMORY_ONLY_VAULT,
  parseProxyCredentials,
  type ProxyCredentialVault,
} from '../flow/online/proxy/credentials.js';
import {
  parseSettingsChange,
  readSettings,
  type SettingsChange,
  type StoredSettings,
} from '../flow/online/settings.js';
import { parseOnlineSource } from '../flow/online/source.js';
import { redactUrlCredentials, spawnChild, windowsChildSpawn, type Spawn } from '../process.js';
import { locateLayout, resolveBundle, verifyLayout } from '../store/layout.js';
import {
  knownEnvironment,
  listTerminalCli,
  maskText,
  type Masks,
  type TerminalListingOptions,
} from '../terminal/list.js';
import {
  changeTerminal,
  needsCheckout,
  stillRunning,
  type TerminalHeld,
  type TerminalRequest,
} from '../terminal/manage/index.js';
import { isManagedId } from '../launch/managedCatalog.js';
import {
  ExtensionFailure,
  type ExtensionCommand,
  type ExtensionFailureCode,
  type ExtensionOperation,
  type ExtensionReply,
  type ExtensionSettingsState,
  type ExtensionSource,
  type ProxyCredentials,
  type TerminalCliListing,
  type TerminalCommand,
} from '../types.js';

export type ExtensionServiceOptions = {
  /** The bundled Studio runtime: the directory holding `manifest.json`. */
  runtime: string;
  /** The helper's state directory in the Studio user data area (`<user data>/aelix-runtime`). */
  root: string;
  /** Environment the allow-list is applied to. Defaults to this process's. */
  env?: NodeJS.ProcessEnv;
  /**
   * A Studio-level policy above the user's extension settings: false refuses name and git
   * installs before any child starts, whatever `settings.onlineInstall` says. Leave it out to
   * let the stored setting decide.
   */
  onlineInstallEnabled?: boolean | (() => boolean);
  platform?: NodeJS.Platform;
  arch?: string;
  spawn?: Spawn;
  timeouts?: Partial<FlowContext['timeouts']>;
  /** Where the full text of an unexpected error goes. It is never part of a reply. */
  log?: (message: string, error: unknown) => void;
  /**
   * Where proxy credentials can be kept. The desktop host passes its `safeStorage` vault
   * (keychain, or memory-only where the OS has no secret store); left out, as in the
   * standalone WebUI, nothing is kept and each online install brings its credentials.
   */
  proxyVault?: ProxyCredentialVault;
  /** Where `list_terminal` looks; by default this process's environment and home directory. */
  terminal?: TerminalListingOptions;
};

/**
 * What a host without a usable runtime can do about it. The standalone WebUI package ships
 * none: its operator points `AELIX_STUDIO_RUNTIME` at one. Native auth also takes a prepared
 * development runtime without a manifest; extensions take only the distributable bundle for
 * this platform (`manifest.json`, `native-site`; see `resolveBundle`), and say so.
 */
export const RUNTIME_HINT =
  'Agent Extensions need the distributable Studio runtime bundle for this platform, with manifest.json and ' +
  'native-site; set AELIX_STUDIO_RUNTIME to it. A prepared runtime without manifest.json is not enough';

type StartingChange = { owner: string; abort: AbortController; online: boolean };
type Tracked = StartingChange & { state: ExtensionOperation; done: Promise<void> };

function usesNetwork(change: MutationRequest | TerminalRequest): boolean {
  return (
    change.action === 'upgrade' ||
    ((change.action === 'install' || change.action === 'terminal_install') && change.source.kind !== 'file')
  );
}

const TERMINAL_ACTIONS = new Set<string>([
  'terminal_install',
  'terminal_remove',
  'terminal_set_enabled',
  'terminal_state',
]);
const ENVIRONMENT_ID = /^[0-9a-f]{32}$/;

const TIMEOUTS: FlowContext['timeouts'] = {
  lockMs: 30_000,
  environmentMs: 120_000,
  installerMs: 600_000,
  verifyMs: 120_000,
};
type DirectCommand =
  | Extract<ExtensionCommand, { action: 'rollback' | 'reconcile_bundle' | 'set_default' | 'clear_proxy_credentials' }>
  | { action: 'set_settings'; change: SettingsChange }
  | { action: 'set_proxy_credentials'; credentials: ProxyCredentials };
const ACTIONS = new Set([
  'list',
  'get_settings',
  'set_settings',
  'set_proxy_credentials',
  'clear_proxy_credentials',
  'install',
  'update',
  'upgrade',
  'remove',
  'set_default',
  'rollback',
  'reconcile_bundle',
  'poll',
  'cancel',
  'list_terminal',
  'terminal_release',
  ...TERMINAL_ACTIONS,
]);
const FINISHED = new Set(['switched', 'already_latest', 'completed', 'failed', 'cancelled']);
const fail = (code: ExtensionFailureCode, detail?: string[]): ExtensionReply => ({
  ok: false,
  code,
  ...(detail && detail.length > 0 ? { detail: detail.map(redactUrlCredentials) } : {}),
});
const isPath = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 4096 && !value.includes('\0') && path.isAbsolute(value);

/** Validate source data before starting a change. */
function parseSource(value: unknown): ExtensionSource | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { kind, path: file, folder } = value as { kind?: unknown; path?: unknown; folder?: unknown };
  if (kind !== 'file') return parseOnlineSource(value as Record<string, unknown>);
  if (!isPath(file)) return undefined;
  if (folder === undefined) return { kind, path: file };
  return isPath(folder) ? { kind, path: file, folder } : undefined;
}

const isName = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= 200;

/**
 * The Studio extension helper (Studio #32, D04 ADR 5.11): installs, updates, removes and
 * rolls back extensions in generations under the Studio user data directory.
 *
 * It starts the generation's own interpreter and the bundled one by argument vector and
 * never through a shell. It does not go through the host or ACP and never touches a
 * running conversation. Each adapter reads the current generation when it starts,
 * including when an existing conversation's adapter restarts.
 *
 * One change runs at a time. `install`, `update`, `upgrade` and `remove` return an operation to
 * `poll`; `list`, `rollback`, `set_default`, `get_settings`, `set_settings` and the proxy
 * credential requests answer directly.
 * Saving settings is a change too: it waits for the lock and answers `BUSY` while another
 * change runs. A running install keeps the settings it started with.
 *
 * Windows runs the installer subprocess tree in a job so cancellation cannot strand
 * pip. Git sources still require a qualified Windows Git/SSH toolchain.
 */
export class ExtensionService {
  private operation?: Tracked;
  private direct?: { owner: string; abort: AbortController; done: Promise<ExtensionReply> };
  /**
   * Changes asked for that have not started yet (early checks, finding the bundle). They are
   * registered before anything awaits, so a window that closes or a WebUI listener that stops
   * in that time still cancels them: they end with CANCELLED before anything is changed.
   */
  private readonly starting = new Set<StartingChange>();
  private changing = false;
  /** Terminal environments an installer left something running in, by their real place: they take no change. */
  private readonly terminalHeld = new Map<string, TerminalHeld & { lock: string }>();
  /** What such changes left where the user let the environment go: only its cleanup still waits. */
  private terminalReleased: TerminalHeld[] = [];
  constructor(private readonly options: ExtensionServiceOptions) {}

  private get platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform;
  }

  private async context(signal?: AbortSignal): Promise<FlowContext | undefined> {
    const bundle = await resolveBundle(this.options.runtime, this.platform, this.options.arch ?? process.arch);
    if (!bundle) return undefined;
    return {
      bundle,
      layout: await locateLayout(this.options.root),
      platform: this.platform,
      spawn:
        this.options.spawn ??
        (this.platform === 'win32' ? windowsChildSpawn(bundle.python, bundle.launcher) : spawnChild),
      base: baseEnvironment(this.options.env ?? process.env, this.platform),
      timeouts: { ...TIMEOUTS, ...this.options.timeouts },
      signal,
      user: privateGitEnvironment(this.options.env ?? process.env, this.platform),
      proxyVault: this.vault,
    };
  }

  private get vault(): ProxyCredentialVault {
    return this.options.proxyVault ?? MEMORY_ONLY_VAULT;
  }

  /** False when Studio's own policy turns online installs off, whatever the user's setting says. */
  private onlineAllowed(): boolean {
    const enabled = this.options.onlineInstallEnabled;
    return (typeof enabled === 'function' ? enabled() : enabled) !== false;
  }

  /** What a screen sees of the settings: never the credentials, never their id. */
  private async settingsState(stored: StoredSettings): Promise<ExtensionSettingsState> {
    const layout = await locateLayout(this.options.root);
    return {
      settings: stored.settings,
      unreadable: stored.unreadable,
      onlineInstallLocked: !this.onlineAllowed(),
      credentialMode: this.vault.mode,
      hasSavedCredentials: await hasSavedCredentials(layout, this.vault, stored.settings.proxy, stored.credentialId),
    };
  }

  /** The stored settings, read without the lock and without creating anything. */
  private async storedSettings(): Promise<StoredSettings> {
    const layout = await locateLayout(this.options.root);
    await verifyLayout(layout);
    return readSettings(layout);
  }

  /** An unexpected error: its text may hold paths, so it goes to the log and the reply carries the code only. */
  private unexpected(error: unknown): ExtensionReply {
    // Error causes and extra properties can hold raw process arguments. Log only scrubbed text.
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error';
    const logged = new Error(redactUrlCredentials(message));
    if (error instanceof Error && error.stack) logged.stack = redactUrlCredentials(error.stack);
    (this.options.log ?? console.error)('[studio-extensions] unexpected error', logged);
    return fail('INTERNAL');
  }

  /**
   * Handle one request. `owner` identifies the caller (a window or a signed-in WebUI user);
   * an operation can be polled and cancelled only by the owner that started it.
   */
  async request(owner: string, input: unknown): Promise<ExtensionReply> {
    try {
      if (!input || typeof input !== 'object' || Array.isArray(input) || JSON.stringify(input).length > 20_000)
        return fail('INVALID_INPUT');
      const command = input as ExtensionCommand;
      if (!ACTIONS.has(command.action)) return fail('UNSUPPORTED');
      if (command.action === 'poll' || command.action === 'cancel') return this.control(owner, command);
      // Read only, from files: no runtime, no lock, no generation (ADR 9).
      // One scan for the whole process, shared with the hosts' answer before a service exists.
      if (command.action === 'list_terminal') return { ok: true, data: await this.terminalListing() };
      if (command.action === 'terminal_release') return await this.releaseTerminal(command);
      if (TERMINAL_ACTIONS.has(command.action)) return await this.terminal(owner, command as TerminalCommand);
      if (command.action === 'list') {
        const context = await this.context();
        return context ? { ok: true, data: await describe(context) } : fail('RUNTIME_UNAVAILABLE', [RUNTIME_HINT]);
      }
      if (command.action === 'get_settings')
        return { ok: true, data: await this.settingsState(await this.storedSettings()) };
      if (
        command.action === 'rollback' ||
        command.action === 'reconcile_bundle' ||
        command.action === 'set_default' ||
        command.action === 'set_settings' ||
        command.action === 'set_proxy_credentials' ||
        command.action === 'clear_proxy_credentials'
      ) {
        if (
          command.action === 'set_default' &&
          (!isManagedId(command.extensionId) || typeof command.enabled !== 'boolean')
        )
          return fail('INVALID_INPUT');
        if (command.action === 'set_proxy_credentials' && this.vault.mode !== 'keychain')
          return fail('PROXY_CREDENTIALS_NOT_STORED');
        // Checked before anything waits or is written; a refused proxy or credential is never echoed.
        const direct: DirectCommand =
          command.action === 'set_settings'
            ? { action: 'set_settings', change: parseSettingsChange(command.settings) }
            : command.action === 'set_proxy_credentials'
              ? { action: 'set_proxy_credentials', credentials: parseProxyCredentials(command.credentials) }
              : command;
        if (this.changing) return fail('BUSY');
        this.changing = true;
        const abort = new AbortController();
        const done = this.runDirect(direct, abort.signal);
        this.direct = { owner, abort, done };
        try {
          return await done;
        } finally {
          this.direct = undefined;
          this.changing = false;
        }
      }
      const change = parseChange(command);
      if (!change) return fail('INVALID_INPUT');
      const abort = new AbortController();
      const entry = { owner, abort, online: usesNetwork(change) };
      this.starting.add(entry);
      try {
        return await this.start(owner, change, abort);
      } finally {
        this.starting.delete(entry);
      }
    } catch (error) {
      return error instanceof ExtensionFailure ? fail(error.code, error.detail) : this.unexpected(error);
    }
  }

  /** The early checks of a change and its start; `abort` is already registered for cancelOwner. */
  private async start(owner: string, change: MutationRequest, abort: AbortController): Promise<ExtensionReply> {
    const online = usesNetwork(change);
    if (online) {
      if (!this.onlineAllowed()) return fail('ONLINE_INSTALL_DISABLED');
      // An early answer for the screen; the change checks the settings again under the lock.
      const stored = await this.storedSettings();
      const { settings, unreadable } = stored;
      if (unreadable) return fail('SETTINGS_UNREADABLE');
      if (!settings.onlineInstall) return fail('ONLINE_INSTALL_DISABLED');
      if (change.action === 'install' && change.proxyCredentials && settings.proxy === null)
        return fail('INVALID_INPUT', ['proxy credentials were sent, but no proxy is set']);
      // The credentials are for this address; the change ends if the settings name another by then.
      if ('proxyCredentials' in change && change.proxyCredentials && settings.proxy !== null)
        change.proxyCredentialsFor = settings.proxy;
      // Installs can ask here. Upgrades check the saved source and pin under the lock before asking.
      if (
        change.action === 'install' &&
        settings.proxy !== null &&
        settings.proxyAuthentication &&
        !change.proxyCredentials
      ) {
        const layout = await locateLayout(this.options.root);
        if (!(await hasSavedCredentials(layout, this.vault, settings.proxy, stored.credentialId)))
          return fail('PROXY_CREDENTIALS_REQUIRED');
      }
    } else if (change.action === 'install' && change.proxyCredentials)
      return fail('INVALID_INPUT', ['a file import runs offline and takes no proxy credentials']);
    if (this.platform === 'win32' && change.action === 'install' && change.source.kind === 'git')
      return fail('UNSUPPORTED_PLATFORM');
    if (abort.signal.aborted) return fail('CANCELLED');
    if (this.changing) return fail('BUSY');
    this.changing = true;
    let context: FlowContext | undefined;
    try {
      context = await this.context(abort.signal);
    } finally {
      if (!context || abort.signal.aborted) this.changing = false;
    }
    if (abort.signal.aborted) return fail('CANCELLED');
    if (!context) return fail('RUNTIME_UNAVAILABLE', [RUNTIME_HINT]);
    const tracked: Tracked = {
      owner,
      online,
      state: { operationId: randomUUID(), action: change.action, phase: 'checking' },
      abort,
      done: Promise.resolve(),
    };
    this.operation = tracked;
    tracked.done = this.run(tracked, change, context);
    return { ok: true, data: { ...tracked.state } };
  }

  private async runDirect(command: DirectCommand, signal: AbortSignal): Promise<ExtensionReply> {
    try {
      const context = await this.context(signal);
      if (!context) return fail('RUNTIME_UNAVAILABLE', [RUNTIME_HINT]);
      if (command.action === 'set_default')
        return { ok: true, data: await setDefault(context, command.extensionId, command.enabled) };
      if (command.action === 'set_settings')
        return { ok: true, data: await this.settingsState(await saveSettings(context, command.change)) };
      if (command.action === 'set_proxy_credentials')
        return { ok: true, data: await this.settingsState(await setProxyCredentials(context, command.credentials)) };
      if (command.action === 'clear_proxy_credentials')
        return { ok: true, data: await this.settingsState(await clearProxyCredentials(context)) };
      const data = command.action === 'reconcile_bundle' ? await reconcileBundle(context) : await rollback(context);
      return { ok: true, data };
    } catch (error) {
      return error instanceof ExtensionFailure ? fail(error.code, error.detail) : this.unexpected(error);
    }
  }

  /**
   * A change to the user's terminal CLI (D04 stage 2): checked here, then run as an operation
   * like an install. It changes no Studio state, so it needs neither the runtime nor the change
   * lock, except to install from a repository Studio checks out: the copy lies in the state
   * directory (`buildFromCheckout`). It shares the one-change-at-a-time rule of this process with
   * Studio changes.
   */
  private async terminal(owner: string, command: TerminalCommand): Promise<ExtensionReply> {
    const change = parseTerminal(command);
    if (!change) return fail('INVALID_INPUT');
    if ((command as { confirmed?: unknown }).confirmed !== true) return fail('CONFIRMATION_REQUIRED');
    const abort = new AbortController();
    const online = usesNetwork(change);
    const entry = { owner, abort, online };
    this.starting.add(entry);
    try {
      const read = await this.storedSettings();
      // The user's Git access is used only where the question named it, and the setting is still on.
      const privateGit =
        read.settings.privateGit && command.action === 'terminal_install' && command.privateGit === true;
      const stored = { ...read, settings: { ...read.settings, privateGit } };
      if (change.action === 'terminal_install') {
        if (online) {
          if (!this.onlineAllowed()) return fail('ONLINE_INSTALL_DISABLED');
          const { settings, unreadable } = stored;
          if (unreadable) return fail('SETTINGS_UNREADABLE');
          if (!settings.onlineInstall) return fail('ONLINE_INSTALL_DISABLED');
          if (change.proxyCredentials && settings.proxy === null)
            return fail('INVALID_INPUT', ['proxy credentials were sent, but no proxy is set']);
          if (change.proxyCredentials) change.proxyCredentialsFor = settings.proxy ?? undefined;
          if (settings.proxy !== null && settings.proxyAuthentication && !change.proxyCredentials) {
            const layout = await locateLayout(this.options.root);
            if (!(await hasSavedCredentials(layout, this.vault, settings.proxy, stored.credentialId)))
              return fail('PROXY_CREDENTIALS_REQUIRED');
          }
        } else if (change.proxyCredentials)
          return fail('INVALID_INPUT', ['a file import runs offline and takes no proxy credentials']);
        if (this.platform === 'win32' && change.source.kind === 'git') return fail('UNSUPPORTED_PLATFORM');
      }
      const env = this.options.env ?? process.env;
      // Everything that can fail is done before the change takes the slot (`changing`).
      const layout = await locateLayout(this.options.root);
      const spawn = await this.terminalSpawn();
      if (!spawn) return fail('RUNTIME_UNAVAILABLE', [RUNTIME_HINT]);
      // Only a repository Studio checks out itself needs the bundled runtime (`TerminalContext`).
      const checksOut =
        change.action === 'terminal_install' && needsCheckout(change.source, stored.settings.privateGit);
      const bundle = checksOut
        ? await resolveBundle(this.options.runtime, this.platform, this.options.arch ?? process.arch)
        : undefined;
      if (checksOut && !bundle) return fail('RUNTIME_UNAVAILABLE', [RUNTIME_HINT]);
      const masks = this.terminalMasks();
      const base = baseEnvironment(env, this.platform);
      await this.releaseEnded();
      if (abort.signal.aborted) return fail('CANCELLED');
      if (this.changing) return fail('BUSY');
      this.changing = true;
      const tracked: Tracked = {
        owner,
        online,
        state: { operationId: randomUUID(), action: change.action, phase: 'checking' },
        abort,
        done: Promise.resolve(),
      };
      this.operation = tracked;
      tracked.done = this.runTerminal(tracked, change, {
        spawn,
        platform: this.platform,
        base,
        timeouts: { ...TIMEOUTS, ...this.options.timeouts },
        signal: abort.signal,
        user: privateGitEnvironment(env, this.platform),
        bundle,
        layout,
        vault: this.vault,
        settings: stored,
        target: { listing: this.options.terminal, owned: [this.options.runtime, this.options.root] },
        isHeld: (root) => this.terminalHeld.has(root),
        masks,
        progress: (phase) => {
          tracked.state = { ...tracked.state, phase };
        },
      });
      return { ok: true, data: { ...tracked.state } };
    } finally {
      this.starting.delete(entry);
    }
  }

  /** Take back what earlier terminal changes kept for processes that have ended by now. */
  private async releaseEnded(): Promise<void> {
    const kept = [...this.terminalHeld.values(), ...this.terminalReleased];
    for (const held of kept) {
      // oxlint-disable-next-line no-await-in-loop -- rarely more than one
      if (await stillRunning(held)) continue;
      for (const [root, current] of this.terminalHeld) if (current === held) this.terminalHeld.delete(root);
      this.terminalReleased = this.terminalReleased.filter((other) => other !== held);
      // oxlint-disable-next-line no-await-in-loop -- as above
      await held.release();
    }
  }

  /** What holds the environment a listing gave that ID, if anything. */
  private heldAt(id: string | undefined): (TerminalHeld & { lock: string }) | undefined {
    const place = id === undefined ? undefined : knownEnvironment(id)?.location;
    return place === undefined ? undefined : this.terminalHeld.get(place);
  }

  /** The terminal listing, with what still runs in an environment that takes no change for it. */
  private async terminalListing(): Promise<TerminalCliListing> {
    const listing = await listTerminalCli(this.options.terminal);
    if (this.terminalHeld.size === 0) return listing;
    const masks = this.terminalMasks();
    const environments = await Promise.all(
      listing.environments.map(async (environment) => {
        const held = this.heldAt(environment.id);
        const left = held && (await stillRunning(held));
        if (!left) return environment;
        const processes = left.processes.map(({ pid, name }) => ({ pid, name: maskText(name, masks) }));
        return { ...environment, heldBy: { lock: held.lock, processes } };
      })
    );
    return { ...listing, environments };
  }

  /**
   * Let a held environment take changes again: the user was told what still runs there and
   * confirmed. Only the lock they were shown goes. Nothing is signalled, and what may still be
   * used stays until it ended.
   */
  private async releaseTerminal(command: { lock?: unknown; confirmed?: unknown }): Promise<ExtensionReply> {
    const { lock, confirmed } = command;
    if (typeof lock !== 'string' || lock.length > 64) return fail('INVALID_INPUT');
    if (confirmed !== true) return fail('CONFIRMATION_REQUIRED');
    for (const [root, held] of this.terminalHeld)
      if (held.lock === lock) {
        this.terminalHeld.delete(root);
        this.terminalReleased.push(held);
      }
    return { ok: true, data: await this.terminalListing() };
  }

  /**
   * How terminal changes start their children. On Windows the installer must not outlive a
   * cancelled or timed-out change, so the children run in the bundled launcher's job, as for
   * Studio changes; without the runtime bundle there is none, and Windows changes are refused.
   */
  private async terminalSpawn(): Promise<Spawn | undefined> {
    if (this.options.spawn) return this.options.spawn;
    if (this.platform !== 'win32') return spawnChild;
    const bundle = await resolveBundle(this.options.runtime, this.platform, this.options.arch ?? process.arch);
    return bundle ? windowsChildSpawn(bundle.python, bundle.launcher) : undefined;
  }

  /** What terminal replies hide, as the listing does: the home directory and the user name. */
  private terminalMasks(): Masks {
    const home = this.options.terminal?.home ?? os.homedir();
    let real = home;
    try {
      real = realpathSync(home);
    } catch {
      // A home that cannot be resolved is masked as written.
    }
    let username = this.options.terminal?.username;
    if (username === undefined)
      try {
        username = os.userInfo().username;
      } catch {
        // No account name to hide.
      }
    return { homes: [home, real], username, platform: this.options.terminal?.platform ?? this.platform };
  }

  private async runTerminal(
    tracked: Tracked,
    change: TerminalRequest,
    context: Parameters<typeof changeTerminal>[0]
  ): Promise<void> {
    try {
      const { result, failure, held, error } = await changeTerminal(context, change);
      if (held) this.terminalHeld.set(held.root, { ...held, lock: randomUUID() });
      if (error !== undefined) this.unexpected(error);
      tracked.state = failure
        ? { ...failed(tracked, failure), terminal: result }
        : { ...tracked.state, phase: 'completed', terminal: result };
    } catch (error) {
      if (!(error instanceof ExtensionFailure)) this.unexpected(error);
      tracked.state = failed(tracked, error instanceof ExtensionFailure ? error : new ExtensionFailure('INTERNAL'));
    } finally {
      this.changing = false;
    }
  }

  private control(owner: string, command: Extract<ExtensionCommand, { operationId: string }>): ExtensionReply {
    const tracked = this.operation;
    if (!tracked || tracked.owner !== owner || tracked.state.operationId !== command.operationId)
      return fail('NOT_FOUND');
    // A change that already switched stays switched; cancelling stops one that has not.
    if (command.action === 'cancel' && !FINISHED.has(tracked.state.phase)) tracked.abort.abort();
    return { ok: true, data: { ...tracked.state } };
  }

  private async run(tracked: Tracked, change: MutationRequest, context: FlowContext): Promise<void> {
    const finish = (
      code: ExtensionFailureCode,
      detail: string[],
      output?: string,
      git: Pick<ExtensionOperation, 'gitDiagnostic' | 'gitStep'> = {}
    ): void => {
      tracked.state = {
        operationId: tracked.state.operationId,
        action: tracked.state.action,
        phase: code === 'CANCELLED' ? 'cancelled' : 'failed',
        code,
        ...(detail.length > 0 ? { detail: detail.map(redactUrlCredentials) } : {}),
        ...(git.gitDiagnostic ? { gitDiagnostic: git.gitDiagnostic } : {}),
        ...(git.gitDiagnostic && git.gitStep ? { gitStep: git.gitStep } : {}),
        ...(output ? { output: redactUrlCredentials(output) } : {}),
      };
    };
    try {
      const outcome = await mutate(context, change, {
        progress: (phase) => {
          tracked.state = { ...tracked.state, phase };
        },
        suffix: () => randomBytes(2).toString('hex'),
        now: () => new Date(),
      });
      tracked.state =
        'alreadyLatest' in outcome
          ? { ...tracked.state, phase: 'already_latest' }
          : {
              ...tracked.state,
              phase: 'switched',
              generation: outcome.generation,
              ...(outcome.notes ? { detail: outcome.notes.map(redactUrlCredentials) } : {}),
            };
    } catch (error) {
      if (error instanceof ExtensionFailure)
        finish(error.code, error.detail, error.output, { gitDiagnostic: error.gitDiagnostic, gitStep: error.gitStep });
      else {
        this.unexpected(error);
        finish('INTERNAL', []);
      }
    } finally {
      this.changing = false;
    }
  }

  /** Stop index and Git operations when policy changes, keeping local file operations usable. */
  async cancelOnlineOperations(): Promise<void> {
    for (const entry of this.starting) {
      if (entry.online) entry.abort.abort();
    }
    const active = this.operation;
    if (active?.online && !FINISHED.has(active.state.phase)) {
      active.abort.abort();
      await active.done;
    }
  }

  /** Cancel a caller's running change when its window or WebUI session closes. */
  cancelOwner(owner: string, prefix = false): void {
    for (const tracked of [this.operation, this.direct, ...this.starting])
      if (tracked && (prefix ? tracked.owner.startsWith(owner) : tracked.owner === owner)) tracked.abort.abort();
  }

  /**
   * Stop a running change. Its candidate is removed; the current generation is untouched.
   * The promise resolves once the change has ended and nothing of it is running any more.
   */
  async dispose(): Promise<void> {
    for (const entry of this.starting) entry.abort.abort();
    this.operation?.abort.abort();
    this.direct?.abort.abort();
    await Promise.all([this.operation?.done, this.direct?.done]);
    await this.releaseEnded();
  }
}

/** How a terminal change that failed is told; what it did, if anything ran, is added to it. */
function failed(tracked: Tracked, failure: ExtensionFailure): ExtensionOperation {
  const { code, detail, output, gitDiagnostic, gitStep } = failure;
  return {
    operationId: tracked.state.operationId,
    action: tracked.state.action,
    phase: code === 'CANCELLED' ? 'cancelled' : 'failed',
    code,
    ...(detail.length > 0 ? { detail: detail.map(redactUrlCredentials) } : {}),
    ...(output ? { output: redactUrlCredentials(output) } : {}),
    ...(gitDiagnostic ? { gitDiagnostic } : {}),
    ...(gitDiagnostic && gitStep ? { gitStep } : {}),
  };
}

function parseChange(command: ExtensionCommand): MutationRequest | undefined {
  if (command.action === 'remove') return isName(command.name) ? { action: 'remove', name: command.name } : undefined;
  if (command.action === 'upgrade') {
    const { name, allowUnpin, proxyCredentials } = command;
    if (!isName(name) || (allowUnpin !== undefined && typeof allowUnpin !== 'boolean') || 'source' in command)
      return undefined;
    return {
      action: 'upgrade',
      name,
      allowUnpin,
      ...(proxyCredentials === undefined ? {} : { proxyCredentials: parseProxyCredentials(proxyCredentials) }),
    };
  }
  if (command.action !== 'install' && command.action !== 'update') return undefined;
  const source = parseSource(command.source);
  if (!source) return undefined;
  if (command.action === 'install') {
    const { replaceIncompatible } = command;
    if (replaceIncompatible !== undefined && typeof replaceIncompatible !== 'boolean') return undefined;
    // Credentials of the request stay in this object, which only the running change holds.
    const proxyCredentials =
      command.proxyCredentials === undefined ? undefined : parseProxyCredentials(command.proxyCredentials);
    return { action: 'install', source, replaceIncompatible, ...(proxyCredentials ? { proxyCredentials } : {}) };
  }
  // An update installs a file offline: it has no proxy to sign in to.
  if ((command as Record<string, unknown>).proxyCredentials !== undefined)
    throw new ExtensionFailure('INVALID_INPUT', ['an update runs offline and takes no proxy credentials']);
  return source.kind === 'file' && isName(command.name) ? { action: 'update', name: command.name, source } : undefined;
}

/** Validate a terminal change's fields; the confirmation is checked after the shape. */
function parseTerminal(command: TerminalCommand): TerminalRequest | undefined {
  const { environmentId } = command;
  if (typeof environmentId !== 'string' || !ENVIRONMENT_ID.test(environmentId)) return undefined;
  if (command.action === 'terminal_state') return { action: 'terminal_state', environmentId };
  if (command.action === 'terminal_remove') {
    const { distribution, extensions } = command;
    if (!isName(distribution) || !Array.isArray(extensions) || extensions.length === 0 || !extensions.every(isName))
      return undefined;
    return { action: 'terminal_remove', environmentId, distribution, extensions };
  }
  if (command.action === 'terminal_set_enabled') {
    const { key, enabled } = command;
    if (typeof key !== 'string' || key === '' || key.length > 8192 || typeof enabled !== 'boolean') return undefined;
    return { action: 'terminal_set_enabled', environmentId, key, enabled };
  }
  const source = parseSource(command.source);
  if (!source) return undefined;
  const { privateGit } = command;
  if (privateGit !== undefined && (typeof privateGit !== 'boolean' || source.kind !== 'git')) return undefined;
  const proxyCredentials =
    command.proxyCredentials === undefined ? undefined : parseProxyCredentials(command.proxyCredentials);
  return { action: 'terminal_install', environmentId, source, ...(proxyCredentials ? { proxyCredentials } : {}) };
}
