import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkImport } from '../../flow/importCheck.js';
import type { OnlineAccess } from '../../flow/environment.js';
import { privateGitAccess } from '../../flow/online/credentials.js';
import { openSavedCredentials, type ProxyCredentialVault } from '../../flow/online/proxy/credentials.js';
import { startProxyRelay, type ProxyRelay } from '../../flow/online/proxy/relay.js';
import type { StoredSettings } from '../../flow/online/settings.js';
import { indexRequirement, installedGitOrigin, onlineIndex } from '../../flow/online/source.js';
import { canonicalName, isEntryName, nativeName } from '../../inspect/metadata.js';
import { readSite, type SiteSnapshot } from '../../inspect/site.js';
import { hashFile } from '../../store/artifacts.js';
import { redactUrlCredentials, runToExit, type RunResult, type Spawn } from '../../process.js';
import { ensureLayout, type Layout } from '../../store/layout.js';
import {
  ExtensionFailure,
  type ExtensionPhase,
  type ExtensionSource,
  type OnlineExtensionSource,
  type ProxyCredentials,
  type TerminalChangeResult,
  type TerminalDistributionChange,
  type TerminalSelection,
  type TerminalUnverified,
} from '../../types.js';
import { maskText, type Masks } from '../list.js';
import { terminalEnvironment, type TerminalEnvironmentOptions } from './environment.js';
import { converseSelections } from './selections.js';
import { assertSameTarget, resolveTarget, type TargetOptions, type TerminalTarget } from './target.js';

export type TerminalRequest =
  | {
      action: 'terminal_install';
      environmentId: string;
      source: ExtensionSource;
      proxyCredentials?: ProxyCredentials;
      /** The proxy the request's credentials were checked against. */
      proxyCredentialsFor?: string;
    }
  | { action: 'terminal_remove'; environmentId: string; name: string }
  | { action: 'terminal_set_enabled'; environmentId: string; key: string; enabled: boolean }
  | { action: 'terminal_state'; environmentId: string };

export type TerminalContext = {
  spawn: Spawn;
  platform: NodeJS.Platform;
  /** The allow-listed base environment (`baseEnvironment`). */
  base: Record<string, string>;
  timeouts: { installerMs: number; verifyMs: number };
  signal?: AbortSignal;
  /** The user's variables private Git may use (`privateGitEnvironment`). */
  user?: Record<string, string>;
  layout: Layout;
  vault: ProxyCredentialVault;
  /** The extension settings, read once when the change starts and used to its end. */
  settings: StoredSettings;
  target: TargetOptions;
  /** What replies hide: the home directory and the user name, as in the listing. */
  masks: Masks;
  progress: (phase: ExtensionPhase) => void;
};

/** What a change did: its result, and the failure when it did not end as asked. */
export type TerminalOutcome = { result: TerminalChangeResult; failure?: ExtensionFailure };

/** The distributions of the CLI itself: never installed, upgraded or removed through this path. */
export const CLI_DISTRIBUTIONS = new Set(['aelix', 'aelix-coding-agent', 'aelix-ai', 'aelix-agent-core']);

/** What `checkImport` compares an import against: a terminal environment is not bound to the bundle. */
const NO_BUNDLE = { distributions: new Map<string, string>(), topLevel: new Set<string>() };

/** Where checked wheel imports are kept for native to restore from (see `keepWheels`). */
export const TERMINAL_IMPORTS = 'terminal-imports';

/** The exit code of `ENTRY_SOURCE` when the CLI module is not the selected environment's. */
export const ELSEWHERE_EXIT = 97;

/**
 * Starts the CLI's console script entry with the environment's own interpreter: what its
 * launcher would do, without the launcher (`resolveTarget`). Arguments: the launcher path (the
 * CLI's `argv[0]`), the entry's module and attribute, the site directory it must come from,
 * then the CLI's arguments. A module imported from anywhere else ends it with `ELSEWHERE_EXIT`
 * before the CLI runs.
 */
const ENTRY_SOURCE = `
import os, sys
from importlib import import_module
launcher, module, attribute, site = sys.argv[1:5]
sys.argv = [launcher, *sys.argv[5:]]
target = import_module(module)
origin = os.path.realpath(getattr(target, "__file__", None) or "")
if os.path.commonpath([origin, os.path.realpath(site)]) != os.path.realpath(site):
    print("aelix-studio: the CLI module is not the selected environment's", file=sys.stderr)
    sys.exit(${ELSEWHERE_EXIT})
for part in attribute.split("."):
    target = getattr(target, part)
sys.exit(target())
`;

/**
 * Asks the interpreter, before anything of the environment runs, which environment it is: it
 * runs with `-S`, so no `site`, no `.pth` file and no `sitecustomize` of the environment run.
 * Without `site` Python leaves `sys.prefix` at the base installation, so the environment is
 * derived from the interpreter's own path, the site directories are those `sysconfig` gives for
 * it, and `venv` says whether Python found the environment's `pyvenv.cfg` (its base executable
 * is another one).
 */
