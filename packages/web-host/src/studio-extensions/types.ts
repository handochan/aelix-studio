/**
 * Request and reply shapes of the Studio extension helper (Studio #32, D04 ADR 5.11).
 *
 * A screen module knows only these. It never sees pip, a venv or a generation path.
 */

/** A wheel on disk. `folder` names a directory whose other wheels may satisfy dependencies. */
export type FileExtensionSource = { kind: 'file'; path: string; folder?: string };

/**
 * `subdirectory` installs the project in that directory of the repository. It is a relative
 * path of plain names joined by `/`; Studio fetches the repository first, checks the path
 * against the checkout and installs from there. A `#subdirectory=` URL fragment stays refused.
 */
export type OnlineExtensionSource =
  | { kind: 'index'; name: string; version?: string; indexUrl?: string }
  /** A package name with optional comma-separated version clauses, saved as entered. */
  | { kind: 'index'; requirement: string; indexUrl?: string }
  | { kind: 'git'; url: string; subdirectory?: string; indexUrl?: string };

export type ExtensionSource = FileExtensionSource | OnlineExtensionSource;

/**
 * What the user set in Studio's extension settings. They apply to name and git installs only;
 * a file import always runs offline whatever they say.
 */
export type ExtensionSettings = {
  /** False refuses name and git installs before any process starts. */
  onlineInstall: boolean;
  /**
   * The HTTP(S) proxy the user typed, as `http://host:port` or `https://host:port`, or null to
   * connect directly. Online installs use this proxy and no other: system and environment
   * proxies are never followed. It never holds a user name or password: an address typed with
   * them is split, and the credentials go to `set_proxy_credentials`' store (see
   * `ProxyCredentialMode`).
   */
  proxy: string | null;
  /**
   * The proxy asks for a user name and password. Saved credentials are used when there are
   * any; otherwise an online install needs them with the request (`proxyCredentials`), or it
   * ends with `PROXY_CREDENTIALS_REQUIRED`. False while `proxy` is null.
   */
  proxyAuthentication: boolean;
  /**
   * True lets git installs use the user's SSH agent, keys and SSH configuration and the Git
   * credential helpers the user configured. False (the default) keeps them out.
   */
  privateGit: boolean;
};

/**
 * Where proxy credentials can be kept.
 *
 * `keychain`: the desktop app, where Electron `safeStorage` encrypts them with the OS keychain
 * (macOS Keychain, Windows DPAPI, Linux libsecret or KWallet); `set_proxy_credentials` saves.
 *
 * `memory-only`: the standalone WebUI, or a Linux desktop whose `safeStorage` has no secret
 * store (`basic_text`) or no encryption. Nothing is saved: each online install takes the
 * credentials with its request and they live only as long as that change.
 */
export type ProxyCredentialMode = 'keychain' | 'memory-only';

/**
 * A user name and password for the proxy, as the user typed them (not percent-encoded).
 * Printable ASCII only, and a user name without `:`; anything else is `INVALID_INPUT`. Sent as
 * these fields they are taken as they are; typed into a proxy address they are percent-decoded
 * once, as a URL's user part.
 */
export type ProxyCredentials = { username: string; password: string };

export type ExtensionSettingsState = {
  settings: ExtensionSettings;
  /** Whether credentials can be saved here; see `ProxyCredentialMode`. */
  credentialMode: ProxyCredentialMode;
  /** Credentials for the current proxy are saved. The secret itself is never returned. */
  hasSavedCredentials: boolean;
  /**
   * The stored settings could not be read. Until settings are saved again, the values above
   * are the closed ones (no online installs, no proxy, no private Git).
   */
  unreadable: boolean;
  /** Studio itself turns online installs off; the setting cannot turn them on. */
  onlineInstallLocked: boolean;
};

