import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkImport } from '../../flow/importCheck.js';
import type { OnlineAccess } from '../../flow/environment.js';
import { privateGitAccess } from '../../flow/online/credentials.js';
import { openSavedCredentials, type ProxyCredentialVault } from '../../flow/online/proxy/credentials.js';
import { startProxyRelay, type ProxyRelay } from '../../flow/online/proxy/relay.js';
import type { StoredSettings } from '../../flow/online/settings.js';
import { indexRequirement, onlineIndex } from '../../flow/online/source.js';
import { nativeHandle, resolveDistribution } from '../../flow/gate.js';
import { canonicalName } from '../../inspect/metadata.js';
import { readSite, type SiteSnapshot } from '../../inspect/site.js';
import { hashFile } from '../../store/artifacts.js';
import { runToExit, type RunResult, type Spawn } from '../../process.js';
import type { Layout } from '../../store/layout.js';
import {
  ExtensionFailure,
  type ExtensionPhase,
  type ExtensionSource,
  type OnlineExtensionSource,
  type ProxyCredentials,
  type TerminalChangeResult,
  type TerminalDistributionChange,
} from '../../types.js';
import { maskText, type Masks } from '../list.js';
import { terminalEnvironment, type TerminalEnvironmentOptions } from './environment.js';
import { converseSelections } from './selections.js';
import { resolveTarget, type TargetOptions, type TerminalTarget } from './target.js';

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

/** The distributions of the CLI itself: never an extension to remove through this path. */
const CLI_DISTRIBUTIONS = new Set(['aelix', 'aelix-coding-agent', 'aelix-ai', 'aelix-agent-core']);

/** What `checkImport` compares an import against: a terminal environment is not bound to the bundle. */
const NO_BUNDLE = { distributions: new Map<string, string>(), topLevel: new Set<string>() };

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
 * Copy the requested wheel and the wheels of its folder into the change's directory and check
 * them as Studio checks an import (ADR 5.9: wheels only, no direct references, an extension,
 * no startup code). Dependencies come from the copies only: the folder may hold source
 * archives, which would run build code.
 *
 * Native records the path it installs from (`extensionSources`) and reads it again when it
 * restores extensions after a reinstall, so the requested wheel is installed from the user's
 * own path, as `aelix extension install <path>` in a terminal would. Its bytes must still be the
 * ones checked.
 */
async function stageWheels(
  source: Extract<ExtensionSource, { kind: 'file' }>,
  directory: string
): Promise<{ wheel: string; links: string }> {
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
  await mkdir(directory);
  for (const [name, file] of sources) {
    // oxlint-disable-next-line no-await-in-loop -- one copy at a time keeps disk use predictable
    if (await isFile(file)) await copyFile(file, path.join(directory, name), constants.COPYFILE_EXCL);
  }
  const files = (await readdir(directory)).toSorted().map((name) => path.join(directory, name));
  const target = path.join(directory, path.basename(requested));
  const check = await checkImport(target, files, NO_BUNDLE);
  if (check.problems.length > 0 || !check.target)
    throw new ExtensionFailure(
      check.problems[0]?.code ?? 'INVALID_WHEEL',
      check.problems.map((problem) => problem.message)
    );
  if ((await hashFile(requested).catch(() => '')) !== (await hashFile(target)))
    throw new ExtensionFailure('INVALID_WHEEL', [`${path.basename(requested)} changed while it was checked`]);
  return { wheel: requested, links: directory };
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

type Prepared = { native: string[]; environment: TerminalEnvironmentOptions; relay?: ProxyRelay };

async function prepareInstall(
  context: TerminalContext,
  request: Extract<TerminalRequest, { action: 'terminal_install' }>,
  work: string
): Promise<Prepared> {
  const { source } = request;
  if (source.kind === 'file') {
    const { wheel, links } = await stageWheels(source, path.join(work, 'wheels'));
    // A file import always runs offline: no index, dependencies from the copied set only (ADR 5.9).
    return {
      native: ['--offline', 'extension', 'install', wheel, '--yes'],
      environment: { work, offlineLinks: links },
    };
  }
  if (source.kind === 'git' && source.subdirectory !== undefined)
    throw new ExtensionFailure('UNSUPPORTED', ['a Git subdirectory cannot be installed into the terminal CLI yet']);
  if (source.kind === 'git' && context.platform === 'win32') throw new ExtensionFailure('UNSUPPORTED_PLATFORM');
  const home = path.join(work, 'home');
  await mkdir(home, { mode: 0o700 });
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
        ? ['extension', 'install', indexTarget(source), '--index-url', onlineIndex(source), '--yes']
        : ['extension', 'install', source.url, '--yes'];
    return { native, environment: { work, online: { indexUrl: onlineIndex(source), home, access } }, relay };
  } catch (error) {
    await relay?.close();
    throw error;
  }
}