const PROBE_SOURCE = `
import json, os, sys, sysconfig
base = os.path.dirname(os.path.dirname(os.path.abspath(sys.executable)))
paths = sysconfig.get_paths(vars={"base": base, "platbase": base})
venv = getattr(sys, "_base_executable", sys.executable) != sys.executable
print(json.dumps({"prefix": base, "purelib": paths["purelib"], "platlib": paths["platlib"], "venv": venv}))
`;

/**
 * What native sees as extensions there, with `site` (as the CLI runs): every
 * `aelix.extensions` entry point with its distribution and where that distribution lives.
 */
const VIEW_SOURCE = `
import json, os
from importlib import metadata
rows = []
for dist in metadata.distributions():
    for entry in dist.entry_points:
        if entry.group == "aelix.extensions":
            rows.append({"name": entry.name, "distribution": dist.metadata.get("Name") or "", "location": os.path.realpath(str(dist.locate_file("")))})
print(json.dumps(rows))
`;

/** The interpreter's arguments that start the CLI with `args` (`-B`: `-I` ignores `PYTHONDONTWRITEBYTECODE`). */
export function cliArguments(target: TerminalTarget, args: string[]): string[] {
  return [
    '-I',
    '-B',
    '-c',
    ENTRY_SOURCE,
    target.cli,
    target.entry.module,
    target.entry.attribute,
    target.site,
    ...args,
  ];
}

/** The failure for a run that found the CLI module outside the selected environment. */
const elsewhere = (): ExtensionFailure =>
  new ExtensionFailure('TERMINAL_ENVIRONMENT_UNAVAILABLE', ["the CLI module is not the selected environment's"]);

/** Free text of a reply: URL credentials masked first, then the home directory and the user name. */
const scrubber =
  (masks: Masks) =>
  (text: string): string =>
    maskText(redactUrlCredentials(text), masks);

/** Distributions added, removed or changed between two reads of the environment, by name. */
export function distributionChanges(before: SiteSnapshot, after: SiteSnapshot): TerminalDistributionChange[] {
  const names = new Set([...before.distributions.keys(), ...after.distributions.keys()]);
  const changes: TerminalDistributionChange[] = [];
  for (const name of [...names].toSorted()) {
    const was = before.distributions.get(name);
    const now = after.distributions.get(name);
    if (was?.version === now?.version && was?.recordSha256 === now?.recordSha256) continue;
    changes.push({ name, before: was?.version ?? null, after: now?.version ?? null });
  }
  return changes;
}

/** Native's install target for a name: the requirement as entered (see `nativeIndexTarget` of Studio installs). */
function indexTarget(source: Extract<OnlineExtensionSource, { kind: 'index' }>): string {
  const { name, specifier } = indexRequirement(source);
  const target = name + specifier;
  // Native recognizes a trailing .git as a repository, even in a version label.
  return target.toLowerCase().endsWith('.git') ? `${name}(${specifier})` : target;
}

/**
 * Check, before anything changes, that the interpreter that will run is the selected
 * environment's: its prefix is that environment and the site directory read is one of its own.
 *
 * @throws ExtensionFailure `TERMINAL_ENVIRONMENT_UNAVAILABLE`, `CANCELLED`, `TIMEOUT`
 */
async function bindTarget(context: TerminalContext, target: TerminalTarget, work: string): Promise<void> {
  const run = await runToExit(
    context.spawn,
    {
      command: target.interpreter,
      args: ['-I', '-S', '-B', '-c', PROBE_SOURCE],
      env: terminalEnvironment(context.base, context.platform, target, { work }),
      cwd: work,
    },
    { timeoutMs: context.timeouts.verifyMs, signal: context.signal }
  );
  if (run.cancelled) throw new ExtensionFailure('CANCELLED');
  if (run.timedOut) throw new ExtensionFailure('TIMEOUT', ["the environment's interpreter took too long to start"]);
  let paths: { prefix?: unknown; purelib?: unknown; platlib?: unknown; venv?: unknown } | undefined;
  try {
    const line = run.stdout.trim().split('\n').at(-1) ?? '';
    paths = JSON.parse(line) as typeof paths;
  } catch {
    paths = undefined;
  }
  const real = async (value: unknown): Promise<string | undefined> =>
    typeof value === 'string' ? realpath(value).catch((): undefined => undefined) : undefined;
  const [prefix, purelib, platlib] = await Promise.all([
    real(paths?.prefix),
    real(paths?.purelib),
    real(paths?.platlib),
  ]);
  const same = (one: string | undefined, other: string): boolean =>
    one !== undefined && (context.platform === 'win32' ? one.toLowerCase() === other.toLowerCase() : one === other);
  if (
    run.code !== 0 ||
    paths?.venv !== true ||
    !same(prefix, target.root) ||
    !(same(purelib, target.site) || same(platlib, target.site))
  )
    throw new ExtensionFailure('TERMINAL_ENVIRONMENT_UNAVAILABLE', [
      "the environment's interpreter does not run that environment",
    ]);
}