export type ExtensionCommand =
  | { action: 'list' }
  /**
   * `proxyCredentials` are used for this install only and never saved: required in
   * `memory-only` mode when the proxy asks for credentials (where they also drop credentials a
   * keychain saved), and they take the place of saved ones in `keychain` mode. They are for the
   * proxy of the settings when the request arrives (`PROXY_CHANGED` otherwise). No installer
   * sees them: a loopback proxy of the change signs in for pip and Git. File imports and
   * updates run offline and take none.
   */
  | {
      action: 'install';
      source: ExtensionSource;
      replaceIncompatible?: boolean;
      proxyCredentials?: ProxyCredentials;
    }
  | { action: 'update'; name: string; source: FileExtensionSource }
  /**
   * Re-resolve the installed source. `allowUnpin` confirms a legacy index origin with no saved requirement.
   * `proxyCredentials` are scoped to this request, as for online installs.
   */
  | { action: 'upgrade'; name: string; allowUnpin?: boolean; proxyCredentials?: ProxyCredentials }
  | { action: 'remove'; name: string }
  | { action: 'set_default'; extensionId: string; enabled: boolean }
  | { action: 'rollback' | 'reconcile_bundle' }
  | { action: 'get_settings' }
  /**
   * Changes only the fields given. Send every field after `unreadable`. A proxy typed with a
   * user name and password is split: the address is stored without them, `proxyAuthentication`
   * turns on (sending it false with them is `INVALID_INPUT`) and the credentials replace saved
   * ones: saved in `keychain` mode, dropped with the old ones in `memory-only` mode. Turning the
   * proxy off or changing its scheme, host or port drops saved credentials and turns
   * `proxyAuthentication` off.
   */
  | { action: 'set_settings'; settings: Partial<ExtensionSettings> }
  /** Save credentials for the current proxy (`keychain` mode only) and turn `proxyAuthentication` on. */
  | { action: 'set_proxy_credentials'; credentials: ProxyCredentials }
  /** Drop saved credentials. `proxyAuthentication` stays as it is. */
  | { action: 'clear_proxy_credentials' }
  | { action: 'poll' | 'cancel'; operationId: string }
  /**
   * The extensions of the user's terminal `aelix`, read only (2026-11-22 user decision 4);
   * see `TerminalCliListing`. Needs neither the Studio runtime nor the change lock.
   */
  | { action: 'list_terminal' }
  | TerminalCommand
  /**
   * Let a terminal environment take changes again although something an installer left there
   * still runs. `lock` is the one the user was shown (`TerminalCliEnvironment.heldBy`), with what
   * runs, and `confirmed` the user's: no other lock is released, not one that took its place
   * meanwhile either. Nothing is signalled, and what it may still use is removed only once it
   * ended. Answered with the listing as it is then, which says whether the environment is held.
   */
  | { action: 'terminal_release'; lock: string; confirmed: true };

/**
 * A change to the user's terminal `aelix` (D04 stage 2, Studio #165). Each runs that
 * environment's own `aelix`: `extension install|remove … --yes` for installs and removals, and
 * control-v1 `selections/list|set` (aelix-ai #624) of `aelix --mode rpc` for the state and for
 * turning an extension off or on, which native saves in the `extensions` list of its global
 * `settings.json`. Studio owns neither the environment nor that file: it cannot check or undo a
 * change there, and says what changed instead (`TerminalChangeResult`).
 *
 * `environmentId` is a listed environment's `id`. `confirmed` is the user's confirmation of
 * this one change; without it nothing runs (`CONFIRMATION_REQUIRED`). `terminal_state` needs it
 * too: reading the state starts that CLI with its extensions, whose code runs.
 *
 * A removal takes a whole package and cannot be undone. It names what the user was shown and
 * confirmed: the package (`distribution`, as listed) and every extension the list showed of it
 * (`extensions`, their names as listed). When that environment has something else now, nothing
 * runs (`NOT_INSTALLED`, `TERMINAL_PACKAGE_CHANGED`).
 *
 * Installs take the sources and settings of Studio installs: online ones the proxy and its
 * credentials (`proxyCredentials`, as for `install`) and private Git; a file import runs
 * offline, and writes only wheels the installer named beforehand in a dry run and Studio checked.
 * A Git subdirectory, and any Git source with `privateGit`, is checked out by Studio and installed
 * as the wheel built from it, which needs the bundled runtime.
 */