/**
 * The failure an installer run ended with, or undefined. `install` exits 0 when done and 3 when
 * the extension installed but its manifest did not bind (it loads by code only); `remove`
 * passes pip's code on, so only 0 is done there (ADR 3.1, 7.2).
 */
function failureOf(run: RunResult, relay: ProxyRelay | undefined, remove: boolean): ExtensionFailure | undefined {
  const what = remove ? 'aelix extension remove' : 'aelix extension install';
  if (run.cancelled) return new ExtensionFailure('CANCELLED', [], run.output);
  if (run.timedOut) return new ExtensionFailure('TIMEOUT', [`${what} took too long`], run.output);
  if (run.code === 0 || (!remove && run.code === 3)) return undefined;
  if (relay?.credentialsRejected())
    return new ExtensionFailure('PROXY_CREDENTIALS_REJECTED', ['the proxy refused the credentials'], run.output);
  return new ExtensionFailure(
    run.code === 2 || run.failedToStart ? 'INSTALLER_NOT_RUN' : 'INSTALLER_FAILED',
    [`${what} ended with exit code ${String(run.code)}`],
    run.output
  );
}

/** Mask what native and its installers printed: credentials in URLs (done while running), the home and the user name. */
function masked(context: TerminalContext, failure: ExtensionFailure): ExtensionFailure {
  const text = (value: string): string => maskText(value, context.masks);
  return new ExtensionFailure(
    failure.code,
    failure.detail.map(text),
    failure.output === undefined ? undefined : text(failure.output)
  );
}

/** Whether the CLI still starts after a change: `aelix extension list`, which loads no extension. */
async function cliStarts(context: TerminalContext, target: TerminalTarget, work: string): Promise<boolean> {
  const run = await runToExit(
    context.spawn,
    {
      command: target.cli,
      args: ['extension', 'list'],
      env: terminalEnvironment(context.base, context.platform, target, { work }),
      cwd: work,
    },
    { timeoutMs: context.timeouts.verifyMs, signal: context.signal }
  );
  return run.code === 0 && !run.cancelled && !run.timedOut;
}