/**
 * Keep a checked wheel set where native can install it from and find it again: native records
 * the path it installs from (`extensionSources`) and reads it when it restores extensions after
 * a reinstall. The set is copied from the user's files into the change's directory and checked
 * there as Studio checks an import (ADR 5.9: wheels only, no direct references, an extension,
 * no startup code); only then is it moved, as it is, into `<state>/terminal-imports/<sha256>`,
 * named by the hashes of its files. The installer reads only that directory, never the user's
 * files. A set native records stays (it is the source native restores from); one this change
 * made that nothing installed from and native does not name is released (`releaseKept`).
 *
 * @throws ExtensionFailure an import refusal, or `INVALID_INPUT` for the CLI's own distributions
 */
async function keepWheels(
  context: TerminalContext,
  source: Extract<ExtensionSource, { kind: 'file' }>,
  work: string
): Promise<{ wheel: string; links: string; distribution: string; created?: string }> {
  const requested = path.resolve(source.path);
  const refuse = (reason: string): never => {
    throw new ExtensionFailure('NOT_A_WHEEL', [`${path.basename(requested)}: ${reason}`]);
  };
  if (!requested.toLowerCase().endsWith('.whl')) refuse('not a wheel (a source archive would have to be built)');
  const isFile = async (file: string): Promise<boolean> =>
    (await stat(file).catch((): undefined => undefined))?.isFile() === true;
  if (!(await isFile(requested))) refuse('no such file');
  const sources = new Map([[path.basename(requested), requested]]);
  if (source.folder !== undefined) {
    const folder = path.resolve(source.folder);
    const names = await readdir(folder).catch(() => {
      throw new ExtensionFailure('INVALID_INPUT', ['the folder cannot be read']);
    });
    for (const name of names.filter((entry) => entry.toLowerCase().endsWith('.whl')).toSorted())
      if (!sources.has(name)) sources.set(name, path.join(folder, name));
  }
  const staged = path.join(work, 'wheels');
  await mkdir(staged);
  for (const [name, file] of sources) {
    // oxlint-disable-next-line no-await-in-loop -- one copy at a time keeps disk use predictable
    if (await isFile(file)) await copyFile(file, path.join(staged, name), constants.COPYFILE_EXCL);
  }
  const files = (await readdir(staged)).toSorted();
  const target = path.join(staged, path.basename(requested));
  const check = await checkImport(
    target,
    files.map((name) => path.join(staged, name)),
    NO_BUNDLE
  );
  if (check.problems.length > 0 || !check.target)
    throw new ExtensionFailure(
      check.problems[0]?.code ?? 'INVALID_WHEEL',
      check.problems.map((problem) => problem.message)
    );
  if (CLI_DISTRIBUTIONS.has(check.target.name))
    throw new ExtensionFailure('INVALID_INPUT', ['the CLI itself is not installed or changed through this path']);
  const digest = createHash('sha256');
  for (const name of files) {
    // oxlint-disable-next-line no-await-in-loop -- in name order, for one digest of the set
    digest.update(`${name}\0${await hashFile(path.join(staged, name))}\n`);
  }
  await ensureLayout(context.layout);
  const imports = path.join(context.layout.root, TERMINAL_IMPORTS);
  await mkdir(imports, { mode: 0o700 }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  });
  const entry = await lstat(imports);
  if (entry.isSymbolicLink() || !entry.isDirectory() || (await realpath(imports)) !== imports)
    throw new ExtensionFailure('UNSAFE_ROOT', [
      "the terminal imports directory is not a directory of the helper's own",
    ]);
  const kept = path.join(imports, digest.digest('hex'));
  const moving = path.join(imports, `.staging-${randomBytes(6).toString('hex')}`);
  let created = false;
  try {
    await rename(staged, moving).catch(async () => {
      // Another file system: copy, then move within the imports directory.
      await mkdir(moving);
      for (const name of files) {
        // oxlint-disable-next-line no-await-in-loop -- one copy at a time
        await copyFile(path.join(staged, name), path.join(moving, name), constants.COPYFILE_EXCL);
      }
    });
    try {
      await rename(moving, kept);
      created = true;
    } catch (error) {
      // The same set kept before: its name is the digest of its content. Check that it still is.
      const existing = (await readdir(kept).catch(() => [] as string[])).toSorted();
      const again = createHash('sha256');
      for (const name of existing) {
        // oxlint-disable-next-line no-await-in-loop -- in name order
        again.update(`${name}\0${await hashFile(path.join(kept, name))}\n`);
      }
      if (existing.join('\n') !== files.join('\n') || again.digest('hex') !== path.basename(kept)) throw error;
    }
  } finally {
    // A staging copy is never referenced: it goes whatever happened.
    await rm(moving, { recursive: true, force: true }).catch(() => {});
  }
  return {
    wheel: path.join(kept, path.basename(requested)),
    links: kept,
    distribution: check.target.name,
    ...(created ? { created: kept } : {}),
  };
}