export type TerminalCommand =
  | {
      action: 'terminal_install';
      environmentId: string;
      source: ExtensionSource;
      /**
       * From Git: the user was told that private Git is on, so that Git may use their access. It
       * may only where the setting says so too when the change starts: turned on or off since the
       * question, the change runs as with private Git off.
       */
      privateGit?: boolean;
      proxyCredentials?: ProxyCredentials;
      confirmed: true;
    }
  | {
      action: 'terminal_remove';
      environmentId: string;
      distribution: string;
      extensions: string[];
      confirmed: true;
    }
  | { action: 'terminal_set_enabled'; environmentId: string; key: string; enabled: boolean; confirmed: true }
  | { action: 'terminal_state'; environmentId: string; confirmed: true };

export type TerminalAction = TerminalCommand['action'];

/** Where an installed distribution came from. Only file imports retain wheel bytes. */
export type FileExtensionOrigin = { kind: 'file'; artifact: string; wheel: string; sha256: string };

export type ExtensionOrigin =
  | FileExtensionOrigin
  /** Missing requirement means the original version constraint is unknown (legacy generation). */
  | { kind: 'index'; indexUrl: string; requirement?: string }
  | { kind: 'git'; url: string; commit: string; indexUrl: string; subdirectory?: string };

/**
 * Every installed extension passed two load checks: once by module reference, which imports
 * it and runs its `setup()` on the spot, and once exactly the way new conversations get it
 * (decision B5). The status says which way that is.
 *
 * `ready`: passed as a pack through the links directory. Its manifest binds in conversations:
 * what it declares (MCP servers, themes, hooks) is active as far as native allows.
 *
 * `manifest_unbound`: passed by module reference, because its pack does not fit that form (no
 * manifest on the entry module's path, one native does not bind, or one whose
 * `[plugin.entry] python` names something else). Its code loads; what its manifest declares
 * stays inert. The screen marks such an extension.
 *
 * `reinstall_needed`: the generation belongs to another bundle and is not used.
 */
export type ExtensionStatus = 'ready' | 'manifest_unbound' | 'reinstall_needed';

export type ExtensionEntry = {
  name: string;
  distribution: string;
  version: string;
  reference: string;
  origin: ExtensionOrigin | null;
  status: ExtensionStatus;
  /** Availability based on the source, platform and current generation. Combine with get_settings. */
  upgrade?: 'available' | 'pinned' | 'confirmation_required';
  /** Grouped pack aliases share one ACP ID and one app default. Legacy generations have neither. */
  managedId?: string;
  defaultEnabled?: boolean;
};

export type ExtensionListing = {
  current: string | null;
  previous: string | null;
  revision: number;
  /**
   * A change applies when an adapter next starts: a new conversation, or an existing one whose
   * adapter restarts. A running adapter keeps the generation it started with.
   */
  appliesAt: 'next_adapter_start';
  /** There is a previous record. A different bundle requires revalidation before it can be restored. */
  rollbackAvailable: boolean;
  extensions: ExtensionEntry[];
};

export type ExtensionPhase =
  /** A terminal change that ran to its end; its `terminal` result says what it did. */
  | 'completed'
  | 'checking'
  | 'preparing'
  | 'installing'
  | 'verifying'
  | 'switched'
  | 'already_latest'
  | 'failed'
  | 'cancelled';

/** Why an import set was refused before any installer ran. */
export type ImportRefusalCode =
  | 'NOT_A_WHEEL'
  | 'INVALID_WHEEL'
  | 'DIRECT_REFERENCE'
  | 'NOT_AN_EXTENSION'
  | 'STARTUP_CODE'
  | 'BUNDLE_OVERLAP'
  | 'BUNDLE_VERSION_CONFLICT';

