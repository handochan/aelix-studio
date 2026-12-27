import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Studio profile names: installed app, development app and second development instance. */
export const NAMES = ['Aelix Studio', 'Aelix Studio-Dev', 'Aelix Studio-Dev-2'];
/** macOS CLI-safe aliases that Studio points at its profiles. */
export const ALIASES = ['', '-dev', '-dev-2'].flatMap((suffix) => [
  '.aelix-studio' + suffix,
  '.aelix-studio-config' + suffix,
]);
/** Electron log directories of one profile: macOS `Library/Logs`, Linux `<profile>/logs`. */
const logTrees = (name) => [path.join('Library', 'Logs', name), path.join('.config', name, 'logs')];
export const LOG_TREES = NAMES.flatMap(logTrees);
/** Profile roots on macOS and Linux. The guard compares their existence and type only. */
export const PROFILE_ROOTS = NAMES.flatMap((name) => [
  path.join('Library', 'Application Support', name),
  path.join('.config', name),
]);
/** Windows profiles. Electron resolves them through SHGetFolderPath, so they are protected but not watched. */
export const WINDOWS_PROFILES = NAMES.map((name) => path.join('AppData', 'Roaming', name));
/** Account-home paths that a scratch root or a chosen data directory must never be inside. */
export const STUDIO_PATHS = [...ALIASES, ...LOG_TREES, ...PROFILE_ROOTS, ...WINDOWS_PROFILES];

/** Studio writes `<date>.log`; its host adds `<date>.aioncore.log` and `<date>.aionrs.log`. */
const ROLLOVER_FILE = /^(\d{4})\/(\d{2})\/(\d{2})\/(\d{4})-(\d{2})-(\d{2})(?:\.(?:aioncore|aionrs))?(?:\.old)?\.log$/;
const MAX_LINK_HOPS = 40;

/** The account's home from the user database, independent of HOME and USERPROFILE in a nested driver. */
export function accountHome() {
  return fs.realpathSync(os.userInfo().homedir);
}

/** Disposable GitHub-hosted runners are the only place where the account home belongs to the job. */
export function hostedRunner(env = process.env) {
  return env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted';
}

export function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

/** Follow a link chain hop by hop; the result names each hop's target and the final entry type. */
export function linkChain(filename) {
  const chain = [];
  let current = filename;
  for (let hop = 0; hop <= MAX_LINK_HOPS; hop++) {
    const info = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!info) return [...chain, 'missing'];
    if (!info.isSymbolicLink()) return [...chain, entryType(info)];
    const target = fs.readlinkSync(current);
    chain.push('symlink:' + target);
    current = path.resolve(path.dirname(current), target);
  }
  return [...chain, 'loop'];
}

/** Resolve a link chain to its last path, also when that path does not exist. */
export function linkDestination(filename) {
  let current = filename;
  for (let hop = 0; hop <= MAX_LINK_HOPS; hop++) {
    const info = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!info?.isSymbolicLink()) return info ? fs.realpathSync(current) : current;
    current = path.resolve(path.dirname(current), fs.readlinkSync(current));
  }
  throw new Error(`Too many symbolic links: ${filename}`);
}

function entryType(info) {
  if (info.isSymbolicLink()) return 'symlink';
  if (info.isDirectory()) return 'directory';
  return info.isFile() ? 'file' : 'other';
}

function entryInfo(filename) {
  const info = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (!info) return null;
  const type = entryType(info);
  if (type === 'symlink') return { type, target: fs.readlinkSync(filename) };
  return type === 'file' ? { type, size: info.size } : { type };
}

function treeEntries(root) {
  const entries = {};
  const visit = (relative) => {
    const info = entryInfo(path.join(root, ...relative));
    if (!info) return;
    entries[relative.join('/')] = info;
    if (info.type === 'directory') {
      for (const name of fs.readdirSync(path.join(root, ...relative)).sort()) visit([...relative, name]);
    }
  };
  visit([]);
  return entries;
}

const portable = (relative) => relative.split(path.sep).join('/');