/**
 * After a change that did not install: drop a kept wheel set this change made, unless native's
 * records of that CLI name it (an earlier change may have kept the same set). A set native
 * records is the source it restores from, and stays.
 */
async function releaseKept(target: TerminalTarget, kept: string): Promise<boolean> {
  const records = await readFile(path.join(target.agentDirectory, 'settings.json'), 'utf8').catch((error: unknown) =>
    (error as NodeJS.ErrnoException).code === 'ENOENT' ? '' : undefined
  );
  // Settings that cannot be read may name it: keep it.
  if (records === undefined || records.includes(path.basename(kept))) return false;
  await rm(kept, { recursive: true, force: true });
  return true;
}

/** The proxy an online install uses and, when it asks for them, the credentials (the request's, else saved ones). */
async function installProxy(
  context: TerminalContext,
  request: Extract<TerminalRequest, { action: 'terminal_install' }>
): Promise<{ proxy: string; credentials?: ProxyCredentials } | undefined> {
  const { proxy, proxyAuthentication } = context.settings.settings;
  if (request.proxyCredentials && request.proxyCredentialsFor !== proxy)
    throw new ExtensionFailure('PROXY_CHANGED', ['the proxy changed after the request was checked']);
  if (proxy === null) return undefined;
  const credentials =
    request.proxyCredentials ??
    (proxyAuthentication
      ? await openSavedCredentials(context.layout, context.vault, proxy, context.settings.credentialId)
      : undefined);
  if (proxyAuthentication && !credentials) throw new ExtensionFailure('PROXY_CREDENTIALS_REQUIRED');
  return credentials ? { proxy, credentials } : { proxy };
}

/**
 * Pins of the CLI's own distributions at the exact versions installed (`===`, so not even a
 * local build of the same version matches), so that no install changes the CLI: pip and uv
 * fail before they change anything. Written into the change's directory.
 */
async function cliConstraints(before: SiteSnapshot, work: string): Promise<string> {
  const pins = [...before.distributions.values()]
    .filter((distribution) => CLI_DISTRIBUTIONS.has(distribution.name))
    .map((distribution) => `${distribution.name}===${distribution.version}\n`);
  const file = path.join(work, 'cli-constraints.txt');
  await writeFile(file, pins.join(''), { mode: 0o600 });
  return file;
}

type Prepared = {
  native: string[];
  environment: TerminalEnvironmentOptions;
  relay?: ProxyRelay;
  /** Literal secrets the installer's output is masked for: the relay's, and private Git's. */
  secrets?: string[];
  /** The distribution the install must leave providing an extension, when it is known before. */
  expected?: string;
  /** A Git source: the result must be the one distribution its provenance names. */
  git?: Extract<OnlineExtensionSource, { kind: 'git' }>;
  /** A kept wheel set this change made, released when nothing came to name it. */
  kept?: string;
};

/**
 * What of the user's private Git configuration could appear in the installer's output, to be
 * masked there: every word of each `credential.*` value long enough to hold a secret (a helper
 * command may carry one). The values themselves are the user's opt-in (ADR 5.10): they reach
 * the installer's environment as `GIT_CONFIG_*`, never its command line.
 */
function privateGitSecrets(access: OnlineAccess): string[] {
  return (access.privateGit?.credentials ?? []).flatMap(([, value]) =>
    value.split(/\s+/).filter((word) => word.length >= 6)
  );
}