export type ExtensionFailureCode =
  | ImportRefusalCode
  /**
   * The installer ran and failed (native exit 1). The pip text is in `output`. Without `terminal`,
   * a terminal import failed when the installer was asked what it would write: nothing changed.
   */
  | 'INSTALLER_FAILED'
  /**
   * The installer never ran (native exit 2). For a terminal import also: there is none that can say
   * beforehand what it would write (pip before 22.2). The reason is in `detail`.
   */
  | 'INSTALLER_NOT_RUN'
  /** Something Studio wrote into the generation was replaced. */
  | 'GENERATION_MODIFIED'
  /** The helper's state directory is not its own: a link, or somewhere else than its path says. */
  | 'UNSAFE_ROOT'
  /** The name fits more than one installed extension the way native compares names. */
  | 'AMBIGUOUS_NAME'
  /** This source is not offered on the platform; see `ExtensionService`. */
  | 'UNSUPPORTED_PLATFORM'
  /** The result differs from what was asked for. */
  | 'REQUEST_MISMATCH'
  | 'LOAD_ERROR'
  | 'MANAGED_EXTENSION_INVALID'
  | 'VERIFICATION_FAILED'
  | 'NO_CHANGE'
  | 'NOT_INSTALLED'
  /** A file or an unrecorded source cannot be upgraded online. */
  | 'UPGRADE_UNAVAILABLE'
  /** Saved source and the active distribution's metadata do not agree. Reinstall to refresh the source. */
  | 'UPGRADE_SOURCE_MISMATCH'
  /** Removing the Git distribution would remove files also claimed by another distribution. */
  | 'SHARED_DISTRIBUTION_FILES'
  /** The upgrade index response or pip report exceeded its allowed size. */
  | 'UPGRADE_RESPONSE_TOO_LARGE'
  /** The saved requirement names an exact version or the Git ref names a full commit SHA. */
  | 'PINNED'
  /** A legacy index record lost the requirement. Retry only after the user confirms allowUnpin. */
  | 'PIN_UNKNOWN'
  | 'NOTHING_TO_ROLL_BACK'
  | 'ONLINE_INSTALL_DISABLED'
  /** The stored extension settings cannot be read; online installs wait until they are saved again. */
  | 'SETTINGS_UNREADABLE'
  /** The proxy is not an `http://` or `https://` address of a host and an optional port. */
  | 'INVALID_PROXY'
  /**
   * The proxy asks for credentials and none came: none are saved (or the saved ones cannot be
   * read) and the request carried none. The screen asks the user and sends `proxyCredentials`.
   */
  | 'PROXY_CREDENTIALS_REQUIRED'
  /** Credentials cannot be saved here (`memory-only` mode); send them with each install instead. */
  | 'PROXY_CREDENTIALS_NOT_STORED'
  /**
   * The user's proxy refused the credentials (407) and the install failed. Saved credentials
   * stay as they were; the screen asks again and sends `proxyCredentials` or saves new ones.
   */
  | 'PROXY_CREDENTIALS_REJECTED'
  /**
   * The proxy changed (another Studio process saved settings) after the install was checked.
   * The credentials it carried were for the earlier address and were not used: ask again.
   */
  | 'PROXY_CHANGED'
  /** Studio could not fetch the repository or find the requested revision. Only public Git may include a transcript. */
  | 'GIT_FETCH_FAILED'
  /** The subdirectory is not a real directory inside the fetched repository (missing, a file, a link). */
  | 'SUBDIRECTORY_INVALID'
  /**
   * Studio could not copy the checked-out repository of a root install for the build: more than
   * 500,000 entries, more than 128 nested levels, or an entry that is not a file, directory or link.
   */
  | 'CHECKOUT_COPY_REFUSED'
  /**
   * Private Git is on and a Git credential setting holds a password or token in the setting
   * itself. For the repository's host, or any host, nothing has run yet. For another host the
   * setting was left out, and a submodule there needed the sign-in. The installer has not run.
   */
  | 'PRIVATE_GIT_INLINE_SECRET'
  /**
   * The extension needs a package from a Git repository that takes the user's sign-in, which the
   * installer never gets: refused in the first Beta (decided 2026-12-27, Studio #173). With private
   * Git on, one the project declares is found before anything is built. One that only pip can
   * find, such as a dependency's own, stops the installer, whose text is then in `output`.
   */
  | 'PRIVATE_GIT_DEPENDENCY'
  /** The generation could not be used with the current bundle. */
  | 'BUNDLE_CHANGED'
  /** Another change is running, here or in another Studio process. */
  | 'BUSY'
  /** The current generation changed while this one was prepared. */
  | 'CONFLICT'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'RUNTIME_UNAVAILABLE'
  | 'INVALID_INPUT'
  | 'UNSUPPORTED'
  | 'NOT_FOUND'
  /** A terminal change came without the user's confirmation; nothing ran. */
  | 'CONFIRMATION_REQUIRED'
  /**
   * The terminal environment is not one the listing finds now as a readable CLI environment,
   * or it lies inside Studio's own runtime or extension state, which this path never touches.
   */
  | 'TERMINAL_ENVIRONMENT_UNAVAILABLE'
  /**
   * Something the installer of an earlier change left in that environment still runs
   * (`TerminalCliEnvironment.heldBy`): it takes no other change from this Studio process until
   * that ended, or until the user lets it (`terminal_release`).
   */
  | 'TERMINAL_STILL_RUNNING'
  /**
   * The package to remove provides other extensions than the user was shown: it changed since the
   * list was read. Nothing ran. The screen reads the list again, and asks again.
   */
  | 'TERMINAL_PACKAGE_CHANGED'
  /** That CLI has no extension selection (an `aelix` before control-v1 `selections`, aelix-ai #624). */
  | 'SELECTIONS_UNSUPPORTED'
  /** That CLI ended before it answered (an extension it loads may have ended it). Nothing was changed. */
  | 'SELECTIONS_NOT_ANSWERED'
  /** Native refused to change the selection; its reason is in `detail`. */
  | 'SELECTION_REFUSED'
  /**
   * The change of the selection was sent, but its answer, or the list after it, did not come
   * or does not show it: the setting may or may not be saved. Read the state again.
   */
  | 'SELECTION_NOT_CONFIRMED'
  | 'INTERNAL';

