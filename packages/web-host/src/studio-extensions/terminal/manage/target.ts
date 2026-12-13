import { access, constants, lstat, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExtensionFailure } from '../../types.js';
import { isWithin } from '../files.js';
import { knownEnvironment, listTerminalCli, type TerminalListingOptions } from '../list.js';
import { searchLocations } from '../locations.js';

/** A terminal CLI environment a change may run in, with its real paths. */
export type TerminalTarget = {
  id: string;
  /** The environment directory, as its real path. */
  root: string;
  /** The environment's own `aelix`: `bin/aelix`, or `Scripts\aelix.exe` on Windows. */
  cli: string;
  /** The `site-packages` directory that holds the CLI. */
  site: string;
  /** The agent directory that CLI uses (`AELIX_CODING_AGENT_DIR`, or `~/.aelix/agent`). */
  agentDirectory: string;
  /** pip can be imported there; otherwise native installs with `uv` (`uv`). */
  hasPip: boolean;
  /** An absolute `uv` for native to find when the environment has no pip (uv tool environments). */
  uv?: string;
};

export type TargetOptions = {
  listing?: TerminalListingOptions;
  /**
   * Directories of Studio's own: the bundled runtime and the helper's state. An environment
   * inside one of them, or holding one, is never a target.
   */
  owned: string[];
};

const ID = /^[0-9a-f]{32}$/;
const unavailable = (reason: string): ExtensionFailure =>
  new ExtensionFailure('TERMINAL_ENVIRONMENT_UNAVAILABLE', [reason]);

const realOrSame = async (target: string): Promise<string> => realpath(target).catch(() => target);

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The site directory of `root` that holds the CLI's distribution, as a real path inside `root`. */
async function cliSite(root: string, platform: NodeJS.Platform): Promise<string | undefined> {
  const candidates: string[] = [];
  if (platform === 'win32') candidates.push(path.join(root, 'Lib', 'site-packages'));
  else {
    const lib = path.join(root, 'lib');
    const names = await readdir(lib).catch(() => [] as string[]);
    for (const name of names.toSorted())
      if (/^python\d+\.\d+t?$/.test(name)) candidates.push(path.join(lib, name, 'site-packages'));
  }
  for (const candidate of candidates) {
    // oxlint-disable-next-line no-await-in-loop -- the first site that holds the CLI
    const real = await realpath(candidate).catch((): undefined => undefined);
    if (!real || !isWithin(real, root, platform)) continue;
    // oxlint-disable-next-line no-await-in-loop -- as above
    const names = await readdir(real).catch(() => [] as string[]);
    if (names.some((name) => /^aelix(?:[-_]coding[-_]agent)?-[^-]+\.dist-info$/i.test(name))) return real;
  }
  return undefined;
}

/**
 * An absolute `uv` executable, for an environment without pip: native then installs with the
 * first `uv` on `PATH` and takes only an absolute one. Studio does not know the user's shell
 * PATH, so it looks in this process's `PATH` (absolute entries) and where uv installs itself.
 */
export async function findUv(
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform
): Promise<string | undefined> {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const name = platform === 'win32' ? 'uv.exe' : 'uv';
  const separator = platform === 'win32' ? ';' : ':';
  const entries = (env.PATH ?? env.Path ?? '').split(separator).filter((entry) => paths.isAbsolute(entry));
  const usual =
    platform === 'win32'
      ? [paths.join(home, '.local', 'bin'), paths.join(home, '.cargo', 'bin')]
      : [
          paths.join(home, '.local', 'bin'),
          paths.join(home, '.cargo', 'bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
          '/usr/bin',
        ];
  for (const directory of [...entries.slice(0, 64), ...usual]) {
    const candidate = paths.join(directory, name);
    // oxlint-disable-next-line no-await-in-loop -- in PATH order, the first one wins as it would for native
    if (await isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Find the environment a change names, in a scan made for this request (D04 stage 2).
 *
 * The ID must be one the listing gives a `listed` environment now: a virtual environment whose
 * site directory holds the CLI. Its own `aelix` must be a file inside it, and it must lie
 * neither inside Studio's runtime or extension state nor around them: the bundled and the
 * managed runtime are never changed through this path.
 *
 * @throws ExtensionFailure `TERMINAL_ENVIRONMENT_UNAVAILABLE` otherwise; `INVALID_INPUT` for an
 * ID that is not one at all
 */
export async function resolveTarget(id: unknown, options: TargetOptions): Promise<TerminalTarget> {
  if (typeof id !== 'string' || !ID.test(id)) throw new ExtensionFailure('INVALID_INPUT', ['not an environment id']);
  const platform = options.listing?.platform ?? process.platform;
  const listing = await listTerminalCli(options.listing);
  const known = knownEnvironment(id);
  if (!known || !listing.environments.some((environment) => environment.id === id))
    throw unavailable('the environment is not listed as a terminal CLI environment now');
  const root = known.location;
  if ((await realOrSame(root)) !== root) throw unavailable('the environment moved since it was listed');
  for (const owned of options.owned) {
    // oxlint-disable-next-line no-await-in-loop -- a handful of directories
    const real = await realOrSame(path.resolve(owned));
    if (isWithin(root, real, platform) || isWithin(real, root, platform))
      throw unavailable('the environment belongs to Studio itself');
  }
  const cli = platform === 'win32' ? path.join(root, 'Scripts', 'aelix.exe') : path.join(root, 'bin', 'aelix');
  const entry = await lstat(cli).catch((): undefined => undefined);
  if (!entry?.isFile()) throw unavailable('the environment has no aelix of its own');
  const site = await cliSite(root, platform);
  if (!site) throw unavailable('the environment has no site directory with the CLI');
  const hasPip = (await stat(path.join(site, 'pip')).catch((): undefined => undefined))?.isDirectory() === true;
  const env = options.listing?.env ?? process.env;
  const home = options.listing?.home ?? os.homedir();
  const agentDirectory = searchLocations(env, home, platform).agentDirectory;
  if (!agentDirectory) throw unavailable('the agent directory of the terminal CLI cannot be placed');
  const uv = hasPip ? undefined : await findUv(env, home, platform);
  return { id, root, cli, site, agentDirectory, hasPip, ...(uv ? { uv } : {}) };
}