async function prepareInstall(
  context: TerminalContext,
  request: Extract<TerminalRequest, { action: 'terminal_install' }>,
  work: string,
  constraints: string
): Promise<Prepared> {
  const { source } = request;
  if (source.kind === 'file') {
    const { wheel, links, distribution, created } = await keepWheels(context, source, work);
    // A file import runs offline (ADR 5.9): no index, dependencies from the kept set only, a
    // dead proxy. Native's own `--offline` is not given: with it native hands the installer
    // the indexes this CLI registered, credentials and all, on its command line.
    return {
      native: ['extension', 'install', wheel, '--yes'],
      environment: { work, offlineLinks: links, constraints },
      expected: distribution,
      ...(created ? { kept: created } : {}),
    };
  }
  if (source.kind === 'git' && source.subdirectory !== undefined)
    throw new ExtensionFailure('UNSUPPORTED', ['a Git subdirectory cannot be installed into the terminal CLI yet']);
  if (source.kind === 'git' && context.platform === 'win32') throw new ExtensionFailure('UNSUPPORTED_PLATFORM');
  const requirement = source.kind === 'index' ? indexRequirement(source) : undefined;
  if (requirement && CLI_DISTRIBUTIONS.has(canonicalName(requirement.name)))
    throw new ExtensionFailure('INVALID_INPUT', ['the CLI itself is not installed or changed through this path']);
  const home = path.join(work, 'home');
  await mkdir(home, { mode: 0o700 });
  // Index and repository addresses carry no password or token: requests refuse them
  // (`parseOnlineSource`; an SSH user name alone is kept), so nothing secret reaches the
  // command line or native's records.
  const indexUrl = onlineIndex(source);
  const upstream = await installProxy(context, request);
  // The installers never get the credentials: they get the relay, which signs in for them.
  const relay = upstream?.credentials ? await startProxyRelay(upstream.proxy, upstream.credentials) : undefined;
  try {
    const access: OnlineAccess = {};
    const proxy = relay?.url ?? upstream?.proxy;
    if (proxy !== undefined) access.proxy = proxy;
    if (source.kind === 'git' && context.settings.settings.privateGit)
      access.privateGit = await privateGitAccess(context, home, context.timeouts.verifyMs);
    const native =
      source.kind === 'index'
        ? ['extension', 'install', indexTarget(source), '--index-url', indexUrl, '--yes']
        : ['extension', 'install', source.url, '--yes'];
    return {
      native,
      environment: { work, online: { indexUrl, home, access }, constraints },
      relay,
      secrets: [...(relay?.secrets ?? []), ...privateGitSecrets(access)],
      ...(requirement ? { expected: canonicalName(requirement.name) } : {}),
      ...(source.kind === 'git' ? { git: source } : {}),
    };
  } catch (error) {
    await relay?.close();
    throw error;
  }
}

/**
 * The failure an installer run ended with, or undefined. `install` exits 0 when done and 3 when
 * the distribution installed but native did not bind its manifest or refused to load it;
 * `remove` passes pip's code on, so only 0 is done there (ADR 3.1, 7.2).
 */
function failureOf(run: RunResult, relay: ProxyRelay | undefined, remove: boolean): ExtensionFailure | undefined {
  const what = remove ? 'aelix extension remove' : 'aelix extension install';
  if (run.cancelled) return new ExtensionFailure('CANCELLED', [], run.output);
  if (run.timedOut) return new ExtensionFailure('TIMEOUT', [`${what} took too long`], run.output);
  if (run.code === ELSEWHERE_EXIT) return elsewhere();
  if (run.code === 0 || (!remove && run.code === 3)) return undefined;
  if (relay?.credentialsRejected())
    return new ExtensionFailure('PROXY_CREDENTIALS_REJECTED', ['the proxy refused the credentials'], run.output);
  return new ExtensionFailure(
    run.code === 2 || run.failedToStart ? 'INSTALLER_NOT_RUN' : 'INSTALLER_FAILED',
    [`${what} ended with exit code ${String(run.code)}`],
    run.output
  );
}

/** A failure with its texts scrubbed for a reply. */
function scrubbed(context: TerminalContext, failure: ExtensionFailure): ExtensionFailure {
  const text = scrubber(context.masks);
  return new ExtensionFailure(
    failure.code,
    failure.detail.map(text),
    failure.output === undefined ? undefined : text(failure.output)
  );
}

/**
 * Whether the CLI still starts after a change: `aelix extension list`, which loads no
 * extension, in the change's own environment (offline for an import). Undefined when that was
 * not found out: the check was stopped or ran out of time.
 */
async function cliStarts(
  context: TerminalContext,
  target: TerminalTarget,
  environment: TerminalEnvironmentOptions
): Promise<boolean | undefined> {
  if (context.signal?.aborted) return undefined;
  // An environment replaced since is not the one to judge.
  if (
    !(await assertSameTarget(target).then(
      () => true,
      () => false
    ))
  )
    return undefined;
  const run = await runToExit(
    context.spawn,
    {
      command: target.interpreter,
      args: cliArguments(target, ['extension', 'list']),
      env: terminalEnvironment(context.base, context.platform, target, environment),
      cwd: environment.work,
    },
    { timeoutMs: context.timeouts.verifyMs, signal: context.signal }
  );
  if (run.cancelled || run.timedOut) return undefined;
  return run.code === 0;
}

/**
 * Every extension native would see there, asked of the interpreter with `site` as the CLI runs.
 * A removal is judged against this, so an extension from outside the environment's site (a
 * `.pth` path, system site packages) that the file listing cannot see is not missed.
 *
 * @throws ExtensionFailure `AMBIGUOUS_NAME` when native sees anything outside the environment's
 * site or anything the listing did not read the same way
 */