export type PrivateGitDiagnostic =
  | 'authentication'
  | 'helper'
  /** A credential helper did not finish within a minute and was stopped. */
  | 'helperTimeout'
  | 'network'
  | 'repository'
  | 'revision'
  | 'withheld';

/** Which of Studio's own private Git commands failed: the command, never its arguments. */
export type PrivateGitStep = 'clone' | 'fetch' | 'checkout' | 'submodule';

export type ExtensionOperation = {
  operationId: string;
  action: 'install' | 'update' | 'upgrade' | 'remove' | TerminalAction;
  phase: ExtensionPhase;
  code?: ExtensionFailureCode;
  /**
   * Reasons in plain English, for logs and support. The screen maps `code` to its own text. For
   * `DIRECT_REFERENCE` and `PRIVATE_GIT_DEPENDENCY` it holds no sentence, only the package names,
   * files and addresses in question, and the screen shows it. A change that switched can carry
   * notes too, such as a temporary directory left for the next change to remove; it still succeeded.
   */
  detail?: string[];
  /** The end of the installer output, length-limited. */
  output?: string;
  /** Value-free classification of a private Git failure, localized by the client. */
  gitDiagnostic?: PrivateGitDiagnostic;
  /** With `gitDiagnostic`, the Git step that failed, so the user can run that command to see Git's words. */
  gitStep?: PrivateGitStep;
  /** The generation that became current. */
  generation?: string;
  /** A terminal change: what native answered and what changed in that environment. */
  terminal?: TerminalChangeResult;
};

/** One row of native's extension selection (`selections/list`, kind `extension`). */
export type TerminalSelection = {
  /** Native's opaque key; `terminal_set_enabled` takes it. */
  key: string;
  label: string;
  /** The names native matches it by (plugin id, entry point, distribution, file stem). */
  identities: string[];
  /** On in the saved settings. */
  on: boolean;
  /** What a run would do now, `inForce` in native's words. */
  inForce: boolean;
  /**
   * Why native refuses to change it (a built-in that stays on, a status row), in native's
   * words; null when it can change.
   */
  refusal: string | null;
  /** A problem native reports for it (a broken manifest, an import error), in its words. */
  problem: string | null;
};

/** A distribution added, removed or changed by a terminal change, read from the files before and after. */
export type TerminalDistributionChange = { name: string; before: string | null; after: string | null };

/** What native answered to turning an extension off or on, and whether the list after it shows it. */
export type TerminalSelectionSave = {
  /** Native answered the change; false when it was sent and no answer came. */
  answered: boolean;
  /** How many settings files native wrote, and how many rows it changed. */
  written: number;
  changed: number;
  /** What native says did not come out as asked, in its words. */
  mismatches: string[];
  /** The list read after the change shows the row as asked. */
  confirmed: boolean;
};

