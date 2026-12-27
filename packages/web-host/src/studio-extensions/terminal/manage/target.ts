import { access, constants, readdir, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExtensionFailure } from '../../types.js';
import { isWithin } from '../files.js';
import { parseEntryPoints } from '../../inspect/metadata.js';
import { isInterpreterSetting } from '../../inspect/wheel.js';
import { knownEnvironment, listTerminalCli, venvIdentity, type TerminalListingOptions } from '../list.js';
import { searchLocations } from '../locations.js';

/** A terminal CLI environment a change may run in, with its real paths. */
export type TerminalTarget = {
  id: string;
  /** The environment directory, as its real path. */
  root: string;
  /** Where its launcher is (`bin/aelix`): what the CLI is told it was started as. Never run. */
  cli: string;
  /** The environment's own interpreter in its real `bin` directory: what runs. */
  interpreter: string;
  /** Its `bin` (`Scripts`) directory. */
  bin: string;
  /** The CLI's console script entry, from its metadata. */
  entry: { module: string; attribute: string };
  /** Every extension row the listing read there, unmasked, duplicates included. */
  extensions: { name: string; distribution: string; version: string; reference: string }[];
  /** The listing read that environment without an issue and without leaving anything out. */
  complete: boolean;
  /** The device and inode of its `pyvenv.cfg` when it was listed (`venvIdentity`). */
  identity: string;
  /** The `site-packages` directory that holds the CLI. */
  site: string;
  /** The agent directory that CLI uses (`AELIX_CODING_AGENT_DIR`, or `~/.aelix/agent`). */
  agentDirectory: string;
  /** pip can be imported there; otherwise native installs with `uv` (`uv`). */
  hasPip: boolean;
  /**
   * What the environment's parts were when it was resolved (`fingerprint`): checked again
   * right before each run that changes or starts the CLI (`assertSameTarget`).
   */
  fingerprint: string;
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
/** `module:attribute`, dotted identifiers each: a console script entry. */
const ENTRY = /^\s*([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)\s*:\s*([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)\s*$/;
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

/** The console script of the CLI in `site`: `aelix = <module>:<attribute>` of its distribution. */
async function cliEntry(site: string): Promise<{ module: string; attribute: string } | undefined> {
  const names = await readdir(site).catch(() => [] as string[]);
  for (const name of names.toSorted()) {
    if (!/^aelix(?:[-_]coding[-_]agent)?-[^-]+\.dist-info$/i.test(name)) continue;
    // oxlint-disable-next-line no-await-in-loop -- one or two distributions
    const text = await readFile(path.join(site, name, 'entry_points.txt'), 'utf8').catch(() => '');
    const value = parseEntryPoints(text).get('console_scripts')?.get('aelix');
    const match = value === undefined ? null : ENTRY.exec(value);
    if (match) return { module: match[1], attribute: match[2] };
  }
  return undefined;
}

/** Real path of `target`, or of its nearest existing parent with the rest appended. */
async function realOrParent(target: string): Promise<string> {
  const missing: string[] = [];
  let current = path.resolve(target);
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one level at a time, up to the root
    const real = await realpath(current).catch((): undefined => undefined);
    if (real) return path.join(real, ...missing.toReversed());
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(target);
    missing.push(path.basename(current));
    current = parent;
  }
}

/**
 * Find the environment a change names, in a scan made for this request (D04 stage 2).
 *
 * The ID must be one the listing gives a `listed` environment now. It stands for the path and
 * the `pyvenv.cfg` of the environment listed: one replaced at the same path since has another.
 * What runs is that environment's own interpreter, `bin/python` (`Scripts\python.exe` on
 * Windows) in its real `bin` directory, starting the CLI's console script entry read from its
 * metadata; its launcher is never run, so a stale `#!` line or a launcher that leads elsewhere
 * cannot pick another environment. `bindTarget` then asks that interpreter for its prefix and
 * site directories before anything changes.
 *
 * Neither the environment nor the agent directory handed to native may lie inside Studio's
 * runtime or extension state or around them: the bundled and the managed runtime and their
 * generations' agent directories are never changed through this path.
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
  if (
    venvIdentity(await stat(path.join(root, 'pyvenv.cfg')).catch((): undefined => undefined)) !== known.identity ||
    known.identity === ''
  )
    throw unavailable('the environment was replaced since it was listed');
  const owned = await Promise.all(options.owned.map((directory) => realOrSame(path.resolve(directory))));
  const inside = (place: string): boolean =>
    owned.some((directory) => isWithin(place, directory, platform) || isWithin(directory, place, platform));
  if (inside(root)) throw unavailable('the environment belongs to Studio itself');
  const bin = path.join(root, platform === 'win32' ? 'Scripts' : 'bin');
  if ((await realOrSame(bin)) !== bin) throw unavailable("the environment's bin directory leads elsewhere");
  const cli = path.join(bin, platform === 'win32' ? 'aelix.exe' : 'aelix');
  const interpreter = path.join(bin, platform === 'win32' ? 'python.exe' : 'python');
  if (!(await stat(interpreter).catch((): undefined => undefined))?.isFile())
    throw unavailable('the environment has no interpreter of its own');
  const site = await cliSite(root, platform);
  if (!site) throw unavailable('the environment has no site directory with the CLI');
  const entry = await cliEntry(site);
  if (!entry) throw unavailable("the CLI's console script entry cannot be read");
  const hasPip = (await stat(path.join(site, 'pip')).catch((): undefined => undefined))?.isDirectory() === true;
  const env = options.listing?.env ?? process.env;
  const home = options.listing?.home ?? os.homedir();
  const agentDirectory = searchLocations(env, home, platform).agentDirectory;
  if (!agentDirectory) throw unavailable('the agent directory of the terminal CLI cannot be placed');
  if (inside(await realOrParent(agentDirectory))) throw unavailable('the agent directory belongs to Studio itself');
  const uv = hasPip ? undefined : await findUv(env, home, platform);
  return {
    fingerprint: await fingerprint({ root, bin, interpreter, site, agentDirectory }),
    id,
    root,
    bin,
    cli,
    interpreter,
    entry,
    site,
    agentDirectory,
    hasPip,
    extensions: known.extensions,
    complete: known.issues.length === 0 && !known.truncated,
    identity: known.identity,
    ...(uv ? { uv } : {}),
  };
}

/**
 * One path's real place and identity (device and inode), or that it is gone; for a file also
 * its size and change time. A directory's own times change with every install into it.
 */
async function placeOf(target: string): Promise<string> {
  const real = await realpath(target).catch((): undefined => undefined);
  const info = real ? await stat(real).catch((): undefined => undefined) : undefined;
  if (!info) return 'missing';
  const file = info.isFile() ? `:${String(info.size)}:${String(info.ctimeMs)}` : '';
  return `${String(real)}|${String(info.dev)}:${String(info.ino)}${file}`;
}

/**
 * What the selected environment is made of, as one text: `pyvenv.cfg` (its identity and its
 * content), what Python reads before it next to the interpreter (`isInterpreterSetting`), the real
 * places of the environment, its `bin` directory, the interpreter that runs (through every link,
 * with its file identity), the site directory and the agent directory. A venv recreated in place, a
 * cfg edited in place, an interpreter or a site that now leads elsewhere all change it.
 */
async function fingerprint(
  target: Pick<TerminalTarget, 'root' | 'bin' | 'interpreter' | 'site' | 'agentDirectory'>
): Promise<string> {
  const cfg = path.join(target.root, 'pyvenv.cfg');
  const content = await readFile(cfg, 'utf8').catch(() => '');
  const beside = (await readdir(target.bin).catch(() => [] as string[])).filter(isInterpreterSetting).toSorted();
  const parts = await Promise.all([
    placeOf(cfg),
    ...beside.map((name) => placeOf(path.join(target.bin, name))),
    placeOf(target.root),
    placeOf(target.bin),
    placeOf(target.interpreter),
    placeOf(target.site),
    realOrParent(target.agentDirectory),
  ]);
  return [...parts, content].join('\0');
}

/**
 * Whether the environment at the target's place is still the one selected: the same parts
 * (`fingerprint`). Checked again right before each run that changes or starts the CLI. What
 * another process of the same user changes between this check and the run is not guarded
 * against: that user can change what their CLI runs anyway (Studio #165 acceptance bar).
 *
 * @throws ExtensionFailure `TERMINAL_ENVIRONMENT_UNAVAILABLE` when it was replaced
 */
export async function assertSameTarget(target: TerminalTarget): Promise<void> {
  if (!(await isSameTarget(target))) throw unavailable('the environment was replaced during the change');
}

/** Whether the environment at the target's place still has the parts it had (`fingerprint`). */
export async function isSameTarget(target: TerminalTarget): Promise<boolean> {
  const now = venvIdentity(await stat(path.join(target.root, 'pyvenv.cfg')).catch((): undefined => undefined));
  return now === target.identity && (await fingerprint(target)) === target.fingerprint;
}