async function nativeView(context: TerminalContext, target: TerminalTarget, work: string): Promise<void> {
  const run = await runToExit(
    context.spawn,
    {
      command: target.interpreter,
      args: ['-I', '-B', '-c', VIEW_SOURCE],
      env: terminalEnvironment(context.base, context.platform, target, { work }),
      cwd: work,
    },
    { timeoutMs: context.timeouts.verifyMs, signal: context.signal }
  );
  if (run.cancelled) throw new ExtensionFailure('CANCELLED');
  if (run.timedOut) throw new ExtensionFailure('TIMEOUT', ['the environment took too long to answer']);
  let rows: { name?: unknown; distribution?: unknown; location?: unknown }[] | undefined;
  try {
    const parsed = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as unknown;
    rows = Array.isArray(parsed) ? (parsed as typeof rows) : undefined;
  } catch {
    rows = undefined;
  }
  const site = target.site;
  const inside = (location: unknown): boolean =>
    typeof location === 'string' &&
    (context.platform === 'win32' ? location.toLowerCase() === site.toLowerCase() : location === site);
  const key = (name: unknown, distribution: unknown): string =>
    `${String(name)}\0${canonicalName(String(distribution))}`;
  const seen = new Set((rows ?? []).map((row) => key(row.name, row.distribution)));
  const listed = new Set(target.extensions.map((row) => key(row.name, row.distribution)));
  if (
    run.code !== 0 ||
    !rows ||
    !rows.every((row) => inside(row.location)) ||
    seen.size !== listed.size ||
    [...seen].some((entry) => !listed.has(entry))
  )
    throw new ExtensionFailure('AMBIGUOUS_NAME', [
      'aelix there sees extensions the listing did not read the same way: the removal is not safe',
    ]);
}

/**
 * The name to hand to `aelix extension remove`: one native resolves to the chosen distribution
 * whatever order it lists extensions in, judged against every extension row the listing read
 * in that environment (duplicates and `.egg-info` included), and the distribution it means.
 *
 * @throws ExtensionFailure `NOT_INSTALLED`, `AMBIGUOUS_NAME`, `INVALID_INPUT` for the CLI's own
 * distributions
 */
function removalHandle(
  target: TerminalTarget,
  before: SiteSnapshot,
  name: string
): { handle: string; distribution: string } {
  const rows = target.extensions.map((row) => ({ ...row, distribution: canonicalName(row.distribution) }));
  const wanted = nativeName(name);
  const exact = rows.filter((row) => row.name === name);
  const fits = exact.length > 0 ? exact : rows.filter((row) => nativeName(row.name) === wanted);
  const byDistribution = fits.length > 0 ? fits : rows.filter((row) => nativeName(row.distribution) === wanted);
  const owners = new Set(byDistribution.map((row) => row.distribution));
  if (owners.size === 0) throw new ExtensionFailure('NOT_INSTALLED', [`no installed extension provides ${name}`]);
  if (owners.size > 1)
    throw new ExtensionFailure('AMBIGUOUS_NAME', [`${name} fits more than one extension: ${[...owners].join(', ')}`]);
  const [distribution] = owners;
  if (CLI_DISTRIBUTIONS.has(distribution))
    throw new ExtensionFailure('INVALID_INPUT', ['the CLI itself is not an extension to remove']);
  // Two copies of one distribution, or one the change's own read does not see the same way:
  // which one native would take cannot be told.
  const copies = rows.filter((row) => row.distribution === distribution);
  if (
    new Set(copies.map((row) => row.version)).size > 1 ||
    before.distributions.get(distribution)?.version !== copies[0]?.version
  )
    throw new ExtensionFailure('AMBIGUOUS_NAME', [`${distribution} cannot be told apart from another copy there`]);
  // Native takes the first entry name that fits, then the first distribution name: a name that
  // only this distribution's rows fit, whatever their order.
  const only = (candidate: string): boolean =>
    isEntryName(candidate) &&
    rows
      .filter(
        (row) =>
          nativeName(row.name) === nativeName(candidate) || nativeName(row.distribution) === nativeName(candidate)
      )
      .every((row) => row.distribution === distribution);
  const handle = [...new Set(copies.map((row) => row.name)), distribution].find(only);
  if (handle === undefined)
    throw new ExtensionFailure('AMBIGUOUS_NAME', [`native cannot tell ${name} from another extension`]);
  return { handle, distribution };
}

/** Whether `distribution` provides an extension in `site`. */
const providesExtension = (site: SiteSnapshot, distribution: string): boolean =>
  [...site.extensions.values()].some((extension) => canonicalName(extension.distribution) === distribution);

/** Whether `pyvenv.cfg` lets the environment see the system site packages too. */
async function includesSystemSite(target: TerminalTarget): Promise<boolean> {
  const text = await readFile(path.join(target.root, 'pyvenv.cfg'), 'utf8').catch(() => '');
  return /^\s*include-system-site-packages\s*=\s*true\s*$/im.test(text);
}