/**
 * What a terminal result could not establish. `METADATA_PROBLEMS`: the environment's package
 * metadata was not all readable or not unique, so `changes` may be incomplete.
 * `AFTER_UNREADABLE`: the environment could not be read after the installer; `changes` is
 * empty for that reason, not because nothing changed. `HEALTH_NOT_CHECKED`: whether the CLI
 * still starts was not checked (the change or the check was stopped or timed out, or the change
 * brought startup code or replaced files of the CLI). `CLEANUP_FAILED`: a temporary directory of
 * the change, or a kept wheel set nothing installed from, was left behind.
 * `PROCESSES_REMAINING`: something the change started still ran when it ended (`processes`).
 * With `held`, an installer left it: what it left may still change, and the environment takes no
 * other change until that ended or the user lets it (`TERMINAL_STILL_RUNNING`). Anything else
 * (an extension's own process, left when the CLI was only asked something) holds nothing. `ABNORMAL_EXIT`: the CLI answered, then ended with an error
 * or a signal.
 */
export type TerminalUnverified =
  | 'METADATA_PROBLEMS'
  | 'AFTER_UNREADABLE'
  | 'HEALTH_NOT_CHECKED'
  | 'CLEANUP_FAILED'
  | 'PROCESSES_REMAINING'
  | 'ABNORMAL_EXIT';

export type TerminalChangeResult = {
  environmentId: string;
  /**
   * Native's exit code for an install or removal: 0 done, 3 installed but native did not bind
   * its manifest, or refused to load it (it may load by code only, or not at all).
   */
  exitCode?: number;
  /**
   * The commit Studio checked out and built the installed wheel from (a Git subdirectory, or
   * private Git). Native records the kept wheel there, not the repository.
   */
  commit?: string;
  /** Distributions whose version changed, appeared or went, sorted by name. */
  changes: TerminalDistributionChange[];
  /**
   * Startup files (`.pth`, `sitecustomize`, …) the change brought or rewrote there. They run
   * whenever that Python starts, so Studio did not start the CLI after it. `STARTUP_CODE` without
   * them says that a package was refused for bringing some.
   */
  startup?: string[];
  /**
   * After an install or removal: the CLI still starts (`aelix extension list` exits 0). False
   * says the change may have broken it; the screen shows how to repair it by hand. Absent
   * when it was not checked (see `unverified`).
   */
  cliStarts?: boolean;
  /** The extension selection after the change, or as read (`terminal_state`). */
  selections?: TerminalSelection[];
  /** For `terminal_set_enabled`: native's answer to the change and whether it shows. */
  selectionSave?: TerminalSelectionSave;
  /** What this result could not establish; absent when everything was. */
  unverified?: TerminalUnverified[];
  /**
   * With `PROCESSES_REMAINING`: the processes that still ran. Empty when all that shows of them
   * is that they hold the output open (they left the process group they were started in).
   */
  processes?: TerminalProcess[];
  /** With `processes`: the environment takes no change until they ended (`TerminalCliEnvironment.heldBy`). */
  held?: true;
};

/** A running process of a terminal change, by its ID and its executable's name. */
export type TerminalProcess = { pid: number; name: string };

export type ExtensionRollback = { current: string; previous: string | null; revision: number };

/** How a terminal CLI environment was found (see `TerminalCliListing`). */
export type TerminalCliFoundBy = 'uv_tool' | 'pipx' | 'launcher';

/** One `aelix.extensions` entry point of a terminal CLI environment: what its `extension list` shows. */
export type TerminalCliExtension = {
  /** Entry point name. */
  name: string;
  /** Distribution name as its metadata writes it. */
  distribution: string;
  version: string;
  /** The object reference the entry point names. */
  reference: string;
};

/**
 * Why part of an environment could not be read as a ledger. Codes only, never file content.
 * `ENTRY_POINTS_TOO_LARGE`: an `entry_points.txt` over 256 KiB, skipped.
 * `METADATA_UNREADABLE`: a distribution with extensions whose `METADATA` gives no name and version.
 * `DUPLICATE_DISTRIBUTION`: two `.dist-info` of one distribution; the first by name is used.
 * `DUPLICATE_ENTRY`: two distributions provide one entry name; both are listed.
 */