async function installOrRemove(
  context: TerminalContext,
  request: Extract<TerminalRequest, { action: 'terminal_install' | 'terminal_remove' }>,
  target: TerminalTarget,
  work: string
): Promise<TerminalOutcome> {
  const before = await readSite(target.site);
  let prepared: Prepared;
  if (request.action === 'terminal_remove') {
    const resolution = resolveDistribution(before, request.name);
    if (!resolution) throw new ExtensionFailure('NOT_INSTALLED', [`no installed extension provides ${request.name}`]);
    if ('ambiguous' in resolution)
      throw new ExtensionFailure('AMBIGUOUS_NAME', [
        `${request.name} fits more than one extension: ${resolution.ambiguous.join(', ')}`,
      ]);
    if (CLI_DISTRIBUTIONS.has(canonicalName(resolution.distribution)))
      throw new ExtensionFailure('INVALID_INPUT', ['the CLI itself is not an extension to remove']);
    // native compares names loosely and takes the first that fits, so it gets a name only this one has.
    const handle = nativeHandle(before, resolution.distribution);
    if (handle === undefined)
      throw new ExtensionFailure('AMBIGUOUS_NAME', [`native cannot tell ${request.name} from another extension`]);
    prepared = { native: ['extension', 'remove', handle, '--yes'], environment: { work } };
  } else prepared = await prepareInstall(context, request, work);
  context.progress('installing');
  let run: RunResult;
  try {
    run = await runToExit(
      context.spawn,
      {
        command: target.cli,
        args: prepared.native,
        env: terminalEnvironment(context.base, context.platform, target, prepared.environment),
        cwd: work,
      },
      // Git (in pip) prints remote and submodule addresses as written, which can carry a token.
      {
        timeoutMs: context.timeouts.installerMs,
        signal: context.signal,
        redact: true,
        secrets: prepared.relay?.secrets,
      }
    );
  } finally {
    // Nothing after the installer goes online; the relay and its token end here.
    await prepared.relay?.close();
  }
  const failure = failureOf(run, prepared.relay, request.action === 'terminal_remove');
  context.progress('verifying');
  const after = await readSite(target.site);
  const result: TerminalChangeResult = {
    environmentId: target.id,
    ...(run.code === null ? {} : { exitCode: run.code }),
    changes: distributionChanges(before, after),
  };
  // A cancelled or timed-out change may still be writing; nothing more is started then.
  if (!failure || (failure.code !== 'CANCELLED' && failure.code !== 'TIMEOUT'))
    result.cliStarts = await cliStarts(context, target, work);
  return failure ? { result, failure: masked(context, failure) } : { result };
}

/**
 * Change the user's terminal `aelix` (D04 stage 2), in that environment, with its own
 * commands: `extension install|remove … --yes` judged by native's exit codes (ADR 7.1), and
 * control-v1 `selections/list|set` for the state and for turning an extension off or on.
 *
 * Studio owns neither the environment nor native's records: there is no candidate and nothing
 * to roll back to. What changed is read from the environment's files before and after and
 * returned with the outcome, failures included, together with whether the CLI still starts.
 *
 * @throws ExtensionFailure for a change that ran nothing (a target that cannot be used, an
 * import refused, an online install the settings do not allow) or a selection conversation
 * that failed
 */
export async function changeTerminal(context: TerminalContext, request: TerminalRequest): Promise<TerminalOutcome> {
  context.progress('checking');
  const target = await resolveTarget(request.environmentId, context.target);
  const work = await mkdtemp(path.join(os.tmpdir(), 'aelix-studio-terminal-'));
  try {
    if (request.action === 'terminal_install' || request.action === 'terminal_remove')
      return await installOrRemove(context, request, target, work);
    context.progress(request.action === 'terminal_state' ? 'verifying' : 'installing');
    try {
      const { selections } = await converseSelections(
        {
          spawn: context.spawn,
          command: target.cli,
          env: terminalEnvironment(context.base, context.platform, target, { work }),
          cwd: work,
          timeoutMs: context.timeouts.verifyMs,
          signal: context.signal,
        },
        request.action === 'terminal_set_enabled' ? { key: request.key, enabled: request.enabled } : undefined
      );
      const text = (value: string): string => maskText(value, context.masks);
      return {
        result: {
          environmentId: target.id,
          changes: [],
          selections: selections.map((row) => ({
            ...row,
            label: text(row.label),
            identities: row.identities.map(text),
            refusal: row.refusal === null ? null : text(row.refusal),
            problem: row.problem === null ? null : text(row.problem),
          })),
        },
      };
    } catch (error) {
      throw error instanceof ExtensionFailure ? masked(context, error) : error;
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