/** What a finished installer left that it must not have, or what was asked and is missing. */
async function requestProblem(
  request: Extract<TerminalRequest, { action: 'terminal_install' | 'terminal_remove' }>,
  prepared: Prepared,
  target: TerminalTarget,
  before: SiteSnapshot,
  after: SiteSnapshot,
  changes: TerminalDistributionChange[],
  removed: string | undefined
): Promise<ExtensionFailure | undefined> {
  const cliChanged = changes.filter((change) => CLI_DISTRIBUTIONS.has(change.name));
  if (cliChanged.length > 0)
    return new ExtensionFailure('REQUEST_MISMATCH', [
      `the CLI's own packages changed: ${cliChanged.map((change) => change.name).join(', ')}`,
    ]);
  if (request.action === 'terminal_remove')
    return removed !== undefined && after.distributions.has(removed)
      ? new ExtensionFailure('REQUEST_MISMATCH', [`${removed} is still installed`])
      : undefined;
  // Exit 0 says the installer ran, not that it installed what was asked: native answers 0 too
  // when pip installed something it cannot tell as an extension.
  if (prepared.git) {
    try {
      // The one changed extension distribution whose PEP 610 provenance is the requested
      // repository and ref (1b's rule), never a dependency that brought an extension along.
      await installedGitOrigin(prepared.git, target.site, before, after);
      return undefined;
    } catch (error) {
      if (error instanceof ExtensionFailure) return error;
      throw error;
    }
  }
  return prepared.expected && providesExtension(after, prepared.expected)
    ? undefined
    : new ExtensionFailure('REQUEST_MISMATCH', ['the install left no extension of what was asked']);
}

async function installOrRemove(
  context: TerminalContext,
  request: Extract<TerminalRequest, { action: 'terminal_install' | 'terminal_remove' }>,
  target: TerminalTarget,
  work: string
): Promise<TerminalOutcome> {
  const before = await readSite(target.site);
  const unverified = new Set<TerminalUnverified>();
  if (before.problems.length > 0) unverified.add('METADATA_PROBLEMS');
  let prepared: Prepared;
  let removed: string | undefined;
  if (request.action === 'terminal_remove') {
    // Which one native would remove cannot be told from a list that is not whole, nor where
    // native also sees the system site packages.
    if (!target.complete || before.problems.length > 0 || (await includesSystemSite(target)))
      throw new ExtensionFailure('AMBIGUOUS_NAME', ['the extensions there could not all be read unambiguously']);
    const { handle, distribution } = removalHandle(target, before, request.name);
    await nativeView(context, target, work);
    removed = distribution;
    prepared = { native: ['extension', 'remove', handle, '--yes'], environment: { work } };
  } else prepared = await prepareInstall(context, request, work, await cliConstraints(before, work));
  context.progress('installing');
  let run: RunResult;
  try {
    await assertSameTarget(target);
    run = await runToExit(
      context.spawn,
      {
        command: target.interpreter,
        args: cliArguments(target, prepared.native),
        env: terminalEnvironment(context.base, context.platform, target, prepared.environment),
        cwd: work,
      },
      // Git (in pip) prints remote and submodule addresses as written, which can carry a token.
      {
        timeoutMs: context.timeouts.installerMs,
        signal: context.signal,
        redact: true,
        secrets: prepared.secrets,
        mask: (text) => maskText(text, context.masks),
      }
    );
  } finally {
    // Nothing after the installer goes online; the relay and its token end here.
    await prepared.relay?.close();
  }
  if (run.code === ELSEWHERE_EXIT) throw elsewhere();
  let failure = failureOf(run, prepared.relay, request.action === 'terminal_remove');
  context.progress('verifying');
  let changes: TerminalDistributionChange[] = [];
  let after: SiteSnapshot | undefined;
  try {
    after = await readSite(target.site);
    changes = distributionChanges(before, after);
    if (after.problems.length > 0) unverified.add('METADATA_PROBLEMS');
  } catch {
    unverified.add('AFTER_UNREADABLE');
  }
  if (!failure && after) failure = await requestProblem(request, prepared, target, before, after, changes, removed);
  // A startup file the change brought (a dependency's `.pth`, `sitecustomize`) would run with
  // the next start of the CLI: Studio does not start it.
  const startup = after ? after.startup.filter((entry) => !before.startup.includes(entry)) : [];
  if (startup.length > 0 && (!failure || failure.code === 'REQUEST_MISMATCH'))
    failure = new ExtensionFailure('STARTUP_CODE', [`the change installed startup code: ${startup.join(', ')}`]);
  const result: TerminalChangeResult = {
    environmentId: target.id,
    ...(run.code === null ? {} : { exitCode: run.code }),
    changes,
  };
  // What a stopped installer started may still run: nothing more is started then.
  if (run.groupRemained) unverified.add('PROCESSES_REMAINING');
  const stopped = failure?.code === 'CANCELLED' || failure?.code === 'TIMEOUT';
  const starts =
    stopped || startup.length > 0 || run.groupRemained
      ? undefined
      : await cliStarts(context, target, prepared.environment);
  if (starts === undefined) unverified.add('HEALTH_NOT_CHECKED');
  else result.cliStarts = starts;
  // A kept wheel set nothing installed from is released, unless native's records name it.
  if (prepared.kept && (failure || !after) && !(await releaseKept(target, prepared.kept).catch(() => false)))
    unverified.add('CLEANUP_FAILED');
  if (unverified.size > 0) result.unverified = [...unverified];
  return failure ? { result, failure } : { result };
}