export type TerminalCliIssue =
  | 'ENTRY_POINTS_TOO_LARGE'
  | 'METADATA_UNREADABLE'
  | 'DUPLICATE_DISTRIBUTION'
  | 'DUPLICATE_ENTRY';

/**
 * One place the terminal CLI was found. Paths have the home directory as `~` and the user name
 * as `<user>` wherever it is a path segment; other absolute paths stay as they are.
 *
 * `listed`: a virtual environment with the CLI; `extensions` is its list. `location` is the
 * environment. `not_a_venv`: an `aelix` launcher runs a Python outside a virtual environment
 * (a system or `--user` pip install); it is not read, and `location` is that interpreter.
 * `unresolved_launcher`: an `aelix` launcher whose interpreter cannot be read from its first
 * line (`#!/usr/bin/env`, a binary); `location` is the launcher. `no_cli`: a launcher's virtual
 * environment without the CLI. `unreadable`: reading the environment failed.
 */
export type TerminalCliEnvironment = {
  status: 'listed' | 'not_a_venv' | 'unresolved_launcher' | 'no_cli' | 'unreadable';
  /**
   * `listed` only: what a terminal change names this environment by (`TerminalCommand`). It
   * stands for the real path without telling it, and holds for this Studio process only.
   */
  id?: string;
  /**
   * What the installer of an earlier change of this Studio process left running there: the
   * environment takes no change until it ended or the user releases this very lock
   * (`terminal_release`).
   */
  heldBy?: { lock: string; processes: TerminalProcess[] };
  location: string;
  /** Every way it was found, in this order: uv tool, pipx, launcher. */
  foundBy: TerminalCliFoundBy[];
  /** The `aelix` launchers found for it, if any. */
  launchers: string[];
  /** The native version there (`listed` only). */
  nativeVersion?: string;
  extensions: TerminalCliExtension[];
  issues: TerminalCliIssue[];
  /** More than 2,000 distributions: the rest were not looked at. */
  truncated: boolean;
};

/**
 * How native's directory tier takes an entry of the global extension directory, first match
 * wins for a directory: `file`, a `*.py` file; `manifest`, a directory with `aelix-plugin.toml`;
 * `pyproject`, one whose `pyproject.toml` declares `[tool.aelix] extensions` with a path that
 * exists; `package`, one with `__init__.py`. `unknown`: its `pyproject.toml` falls outside the
 * strict rule Studio reads it by (ADR 9: one `[tool.aelix]` table with a one-line array of plain
 * strings; multi-line strings anywhere, other ways of naming `tool.aelix`, inline tables,
 * multi-line arrays or escapes inside that table, or a table or key given twice make it
 * `unknown`), is too large, or declares more paths than are checked and none of those checked
 * exists. Manifests are not parsed: a broken one is listed and fails in native.
 */
export type TerminalGlobalExtensionKind = 'file' | 'manifest' | 'pyproject' | 'package' | 'unknown';

export type TerminalGlobalExtension = { name: string; kind: TerminalGlobalExtensionKind };

/**
 * The extensions of the user's terminal `aelix`, read from files only (ADR 9): nothing is
 * executed and no network is used. Studio does not know which `aelix` a terminal runs (that
 * depends on the shell's PATH), so every environment found is listed; none found is an empty
 * list with `searched`. Changes to a `listed` environment go through `TerminalCommand`.
 */
export type TerminalCliListing = {
  environments: TerminalCliEnvironment[];
  /** `<agent dir>/extensions`, which native loads in the terminal but not in Studio conversations. */
  globalExtensions: {
    location: string;
    /** `absent`: no such directory (or no agent directory Studio can place); `unreadable`: it cannot be read. */
    status: 'listed' | 'absent' | 'unreadable';
    extensions: TerminalGlobalExtension[];
    /** More than 500 entries, or a `pyproject.toml` with more than 64 paths: the rest were not looked at. */
    truncated: boolean;
  };
  /** Every directory looked in, for the screen to show when nothing was found. */
  searched: string[];
  /** More than 16 environments: the rest were not read. */
  truncated: boolean;
  /**
   * The scan did not end within its 5-second limit: the answer is what was read by then. False
   * only for a scan that ended before the limit.
   */
  timedOut: boolean;
};

