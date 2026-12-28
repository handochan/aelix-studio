import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { managementEnvironment, type OnlineAccess } from '../../flow/environment.js';
import type { RunOptions } from '../../process.js';
import type { TerminalTarget } from './target.js';

/** How long a run's output may stay open past its end (`RunOptions.closeMs`). */
const CLOSE_MS = 3000;

/**
 * How every process of a terminal change ends: with the change, its whole group with it, and
 * what it leaves behind when it ends by itself is not waited for.
 */
export const ending = (signal: AbortSignal | undefined): Pick<RunOptions, 'signal' | 'closeMs' | 'endGroup'> => ({
  signal,
  closeMs: CLOSE_MS,
  endGroup: true,
});

export type TerminalEnvironmentOptions = {
  /**
   * Have pip replace the one distribution it is given, by another wheel of the same version
   * too, and touch no other. uv replaces it by itself.
   */
  replace?: boolean;
  /** The change's own directory: the uv cache and, for online installs, temporary files. */
  work: string;
  /** For a file import: the directory of the checked wheel set, the only place an installer may look. */
  offlineLinks?: string;
  /** For a name or Git install: Studio's index, a private home and what the user's settings give. */
  online?: { indexUrl: string; home: string; access?: OnlineAccess };
  /**
   * A constraints file that holds the CLI's own distributions at their installed versions, so
   * that no install changes the CLI itself (it fails instead).
   */
  constraints?: string;
};

/**
 * A `file://` address that no list splits: pip splits on spaces (encoded in a URL) and uv on
 * commas, so commas are encoded too.
 */
export const listSafeFileUrl = (target: string): string => pathToFileURL(target).href.replaceAll(',', '%2C');

/**
 * The environment of a run of the user's terminal `aelix` (D04 stage 2).
 *
 * It is the allow-listed management environment of Studio installs (ADR 5.4) without what
 * binds a generation to the bundle (`PYTHONPATH`, the bundle's constraints): the user's pip
 * settings, environment proxies and `PIP_*` stay out, offline imports keep their dead proxy,
 * and online installs get Studio's index, proxy and Git transport rules only.
 *
 * The agent directory is the one that CLI uses itself, so native keeps its install records
 * and its `extensions` list where the terminal reads them.
 *
 * An environment without pip (a uv tool environment) installs with `uv`: native takes the
 * first absolute `uv` on `PATH`, so the one found goes first. uv gets the same rules in its
 * own words: no configuration files, no Python downloads, its cache in the change's directory,
 * the same constraints, and for an import neither index nor network.
 */
export function terminalEnvironment(
  base: Record<string, string>,
  platform: NodeJS.Platform,
  target: TerminalTarget,
  options: TerminalEnvironmentOptions
): Record<string, string> {
  const environment = managementEnvironment(base, platform, {
    agentDirectory: target.agentDirectory,
    ...(options.offlineLinks === undefined ? {} : { offlineLinksUrl: listSafeFileUrl(options.offlineLinks) }),
    ...(options.online === undefined ? {} : { online: { ...options.online, work: options.work } }),
    ...(options.constraints === undefined ? {} : { constraintsUrl: listSafeFileUrl(options.constraints) }),
  });
  if (options.replace) Object.assign(environment, { PIP_FORCE_REINSTALL: '1', PIP_NO_DEPS: '1' });
  if (target.hasPip || !target.uv) return environment;
  const separator = platform === 'win32' ? ';' : ':';
  const pathName = Object.keys(environment).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  const directory = (platform === 'win32' ? path.win32 : path.posix).dirname(target.uv);
  const rest = (environment[pathName] ?? '').split(separator).filter((entry) => entry !== '');
  environment[pathName] = [directory, ...rest].join(separator);
  Object.assign(environment, {
    UV_NO_CONFIG: '1',
    UV_PYTHON_DOWNLOADS: 'never',
    UV_CACHE_DIR: path.join(options.work, 'uv-cache'),
    UV_KEYRING_PROVIDER: 'disabled',
    UV_NO_PROGRESS: '1',
  });
  // uv splits `UV_CONSTRAINT` on spaces: a file URL keeps a path with spaces whole.
  if (options.constraints !== undefined) environment.UV_CONSTRAINT = listSafeFileUrl(options.constraints);
  if (options.offlineLinks !== undefined)
    Object.assign(environment, {
      UV_OFFLINE: '1',
      UV_NO_INDEX: '1',
      UV_FIND_LINKS: listSafeFileUrl(options.offlineLinks),
    });
  if (options.online) environment.UV_INDEX_URL = options.online.indexUrl;
  return environment;
}