/** A result's free text scrubbed for a reply (see `scrubber`). */
function scrubResult(result: TerminalChangeResult, masks: Masks): TerminalChangeResult {
  const text = scrubber(masks);
  const row = (selection: TerminalSelection): TerminalSelection => ({
    key: selection.key,
    label: text(selection.label),
    identities: selection.identities.map(text),
    on: selection.on,
    inForce: selection.inForce,
    refusal: selection.refusal === null ? null : text(selection.refusal),
    problem: selection.problem === null ? null : text(selection.problem),
  });
  return {
    ...result,
    changes: result.changes.map((change) => ({
      name: text(change.name),
      before: change.before === null ? null : text(change.before),
      after: change.after === null ? null : text(change.after),
    })),
    ...(result.selections ? { selections: result.selections.map(row) } : {}),
    ...(result.selectionSave
      ? { selectionSave: { ...result.selectionSave, mismatches: result.selectionSave.mismatches.map(text) } }
      : {}),
  };
}

async function selection(
  context: TerminalContext,
  request: Extract<TerminalRequest, { action: 'terminal_set_enabled' | 'terminal_state' }>,
  target: TerminalTarget,
  work: string
): Promise<TerminalOutcome> {
  context.progress(request.action === 'terminal_state' ? 'verifying' : 'installing');
  await assertSameTarget(target);
  const outcome = await converseSelections(
    {
      spawn: context.spawn,
      command: target.interpreter,
      args: cliArguments(target, []),
      env: terminalEnvironment(context.base, context.platform, target, { work }),
      cwd: work,
      timeoutMs: context.timeouts.verifyMs,
      signal: context.signal,
      mask: (text) => maskText(text, context.masks),
    },
    request.action === 'terminal_set_enabled' ? { key: request.key, enabled: request.enabled } : undefined
  );
  if (outcome.result.code === ELSEWHERE_EXIT) throw elsewhere();
  // Nothing was asked to change, or nothing was sent: no result beyond the failure.
  if (outcome.failure && !outcome.save) throw outcome.failure;
  const unverified: TerminalUnverified[] = [];
  if (outcome.result.groupRemained) unverified.push('PROCESSES_REMAINING');
  // A conversation that ended with an error exit after answering: what it said may not hold.
  if (outcome.result.code !== null && outcome.result.code !== 0 && !outcome.result.cancelled)
    unverified.push('ABNORMAL_EXIT');
  const result: TerminalChangeResult = {
    environmentId: target.id,
    changes: [],
    ...(outcome.result.code === null ? {} : { exitCode: outcome.result.code }),
    ...(outcome.selections ? { selections: outcome.selections.map(({ native: _native, ...row }) => row) } : {}),
    ...(outcome.save ? { selectionSave: outcome.save } : {}),
    ...(unverified.length > 0 ? { unverified } : {}),
  };
  return outcome.failure ? { result, failure: outcome.failure } : { result };
}

/**
 * Change the user's terminal `aelix` (D04 stage 2), in that environment, with its own
 * commands: `extension install|remove … --yes` judged by native's exit codes (ADR 7.1), and
 * control-v1 `selections/list|set` for the state and for turning an extension off or on.
 *
 * Studio owns neither the environment nor native's records: there is no candidate and nothing
 * to roll back to. What changed is read from the environment's files before and after and
 * returned with the outcome, failures included, together with whether the CLI still starts and
 * what could not be established (`unverified`). Every free text of the outcome is scrubbed.
 *
 * @throws ExtensionFailure for a change that ran nothing (a target that cannot be used, an
 * import refused, an online install the settings do not allow) or a selection conversation
 * that failed before any change was sent
 */
export async function changeTerminal(context: TerminalContext, request: TerminalRequest): Promise<TerminalOutcome> {
  context.progress('checking');
  try {
    const target = await resolveTarget(request.environmentId, context.target);
    // Any temporary directory works, spaces and all: lists that installers split get URLs.
    const work = await mkdtemp(path.join(os.tmpdir(), 'aelix-studio-terminal-'));
    let outcome: TerminalOutcome | undefined;
    try {
      await bindTarget(context, target, work);
      outcome =
        request.action === 'terminal_install' || request.action === 'terminal_remove'
          ? await installOrRemove(context, request, target, work)
          : await selection(context, request, target, work);
    } finally {
      // Read only after every child of the change has ended (runToExit waits for them).
      const removed = await rm(work, { recursive: true, force: true }).then(
        () => true,
        () => false
      );
      if (!removed && outcome) outcome.result.unverified = [...(outcome.result.unverified ?? []), 'CLEANUP_FAILED'];
    }
    return {
      result: scrubResult(outcome.result, context.masks),
      ...(outcome.failure ? { failure: scrubbed(context, outcome.failure) } : {}),
    };
  } catch (error) {
    throw error instanceof ExtensionFailure ? scrubbed(context, error) : error;
  }
}