export type ExtensionData =
  | ExtensionListing
  | ExtensionOperation
  | ExtensionRollback
  | ExtensionSettingsState
  | TerminalCliListing;

export type ExtensionReply =
  | { ok: true; data: ExtensionData }
  | { ok: false; code: ExtensionFailureCode; detail?: string[] };

/**
 * What the Studio host's own channel to the helper answers before the helper sees a request
 * (the desktop `studio:extensions` IPC channel and the WebUI `/api/studio/extensions` route):
 * `FORBIDDEN` for a caller that is not the Studio window or not a same-origin request,
 * `UNAUTHENTICATED` without a real WebUI login, `FRAME_LIMIT` for a request over 60 kB,
 * `UNAVAILABLE` when the host could not answer, and `CONNECTION_LOST` when the screen lost the
 * answer. A lost answer may follow a change that was made; the screen never sends it again.
 * `INSECURE_TRANSPORT`: the request carries proxy credentials over plain HTTP from another
 * machine without the acknowledgement; see `StudioExtensionsRequest`.
 */
export type StudioExtensionsTransportCode =
  | 'FORBIDDEN'
  | 'UNAUTHENTICATED'
  | 'FRAME_LIMIT'
  | 'UNAVAILABLE'
  | 'CONNECTION_LOST'
  | 'INSECURE_TRANSPORT';

/**
 * Whether the channel can carry a secret without it crossing a network in the clear:
 * `secure` for the desktop window and a WebUI over TLS or from this machine, `insecure` for a
 * WebUI over plain HTTP from another machine. Decided by the host from the connection itself
 * (for the WebUI, at the listener that accepted it), never from what a client sends. The
 * page's `Origin` can only lower a WebUI verdict: an `http:` origin on a host other than
 * localhost, 127/8 or [::1] (a reverse proxy on this machine serving the public over plain
 * HTTP), or no parseable origin, is `insecure`.
 */
export type StudioExtensionsTransport = 'secure' | 'insecure';

/**
 * A request as the screen sends it (2026-11-23 user decision: warn, then allow). The screen
 * sends `get_settings` first when it opens and takes `transport` from that reply before it
 * sends any secret. The channel puts `transport` on every reply it writes, its own refusals
 * included. Some replies cannot carry it: a WebUI request the listener refuses before the
 * route (an empty 403 for an origin it does not accept) and an answer the screen lost
 * (`CONNECTION_LOST`). The screen treats a reply without `transport` as `insecure`.
 *
 * On `insecure`, before a request that carries proxy credentials (`set_proxy_credentials`,
 * `proxyCredentials` on install or upgrade, or a proxy address typed with them), the screen warns that they would
 * cross the network unencrypted; if the user goes on, it sends the request with
 * `acknowledgeInsecureTransport: true`. The channel still answers such a request without the
 * flag `INSECURE_TRANSPORT`, as a second line. It removes the flag before the helper sees the
 * request. Using saved credentials sends nothing secret and needs no flag.
 */
export type StudioExtensionsRequest = ExtensionCommand & { acknowledgeInsecureTransport?: true };

/**
 * A reply as the screen receives it: the helper's, or the channel's own refusal, with the
 * channel's `transport` (absent where the channel could not write it; see
 * `StudioExtensionsRequest`).
 */
export type StudioExtensionsReply = (ExtensionReply | { ok: false; code: StudioExtensionsTransportCode }) & {
  transport?: StudioExtensionsTransport;
};

/** A failure with a code the caller can show. Anything else is reported as `INTERNAL`. */
export class ExtensionFailure extends Error {
  constructor(
    readonly code: ExtensionFailureCode,
    readonly detail: string[] = [],
    readonly output?: string,
    readonly gitDiagnostic?: PrivateGitDiagnostic,
    readonly gitStep?: PrivateGitStep
  ) {
    super(detail[0] ?? code);
    this.name = 'ExtensionFailure';
  }
}