/** Record aliases, profile roots and log trees. Log entries keep their type and size only. */
export function snapshotStudioHome(home = accountHome(), now = new Date()) {
  return {
    takenAt: now.toISOString(),
    aliases: Object.fromEntries(ALIASES.map((alias) => [alias, linkChain(path.join(home, alias))])),
    roots: Object.fromEntries(PROFILE_ROOTS.map((root) => [portable(root), entryInfo(path.join(home, root))])),
    trees: Object.fromEntries(LOG_TREES.map((tree) => [portable(tree), treeEntries(path.join(home, tree))])),
  };
}

function localDates(start, end) {
  const [first, last] = start <= end ? [start, end] : [end, start];
  const day = new Date(first.getFullYear(), first.getMonth(), first.getDate());
  const dates = [];
  while (day <= last && dates.length < 400) {
    dates.push(
      [day.getFullYear(), day.getMonth() + 1, day.getDate()].map((part, index) =>
        String(part).padStart(index ? 2 : 4, '0')
      )
    );
    day.setDate(day.getDate() + 1);
  }
  return dates;
}

/** The loggers' `YYYY/MM/DD/YYYY-MM-DD[.aioncore|.aionrs][.old].log` layout, dated within the run. */
function rolloverEntry(relative, info, dates) {
  if (info.type === 'directory') {
    const parts = relative.split('/');
    return parts.length <= 3 && dates.some((date) => date.slice(0, parts.length).join('/') === relative);
  }
  const match = info.type === 'file' && ROLLOVER_FILE.exec(relative);
  return (
    Boolean(match) &&
    match.slice(1, 4).join('-') === match.slice(4, 7).join('-') &&
    dates.some((date) => date.join('/') === match.slice(1, 4).join('/'))
  );
}

/** Whether Studio or its host wrote a dated log into this log directory. */
export function hasDatedLog(directory) {
  return Object.entries(treeEntries(directory)).some(
    ([relative, info]) => info.type === 'file' && info.size > 0 && ROLLOVER_FILE.test(relative)
  );
}

/** Spell a scratch root as the app may log it: resolved, through macOS /private, and JSON-escaped. */
export function scratchMarkers(roots) {
  const spellings = new Set();
  for (const root of roots.filter(Boolean)) {
    const variants = [path.resolve(root)];
    try {
      variants.push(fs.realpathSync(root));
    } catch {
      // A removed root still has its lexical spellings.
    }
    for (const value of [...variants]) {
      if (value.startsWith('/private/')) variants.push(value.slice('/private'.length));
      else if (/^\/(?:var|tmp)\//.test(value)) variants.push('/private' + value);
    }
    for (const value of variants) {
      spellings.add(value);
      if (value.includes('\\')) spellings.add(value.replaceAll('\\', '\\\\'));
    }
  }
  return [...spellings].filter((value) => value.length > 8).map((value) => Buffer.from(value));
}

function containsMarker(filename, start, end, markers) {
  const overlap = Math.max(...markers.map((marker) => marker.length)) - 1;
  const chunk = Buffer.alloc(1 << 20);
  const descriptor = fs.openSync(filename, 'r');
  try {
    let carry = Buffer.alloc(0);
    for (let position = start; position < end; ) {
      const read = fs.readSync(descriptor, chunk, 0, Math.min(chunk.length, end - position), position);
      if (read <= 0) return false;
      const window = Buffer.concat([carry, chunk.subarray(0, read)]);
      if (markers.some((marker) => window.includes(marker))) return true;
      carry = window.subarray(Math.max(0, window.length - overlap));
      position += read;
    }
    return false;
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Compare two snapshots. Aliases and profile roots must match exactly. In the log trees, removed
 * entries, type changes, symlinks and non-rollover entries fail. Grown or new files fail when the bytes
 * written during the run contain one of the run's scratch roots, or when they belong to one of the
 * `suspects`: profiles that the run may have opened for real. Other growth is reported.
 */
export function compareStudioHome(before, after, { home, roots = [], suspects = [] }) {
  const failures = [];
  const reports = [];
  for (const alias of ALIASES) {
    if (JSON.stringify(before.aliases[alias]) !== JSON.stringify(after.aliases[alias]))
      failures.push(`${alias} changed`);
  }
  for (const root of Object.keys(before.roots)) {
    if (JSON.stringify(before.roots[root]) !== JSON.stringify(after.roots[root])) failures.push(`${root} changed`);
  }
  const markers = scratchMarkers(roots);
  const dates = localDates(new Date(before.takenAt), new Date(after.takenAt));
  const suspectTrees = new Set(suspects.flatMap(logTrees).map(portable));
  const attribute = (tree, relative, start, end) => {
    const label = path.posix.join(tree, relative);
    const filename = path.join(home, tree, ...relative.split('/'));
    let marked;
    try {
      marked = markers.length > 0 && containsMarker(filename, start, end, markers);
    } catch (error) {
      failures.push(`${label} could not be read (${error.code ?? error.message})`);
      return;
    }
    const gained = `${label} gained ${end - start} bytes`;
    if (marked) failures.push(`${label} contains this run's scratch path`);
    else if (suspectTrees.has(tree)) failures.push(`${gained}, but this run left no Studio log in its scratch home`);
    else reports.push(gained);
  };
  for (const tree of Object.keys(before.trees)) {
    const previous = before.trees[tree];
    const current = after.trees[tree] ?? {};
    for (const [relative, info] of Object.entries(previous)) {
      const label = path.posix.join(tree, relative);
      const next = current[relative];
      if (!next) failures.push(`${label} was removed`);
      else if (next.type !== info.type || next.target !== info.target) failures.push(`${label} changed type`);
      else if (info.type === 'file' && next.size !== info.size) {
        // A shrunken file was rewritten, so search all of it.
        const start = next.size > info.size ? info.size : 0;
        attribute(tree, relative, start, next.size);
      }
    }
    for (const [relative, info] of Object.entries(current)) {
      if (relative in previous) continue;
      const label = path.posix.join(tree, relative);
      if (!rolloverEntry(relative, info, dates)) failures.push(`${label} is a new ${info.type}`);
      else if (info.type === 'file' && info.size > 0) attribute(tree, relative, 0, info.size);
    }
  }
  return { failures, reports };
}

export class StudioHomeChangedError extends Error {
  name = 'StudioHomeChangedError';
}

/** Recognize a guard failure, so a caller that tolerates cleanup errors still surfaces it. */
export function isStudioHomeChange(error) {
  return error?.name === 'StudioHomeChangedError';
}

/** Throw on real-home changes and print the activity that the run did not cause. */
export function assertStudioHomeUnchanged(
  before,
  after,
  { home, roots = [], suspects = [], log = console.warn, reported } = {}
) {
  const { failures, reports } = compareStudioHome(before, after, { home: home ?? accountHome(), roots, suspects });
  for (const report of reports) {
    if (reported?.has(report)) continue;
    reported?.add(report);
    log(`[studio-home-guard] ${report} without this run's scratch path (reported, not failed)`);
  }
  if (failures.length) {
    throw new StudioHomeChangedError(
      `Studio local run changed real-home state. Stop launching Studio. Changed paths: ${failures.join('; ')}`
    );
  }
}

let realHomeFailure;

/**
 * Capture before launch; the returned check compares after child shutdown, including failure paths.
 * Pass the run's scratch roots at creation or to the check, and to the check also the `suspects` of
 * compareStudioHome. A failure on the account home sticks for the rest of the process and fails it,
 * also when a caller only records the error.
 */
export function guardStudioHome({ home, roots = [], env = process.env, now = () => new Date(), log } = {}) {
  if (hostedRunner(env)) return () => {};
  if (!home && realHomeFailure) throw realHomeFailure;
  const watched = home ?? accountHome();
  const before = snapshotStudioHome(watched, now());
  const reported = new Set();
  return (extraRoots = [], suspects = []) => {
    try {
      assertStudioHomeUnchanged(before, snapshotStudioHome(watched, now()), {
        home: watched,
        roots: [...roots, ...extraRoots],
        suspects,
        log,
        reported,
      });
    } catch (error) {
      if (!home && isStudioHomeChange(error)) {
        realHomeFailure = error;
        process.exitCode = 1;
      }
      throw error;
    }
  };
}
