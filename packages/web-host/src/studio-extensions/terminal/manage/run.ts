import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkImport, type ImportProblem } from '../../flow/importCheck.js';
import type { FlowContext } from '../../flow/candidate.js';
import type { OnlineAccess } from '../../flow/environment.js';
import { dependencyNeedingGitAccess } from '../../flow/online/credentials.js';
import { openSavedCredentials, type ProxyCredentialVault } from '../../flow/online/proxy/credentials.js';
import { startProxyRelay, type ProxyRelay } from '../../flow/online/proxy/relay.js';
import type { StoredSettings } from '../../flow/online/settings.js';
import { directUrl, indexRequirement, installedGitOrigin, onlineIndex } from '../../flow/online/source.js';
import { canonicalName, isEntryName, nativeName } from '../../inspect/metadata.js';
import { readSite, type SiteSnapshot } from '../../inspect/site.js';
import { isInterpreterName, isInterpreterSetting, topLevelName, type WheelFacts } from '../../inspect/wheel.js';
import { hashFile } from '../../store/artifacts.js';
import {
  redactUrlCredentials,
  runToExit,
  type Child,
  type Leftovers,
  type RunOptions,
  type RunResult,
  type Spawn,
  type SpawnSpec,
} from '../../process.js';
import { ensureLayout, type Bundle, type Layout } from '../../store/layout.js';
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
import { buildFromCheckout, needsCheckout } from './checkout.js';
import { ending, terminalEnvironment, type TerminalEnvironmentOptions } from './environment.js';
import { planInstall, type Installer } from './plan.js';
import { converseSelections } from './selections.js';
import { assertSameTarget, isSameTarget, resolveTarget, type TargetOptions, type TerminalTarget } from './target.js';

export type TerminalRequest =
  | {
      action: 'terminal_install';
      environmentId: string;
      source: ExtensionSource;
      proxyCredentials?: ProxyCredentials;
      /** The proxy the request's credentials were checked against. */
      proxyCredentialsFor?: string;
    }
  | { action: 'terminal_remove'; environmentId: string; distribution: string; extensions: string[] }
  | { action: 'terminal_set_enabled'; environmentId: string; key: string; enabled: boolean }
  | { action: 'terminal_state'; environmentId: string };

export type TerminalContext = {
  spawn: Spawn;
  platform: NodeJS.Platform;
  /** The allow-listed base environment (`baseEnvironment`). */
  base: Record<string, string>;
  timeouts: FlowContext['timeouts'];
  signal?: AbortSignal;
  /** The user's variables private Git may use (`privateGitEnvironment`): for Studio's own Git alone. */
  user?: Record<string, string>;
  /**
   * The bundled runtime, for a Git install Studio checks out itself (`needsCheckout`): its
   * interpreter holds the state lock and copies the checkout. Nothing else here needs it.
   */
  bundle?: Bundle;
  layout: Layout;
  vault: ProxyCredentialVault;
  /** The extension settings, read once when the change starts and used to its end. */
  settings: StoredSettings;
  target: TargetOptions;
  /** What replies hide: the home directory and the user name, as in the listing. */
  masks: Masks;
  progress: (phase: ExtensionPhase) => void;
  /** Whether an environment (its real place) takes no change now: an installer left something running there. */
  isHeld?: (root: string) => boolean;
  /** Set by `changeTerminal`: starts an installer, whose leftovers hold the environment (`TerminalHeld`). */
  spawnInstaller?: Spawn;
  /**
   * Set by `changeTerminal`: starts Studio's own runs for a checkout (`buildFromCheckout`): Git, the
   * state lock, the copy. What the user's credential helpers leave running, such as Git's cache
   * daemon, is theirs: it is not told, as for Studio installs.
   */
  spawnOwn?: Spawn;
  /** Set by `installOrRemove`: called as the build of a checkout starts, which runs code of the repository there. */
  building?: () => void;
  /** Set by `changeTerminal`: what the installers of this change left running, if anything. */
  leftovers?: () => Promise<Leftovers | undefined>;
  /**
   * Set by `changeTerminal`: what the change cleans up at its very end, last registered first,
   * once nothing it started runs. Each says whether it left nothing behind.
   */
  cleanups?: (() => Promise<boolean>)[];
};

/**
 * What the installer of a change left running: the environment (its real place, which stays the
 * same whatever the installer made of its `pyvenv.cfg`), the installer runs of which something
 * still ran when the change ended (`Child.leftovers`), and the cleanup that waits for them (the
 * change's directory, its lease on a kept wheel set). The environment takes no other change until
 * none of it runs, or until the user lets it (`terminal_release`).
 */
export type TerminalHeld = { root: string; children: Child[]; release: () => Promise<boolean> };

/** What a change did: its result, and the failure when it did not end as asked. */
export type TerminalOutcome = {
  result: TerminalChangeResult;
  failure?: ExtensionFailure;
  held?: TerminalHeld;
  /** With an `INTERNAL` failure: the unexpected error, for the log only. */
  error?: unknown;
};

/** What still runs of the given children, each process once; undefined when nothing shows. */
async function leftoversOf(children: Child[]): Promise<Leftovers | undefined> {
  const each = (await Promise.all(children.map((child) => child.leftovers?.()))).filter((left) => left !== undefined);
  if (each.length === 0) return undefined;
  const byId = new Map(each.flatMap((left) => left.processes).map((entry) => [entry.pid, entry]));
  return { processes: [...byId.values()] };
}

/** What the installer of a held change left that still runs, or undefined once nothing does. */
export const stillRunning = (held: TerminalHeld): Promise<Leftovers | undefined> => leftoversOf(held.children);

/** Run one process of a change (`ending`). */
const runChild = (
  context: TerminalContext,
  spec: SpawnSpec,
  options: Omit<RunOptions, 'signal' | 'closeMs' | 'endGroup'>
): Promise<RunResult> => runToExit(context.spawn, spec, { ...options, ...ending(context.signal) });

/**
 * Start a child, or one that failed to start where the system refused the file itself: Node
 * throws for some of those (an interpreter that is no program any more) and reports others.
 */
function startChild(spawn: Spawn, spec: SpawnSpec): Child {
  try {
    return spawn(spec);
  } catch (error) {
    if (!String((error as NodeJS.ErrnoException).syscall).startsWith('spawn')) throw error;
    const exited = Promise.resolve({ code: null, signal: null, failedToStart: true });
    return { onStdout() {}, onStderr() {}, write() {}, end() {}, kill() {}, exited };
  }
}

/** The distributions of the CLI itself: never installed, upgraded or removed through this path. */
export const CLI_DISTRIBUTIONS = new Set(['aelix', 'aelix-coding-agent', 'aelix-ai', 'aelix-agent-core']);

/** The longest answer of `VIEW_SOURCE` read: one JSON line of every extension there. */
export const VIEW_LIMIT = 4 * 1024 * 1024;

/** The longest answer of a dry run read: a line or two for each wheel. */
const PLAN_LIMIT = 1024 * 1024;

/** Where checked wheel imports are kept for native to restore from (see `keepWheels`). */
export const TERMINAL_IMPORTS = 'terminal-imports';

/** The exit code of `ENTRY_SOURCE` when the CLI module is not the selected environment's. */
export const ELSEWHERE_EXIT = 97;

/**
 * Starts the CLI's console script entry with the environment's own interpreter: what its
 * launcher would do, without the launcher (`resolveTarget`). Arguments: the launcher path (the
 * CLI's `argv[0]`), the entry's module and attribute, the site directory it must come from,
 * the environment's prefix, then the CLI's arguments.
 *
 * Before any of the CLI's code runs it checks what Python made of the start: the active prefix
 * (`site` sets it from the interpreter's place and `pyvenv.cfg`) must be the selected
 * environment, and each level of the entry's module (`aelix`, then `aelix.cli`, …) is located
 * with `find_spec` and must lie in that environment's site directory before it is imported. A
 * module found anywhere else (a `.pth` path, the base installation, another drive on Windows)
 * ends the run with `ELSEWHERE_EXIT` without having run.
 */
const ENTRY_SOURCE = `
import os, sys
from importlib import import_module
from importlib.util import find_spec
launcher, module, attribute, site, prefix = sys.argv[1:6]
sys.argv = [launcher, *sys.argv[6:]]
def real(place):
    return os.path.normcase(os.path.realpath(place))
def inside(place, root):
    try:
        return os.path.commonpath([real(place), real(root)]) == real(root)
    except ValueError:
        return False
def refuse(reason):
    print("aelix-studio: " + reason, file=sys.stderr)
    sys.exit(${ELSEWHERE_EXIT})
if real(sys.prefix) != real(prefix):
    refuse("the interpreter does not run the selected environment")
parts = module.split(".")
for index in range(len(parts)):
    name = ".".join(parts[: index + 1])
    spec = find_spec(name)
    places = []
    if spec is not None:
        places = [spec.origin] if spec.has_location and spec.origin else list(spec.submodule_search_locations or [])
    if not places or not all(inside(place, site) for place in places):
        refuse("the CLI module is not the selected environment's")
    import_module(name)
target = sys.modules[module]
for part in attribute.split("."):
    target = getattr(target, part)
sys.exit(target())
`;

/**
 * Asks the interpreter, before anything of the environment runs, which environment it is: it
 * runs with `-S`, so no `site`, no `.pth` file and no `sitecustomize` of the environment run.
 * Without `site` Python leaves `sys.prefix` at the base installation, so the environment is
 * derived from the interpreter's own path, the site directories are those `site` adds for it,
 * and `venv` says whether the `pyvenv.cfg` that makes it an environment is there.
 */
export const PROBE_SOURCE = `
import json, os, site, sys
base = os.path.dirname(os.path.dirname(os.path.abspath(sys.executable)))
# What site.venv() adds for that prefix when the CLI starts: site.getsitepackages, as it calls
# it (with -S, importing site runs nothing of it). sysconfig's schemes differ from it on some
# builds (macOS framework Python), so they are not asked. site.venv() sets the prefix first, and
# Debian's and Ubuntu's own site.py names an environment's site-packages only then.
sys.prefix = sys.exec_prefix = base
paths = site.getsitepackages([base])
# site.venv() takes the place as an environment when one of these holds a pyvenv.cfg (Python
# before 3.11 leaves _base_executable as it is without site, so that alone is no sign).
venv = any(os.path.isfile(os.path.join(place, "pyvenv.cfg")) for place in (os.path.dirname(os.path.abspath(sys.executable)), base))
print(json.dumps({"prefix": base, "purelib": paths[0] if paths else "", "platlib": paths[-1] if paths else "", "venv": venv}))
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
    target.root,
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
export async function bindTarget(context: TerminalContext, target: TerminalTarget, work: string): Promise<void> {
  const run = await runChild(
    context,
    {
      command: target.interpreter,
      args: ['-I', '-S', '-B', '-c', PROBE_SOURCE],
      env: terminalEnvironment(context.base, context.platform, target, { work }),
      cwd: work,
    },
    { timeoutMs: context.timeouts.verifyMs }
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

/** A wheel set kept for native (`keepSet`), and the change's lease on it. */
type KeptSet = {
  wheel: string;
  links: string;
  distribution: string;
  installer: Installer;
  /** What the install may write: each distribution with its version. Not known before one that goes online. */
  planned?: Map<string, string>;
  created?: string;
  lease: string;
  cleanupFailed?: true;
};

/**
 * Copy the wheels of an import from the user's files into the change's directory, and check and
 * keep them there (`keepSet`): the installer never reads the user's files.
 *
 * @throws ExtensionFailure an import refusal, or what `keepSet` throws
 */
async function keepWheels(
  context: TerminalContext,
  source: Extract<ExtensionSource, { kind: 'file' }>,
  work: string,
  before: SiteSnapshot,
  target: TerminalTarget
): Promise<KeptSet> {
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
  return keepSet(context, staged, path.basename(requested), before, target);
}

/**
 * Keep a checked wheel set where native can install it from and find it again: native records
 * the path it installs from (`extensionSources`) and reads it when it restores extensions after
 * a reinstall. The wheels in `staged`, a directory of the change's own, are checked as Studio
 * checks an import of the file `requested` there (ADR 5.9: wheels only, no direct references, an
 * extension, no startup code). Then the installer is asked which of them it would write
 * (`planInstall`), and each of those is checked for what it would do to the CLI. Only they are
 * moved into `<state>/terminal-imports/<sha256>`, named by the hashes of its files. The install
 * reads that directory alone, so it writes what was named and checked or it fails, whatever
 * changed in the environment meanwhile. A set native records stays (it is the source native
 * restores from); one this change made that nothing installed from and native does not name is
 * released (`releaseKept`).
 *
 * With `built`, the installer that built it, `requested` is a wheel Studio made of a repository
 * (`buildFromCheckout`), whose install goes online. It is checked alone: its dependencies, by address
 * too, are the installer's to fetch from there, and like those of a name or Git install they are
 * looked at once they are installed.
 *
 * @throws ExtensionFailure an import refusal, `INVALID_INPUT` for the CLI's own distributions, or
 * what `planInstall` throws
 */
async function keepSet(
  context: TerminalContext,
  staged: string,
  requested: string,
  before: SiteSnapshot,
  target: TerminalTarget,
  built?: Installer
): Promise<KeptSet> {
  const work = path.dirname(staged);
  const cli = cliFacts(before);
  const check = await checkImport(
    path.join(staged, requested),
    (await readdir(staged)).toSorted().map((name) => path.join(staged, name)),
    cli,
    'that aelix'
  );
  const wanted = check.target;
  if (wanted && CLI_DISTRIBUTIONS.has(wanted.name))
    throw new ExtensionFailure('INVALID_INPUT', ['the CLI itself is not installed or changed through this path']);
  if (wanted) check.problems.push(...problemsOf(wanted, cli.topLevel));
  refuseProblems(check.problems.filter(({ code }) => !built || code !== 'DIRECT_REFERENCE'));
  if (!wanted) throw new ExtensionFailure('INVALID_WHEEL');
  const wheels = new Map<WheelFacts, string>();
  // oxlint-disable-next-line no-await-in-loop -- one file at a time, as they were copied
  for (const wheel of check.wheels) wheels.set(wheel, await hashFile(wheel.file));
  // What it writes is the installer's to say. Nothing undoes an install there: what a dependency
  // would replace or run is refused before it, like what the requested wheel would.
  await assertSameTarget(target);
  const plan = built
    ? { installer: built, wheels: [] }
    : await planInstall({
        target,
        requested: wanted,
        wheels,
        env: terminalEnvironment(context.base, context.platform, target, {
          work,
          offlineLinks: staged,
          constraints: await cliConstraints(before, work, false),
        }),
        work,
        run: (spec) => runChild(context, spec, { timeoutMs: context.timeouts.installerMs, tailLimit: PLAN_LIMIT }),
        mask: scrubber(context.masks),
      });
  refuseProblems(plan.wheels.flatMap((wheel) => problemsOf(wheel, cli.topLevel)));
  // Only what was named and checked goes on: the installer cannot reach another wheel.
  const pinned = [...new Set([wanted, ...plan.wheels])].toSorted((a, b) => (a.filename < b.filename ? -1 : 1));
  const files = pinned.map(({ filename }) => filename);
  const checked = path.join(work, 'checked');
  await mkdir(checked);
  const digest = createHash('sha256');
  for (const wheel of pinned) {
    // oxlint-disable-next-line no-await-in-loop -- in name order, for one digest of the set
    await rename(wheel.file, path.join(checked, wheel.filename));
    digest.update(`${wheel.filename}\0${String(wheels.get(wheel))}\n`);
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
  await sweepImports(imports);
  const name = digest.digest('hex');
  const kept = path.join(imports, name);
  const moving = path.join(imports, ownName('.staging-'));
  // Held from before the set is published or checked until the change ends: no other change
  // (another Studio process on the same state) releases a set that is in use.
  const lease = await takeLease(imports, name);
  context.cleanups?.push(() => gone(lease));
  let created = false;
  let cleanupFailed = false;
  try {
    await rename(checked, moving).catch(async () => {
      // Another file system: copy, then move within the imports directory.
      await mkdir(moving);
      for (const name of files) {
        // oxlint-disable-next-line no-await-in-loop -- one copy at a time
        await copyFile(path.join(checked, name), path.join(moving, name), constants.COPYFILE_EXCL);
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
    // A staging copy is never referenced: it goes whatever happened. One left is reported.
    cleanupFailed = !(await gone(moving));
  }
  return {
    wheel: path.join(kept, wanted.filename),
    links: kept,
    distribution: wanted.name,
    installer: plan.installer,
    ...(built ? {} : { planned: new Map(pinned.map(({ name, version }) => [name, version])) }),
    lease,
    ...(created ? { created: kept } : {}),
    ...(cleanupFailed ? { cleanupFailed: true as const } : {}),
  };
}

/** What a wheel the installer writes must not bring into the environment of the CLI, and does. */
function problemsOf(wheel: WheelFacts, cliModules: Set<string>): ImportProblem[] {
  const overlap = CLI_DISTRIBUTIONS.has(wheel.name)
    ? `${wheel.name} is a part of the CLI itself, which is not installed or changed through this path`
    : overlapWithCli(wheel, cliModules);
  return [
    ...(overlap === undefined ? [] : [{ code: 'BUNDLE_OVERLAP' as const, message: `${wheel.filename}: ${overlap}` }]),
    ...wheel.startupFiles.map((member) => ({
      code: 'STARTUP_CODE' as const,
      message: `${wheel.filename}: ${member} runs when the interpreter starts`,
    })),
  ];
}

/** @throws ExtensionFailure with the code of the first of `problems` and every reason once, if there are any */
function refuseProblems(problems: ImportProblem[]): void {
  if (problems.length > 0)
    throw new ExtensionFailure(problems[0].code, [...new Set(problems.map((problem) => problem.message))]);
}

/** What of the CLI's or of its environment's own files `wheel` would replace, if anything. */
function overlapWithCli(wheel: WheelFacts, cliModules: Set<string>): string | undefined {
  const module = wheel.topLevel.find((name) => cliModules.has(name));
  if (module !== undefined) return `top-level module ${module} belongs to the CLI`;
  const script = wheel.scripts.find(
    (name) => /^aelix(?:\.exe)?$/i.test(name) || isInterpreterName(name) || isInterpreterSetting(name)
  );
  if (script !== undefined) return `script ${script} would take the place of what runs the CLI or installs into it`;
  return wheel.prefix.includes('pyvenv.cfg') ? "it would replace the environment's pyvenv.cfg" : undefined;
}

/**
 * What an import into a terminal environment must not bring: the CLI's own distributions (at
 * their installed versions, for requirements that exclude them) and the top-level modules
 * their files occupy.
 */
function cliFacts(before: SiteSnapshot): { distributions: Map<string, string>; topLevel: Set<string> } {
  const distributions = new Map<string, string>();
  const topLevel = new Set<string>();
  for (const distribution of before.distributions.values()) {
    if (!CLI_DISTRIBUTIONS.has(distribution.name)) continue;
    distributions.set(distribution.name, distribution.version);
    for (const file of distribution.files) {
      const first = file.split('/')[0];
      if (first === '' || first === '..' || first.endsWith('.dist-info') || first === '__pycache__') continue;
      topLevel.add(topLevelName(first));
    }
  }
  return { distributions, topLevel };
}

/** Remove `place`, and say whether it is gone. */
const gone = (place: string): Promise<boolean> =>
  rm(place, { recursive: true, force: true }).then(
    () => true,
    () => false
  );

/** Names this process gave to files in an imports directory that are still in use. */
const ownNames = new Set<string>();

/** A name for a file of this process in an imports directory: `<prefix><pid>-<random>`. */
function ownName(prefix: string): string {
  const name = `${prefix}${String(process.pid)}-${randomBytes(6).toString('hex')}`;
  ownNames.add(name);
  return name;
}

/**
 * Whether the process that named a file in an imports directory (`ownName`) still uses it.
 * One of this process's own ID that it does not know is a former process's: the ID was used
 * again (always so for a web host that is PID 1 of a container).
 */
function inUse(entry: string): boolean {
  const pid = Number(/-(\d+)-[0-9a-f]+$/.exec(entry)?.[1]);
  return pid === process.pid ? ownNames.has(entry) : running(pid);
}

/** Remove what changes that ended abnormally left in `imports`: staging copies and leases nobody uses. */
async function sweepImports(imports: string): Promise<void> {
  for (const entry of await readdir(imports).catch(() => [] as string[]))
    // oxlint-disable-next-line no-await-in-loop -- one tree at a time; what stays is tried again next time
    if (/^\.(?:staging|releasing)-|\.lease-/.test(entry) && !inUse(entry)) await gone(path.join(imports, entry));
}

/** The lease file of a kept set while a change uses it: `<digest>.lease-<pid>-<random>`. */
async function takeLease(imports: string, name: string): Promise<string> {
  const lease = path.join(imports, ownName(`${name}.lease-`));
  await writeFile(lease, '', { flag: 'wx', mode: 0o600 });
  return lease;
}

/** The kept wheel sets the records of that CLI name (`extensionSources`), by digest. */
async function recordedSets(target: TerminalTarget): Promise<Set<string>> {
  const records = await readFile(path.join(target.agentDirectory, 'settings.json'), 'utf8').catch(() => '');
  return new Set([...records.matchAll(/terminal-imports[\\/]+([0-9a-f]{64})/g)].map(([, digest]) => digest));
}

/** Whether a process with this ID runs (signal 0 only); an ID that cannot be read counts as running. */
function running(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether a change other than the one holding `own` holds a lease on the set `name`. */
async function leasedElsewhere(imports: string, name: string, own: string): Promise<boolean> {
  const prefix = `${name}.lease-`;
  const entries = await readdir(imports).catch((): undefined => undefined);
  // A directory that cannot be read may hold leases.
  if (!entries) return true;
  return entries.some((entry) => entry.startsWith(prefix) && path.join(imports, entry) !== own && inUse(entry));
}

/**
 * After a change that did not install: drop a kept wheel set this change made, unless native's
 * records of that CLI name it (an earlier change may have kept the same set, and native
 * restores from it) or another change holds a lease on it. The set is first moved aside in one
 * step and the leases are read again: a change that took one meanwhile gets the set back.
 * Returns whether nothing that should have gone was left.
 */
async function releaseKept(target: TerminalTarget, kept: string, lease = ''): Promise<boolean> {
  const imports = path.dirname(kept);
  const name = path.basename(kept);
  const records = await readFile(path.join(target.agentDirectory, 'settings.json'), 'utf8').catch((error: unknown) =>
    (error as NodeJS.ErrnoException).code === 'ENOENT' ? '' : undefined
  );
  // Settings that cannot be read may name it: keep it.
  if (records === undefined || records.includes(name)) return true;
  if (await leasedElsewhere(imports, name, lease)) return true;
  const aside = path.join(imports, ownName('.releasing-'));
  try {
    await rename(kept, aside);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
  if (await leasedElsewhere(imports, name, lease)) {
    // Taken meanwhile: put it back, unless that change already published the same set again.
    await rename(aside, kept).catch(() => {});
  }
  return gone(aside);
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
 * fail before they change anything. No version fits the pin of one the environment does not have
 * (made from `aelix-coding-agent` alone, it has no `aelix`), whose launcher would take the place
 * of the user's; without `absent` such a one has no pin. Written into the change's directory.
 */
async function cliConstraints(before: SiteSnapshot, work: string, absent = true): Promise<string> {
  const pins = [...CLI_DISTRIBUTIONS].flatMap((name) => {
    const installed = before.distributions.get(name);
    if (installed) return [`${name}===${installed.version}\n`];
    return absent ? [`${name}<0.dev0\n`] : [];
  });
  const file = path.join(work, absent ? 'cli-constraints.txt' : 'plan-constraints.txt');
  await writeFile(file, pins.join(''), { mode: 0o600 });
  return file;
}

type Prepared = {
  native: string[];
  environment: TerminalEnvironmentOptions;
  relay?: ProxyRelay;
  /** The distribution the install must leave providing an extension, when it is known before. */
  expected?: string;
  /** A Git source: the result must be the one distribution its provenance names. */
  git?: Extract<OnlineExtensionSource, { kind: 'git' }>;
  /** A kept wheel set this change made, released when nothing came to name it. */
  kept?: string;
  /** The change's lease on the kept wheel set it installs from (`takeLease`). */
  lease?: string;
  /** The staging copy of the wheel set could not be removed. */
  cleanupFailed?: true;
  /** The commit Studio checked out and built the wheel from (`buildFromCheckout`). */
  commit?: string;
  /** The kept wheel native is given (`keepSet`): what must be installed when it is done. */
  wheel?: string;
  /** With `wheel`: the installer that was asked what it would write, which is the one native runs. */
  installer?: Installer;
  /** With `wheel`: every distribution the install may write, with its version (`planInstall`). */
  planned?: Map<string, string>;
};

async function prepareInstall(
  context: TerminalContext,
  request: Extract<TerminalRequest, { action: 'terminal_install' }>,
  work: string,
  constraints: string,
  before: SiteSnapshot,
  target: TerminalTarget
): Promise<Prepared> {
  const { source } = request;
  /** What a kept set gives the install: what must and may be installed, its lease, what to clean up. */
  const from = ({ wheel, distribution, installer, planned, lease, created, cleanupFailed }: KeptSet) => ({
    wheel,
    expected: distribution,
    installer,
    planned,
    lease,
    ...(created ? { kept: created } : {}),
    ...(cleanupFailed ? { cleanupFailed } : {}),
  });
  if (source.kind === 'file') {
    const set = await keepWheels(context, source, work, before, target);
    // A file import runs offline (ADR 5.9): no index, dependencies from the kept set only, a
    // dead proxy. Native's own `--offline` is not given: with it native hands the installer
    // the indexes this CLI registered, credentials and all, on its command line.
    return {
      native: ['extension', 'install', set.wheel, '--yes'],
      environment: { work, offlineLinks: set.links, constraints },
      ...from(set),
    };
  }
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
    const proxy = relay?.url ?? upstream?.proxy;
    const access: OnlineAccess = proxy === undefined ? {} : { proxy };
    const environment = { work, online: { indexUrl, home, access }, constraints };
    if (source.kind === 'git' && needsCheckout(source, context.settings.settings.privateGit)) {
      const online = { indexUrl, home, access, relay };
      const { wheel, installer, commit, cleanupFailed } = await buildFromCheckout(
        context,
        target,
        source,
        work,
        online
      );
      const set = await keepSet(context, path.dirname(wheel), path.basename(wheel), before, target, installer);
      return {
        native: ['extension', 'install', set.wheel, '--yes'],
        environment,
        relay,
        commit,
        ...(cleanupFailed ? { cleanupFailed: true as const } : {}),
        ...from(set),
      };
    }
    const native =
      source.kind === 'index'
        ? ['extension', 'install', indexTarget(source), '--index-url', indexUrl, '--yes']
        : ['extension', 'install', source.url, '--yes'];
    return {
      native,
      environment,
      relay,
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
  // The installer has no Git access of the user's: what only it can find says so, as for Studio.
  const dependency = remove ? undefined : dependencyNeedingGitAccess(run.output);
  if (dependency !== undefined) return new ExtensionFailure('PRIVATE_GIT_DEPENDENCY', [dependency], run.output);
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
    failure.output === undefined ? undefined : text(failure.output),
    failure.gitDiagnostic,
    failure.gitStep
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
  installed: TerminalEnvironmentOptions
): Promise<boolean | undefined> {
  if (context.signal?.aborted) return undefined;
  // `extension list` goes nowhere: it gets no proxy (the relay is closed by now). An import's
  // check stays offline.
  const environment: TerminalEnvironmentOptions = installed.online
    ? { ...installed, online: { ...installed.online, access: {} } }
    : installed;
  const run = await runChild(
    context,
    {
      command: target.interpreter,
      args: cliArguments(target, ['extension', 'list']),
      env: terminalEnvironment(context.base, context.platform, target, environment),
      cwd: environment.work,
    },
    { timeoutMs: context.timeouts.verifyMs }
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
  await assertSameTarget(target);
  const run = await runChild(
    context,
    {
      command: target.interpreter,
      args: ['-I', '-B', '-c', VIEW_SOURCE],
      env: terminalEnvironment(context.base, context.platform, target, { work }),
      cwd: work,
    },
    { timeoutMs: context.timeouts.verifyMs, tailLimit: VIEW_LIMIT }
  );
  if (run.cancelled) throw new ExtensionFailure('CANCELLED');
  if (run.timedOut) throw new ExtensionFailure('TIMEOUT', ['the environment took too long to answer']);
  // An answer this long may be cut: that is no ambiguity of the extensions, and nothing is judged from it.
  if (run.stdout.length >= VIEW_LIMIT)
    throw new ExtensionFailure('TERMINAL_ENVIRONMENT_UNAVAILABLE', [
      'the environment listed more extensions than Studio reads at once',
    ]);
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

const unique = (names: string[]): string[] => [...new Set(names)].toSorted();

/**
 * The distribution a removal takes away, as the user was shown it. Native removes a whole package,
 * with every extension it provides, and nothing brings it back. So the request names the package
 * and all extensions the list showed of it, and holds for that alone: not for a package that took
 * over one of the names since, nor for this one once it provides others.
 *
 * @throws ExtensionFailure `NOT_INSTALLED`, `TERMINAL_PACKAGE_CHANGED`, `AMBIGUOUS_NAME`,
 * `INVALID_INPUT` for the CLI's own distributions
 */
function shownPackage(
  target: TerminalTarget,
  { distribution: shown, extensions }: Extract<TerminalRequest, { action: 'terminal_remove' }>,
  masks: Masks
): string {
  // The listing hides the user name, in these names too: the request gives them as it showed them.
  const rows = target.extensions.filter((row) => maskText(row.distribution, masks) === shown);
  const owners = new Set(rows.map((row) => canonicalName(row.distribution)));
  if (owners.size === 0) throw new ExtensionFailure('NOT_INSTALLED', [`${shown} provides no extension there now`]);
  if (owners.size > 1)
    throw new ExtensionFailure('AMBIGUOUS_NAME', [`${shown} names more than one package: ${[...owners].join(', ')}`]);
  const [distribution] = owners;
  if (CLI_DISTRIBUTIONS.has(distribution))
    throw new ExtensionFailure('INVALID_INPUT', ['the CLI itself is not an extension to remove']);
  const now = target.extensions.filter((row) => canonicalName(row.distribution) === distribution);
  const [then, there] = [unique(extensions), unique(now.map((row) => maskText(row.name, masks)))];
  // One by one: a name can hold what separates them in a sentence.
  if (JSON.stringify(then) !== JSON.stringify(there))
    throw new ExtensionFailure('TERMINAL_PACKAGE_CHANGED', [
      `${shown} was shown with the extensions ${then.join(', ')}; it provides ${there.join(', ')} now`,
    ]);
  return distribution;
}

/**
 * The name to hand to `aelix extension remove`: one native resolves to that distribution
 * whatever order it lists extensions in, judged against every extension row the listing read
 * in that environment (duplicates and `.egg-info` included).
 *
 * @throws ExtensionFailure `AMBIGUOUS_NAME`
 */
function removalHandle(target: TerminalTarget, before: SiteSnapshot, distribution: string): string {
  const rows = target.extensions.map((row) => ({ ...row, distribution: canonicalName(row.distribution) }));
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
    throw new ExtensionFailure('AMBIGUOUS_NAME', [`native cannot tell ${distribution} from another extension`]);
  return handle;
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
  // The installer could reach nothing but what it had named: something else changed there meanwhile.
  const { planned } = prepared;
  const beyond = planned ? changes.filter(({ name, after: version }) => planned.get(name) !== version) : [];
  if (beyond.length > 0)
    return new ExtensionFailure('REQUEST_MISMATCH', [
      `the installer had not named what changed: ${beyond.map((change) => change.name).join(', ')}`,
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

/** The fingerprint of one file: its link target, the sha256 of its content, or that it is missing. */
async function fileFingerprint(file: string): Promise<string> {
  try {
    const entry = await lstat(file);
    if (entry.isSymbolicLink()) return `link:${await readlink(file)}`;
    if (entry.isDirectory()) return `directory:${(await readdir(file)).toSorted().join('\0')}`;
    return `file:${await hashFile(file)}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

/**
 * The CLI's own files: every path of its distributions' `RECORD` (compiled caches aside) and
 * the user's `aelix` launcher. Another distribution that installs over one of them changes the
 * CLI whatever its name is; the check after the change compares their content.
 */
function protectedFiles(target: TerminalTarget, before: SiteSnapshot): string[] {
  const files = new Set<string>([target.cli]);
  for (const distribution of before.distributions.values())
    if (CLI_DISTRIBUTIONS.has(distribution.name))
      for (const file of distribution.files)
        if (!file.split('/').includes('__pycache__')) files.add(path.resolve(target.site, file));
  return [...files].toSorted();
}

async function fingerprints(files: string[]): Promise<Map<string, string>> {
  const prints = new Map<string, string>();
  for (const file of files) {
    // oxlint-disable-next-line no-await-in-loop -- one file at a time keeps the descriptors few
    prints.set(file, await fileFingerprint(file));
  }
  return prints;
}

/** The protected files whose fingerprint changed, relative to the environment. */
async function changedFiles(target: TerminalTarget, before: Map<string, string>): Promise<string[]> {
  const after = await fingerprints([...before.keys()]);
  return [...before]
    .filter(([file, print]) => after.get(file) !== print || print === 'unreadable')
    .map(([file]) => path.relative(target.root, file));
}

/**
 * The startup entries of the site (`.pth` files, `sitecustomize`, …) with the fingerprint of
 * each: a startup file the change replaced under the same name runs at the next start as much
 * as a new one.
 */
async function startupPrints(site: string, snapshot: SiteSnapshot): Promise<Map<string, string>> {
  return fingerprints(snapshot.startup.map((entry) => path.join(site, entry))).then(
    (prints) => new Map([...prints].map(([file, print]) => [path.basename(file), print]))
  );
}

/**
 * What a removal runs: native's own, by a name it resolves to that one package, once it is sure that
 * nothing else goes with it.
 *
 * @throws ExtensionFailure what `shownPackage`, `removalHandle` and `nativeView` throw, `AMBIGUOUS_NAME`
 * where the extensions there cannot all be read, `SHARED_DISTRIBUTION_FILES`
 */
async function prepareRemoval(
  context: TerminalContext,
  request: Extract<TerminalRequest, { action: 'terminal_remove' }>,
  work: string,
  before: SiteSnapshot,
  target: TerminalTarget
): Promise<{ prepared: Prepared; removed: string }> {
  // Which one native would remove cannot be told from a list that is not whole, nor where
  // native also sees the system site packages.
  if (!target.complete || before.problems.length > 0 || (await includesSystemSite(target)))
    throw new ExtensionFailure('AMBIGUOUS_NAME', ['the extensions there could not all be read unambiguously']);
  const distribution = shownPackage(target, request, context.masks);
  const handle = removalHandle(target, before, distribution);
  // A distribution that lists a file of the CLI would take it away with it.
  const guarded = new Set(protectedFiles(target, before));
  const shared = (before.distributions.get(distribution)?.files ?? []).filter((file) =>
    guarded.has(path.resolve(target.site, file))
  );
  if (shared.length > 0)
    throw new ExtensionFailure('SHARED_DISTRIBUTION_FILES', [
      `${distribution} lists files of the CLI itself: ${shared.slice(0, 5).join(', ')}`,
    ]);
  await nativeView(context, target, work);
  return {
    prepared: { native: ['extension', 'remove', handle, '--yes'], environment: { work } },
    removed: distribution,
  };
}

async function installOrRemove(
  context: TerminalContext,
  request: Extract<TerminalRequest, { action: 'terminal_install' | 'terminal_remove' }>,
  target: TerminalTarget,
  work: string
): Promise<TerminalOutcome> {
  const before = await readSite(target.site);
  // Before any code of the change runs there: preparing an install can build a checkout.
  const [guardedBefore, startupBefore, recorded] = await Promise.all([
    fingerprints(protectedFiles(target, before)),
    startupPrints(target.site, before),
    recordedSets(target),
  ]);
  const known: Before = { before, guardedBefore, startupBefore };
  const result: TerminalChangeResult = { environmentId: target.id, changes: [] };
  const unverified = new Set<TerminalUnverified>(before.problems.length > 0 ? ['METADATA_PROBLEMS'] : []);
  /**
   * The end of a change of which an installer or a build ran: what it did there is told, however it
   * ended and whatever goes wrong here, with whether the CLI still starts.
   */
  const end = async (
    judged: () => Promise<Verdict>,
    environment: TerminalEnvironmentOptions
  ): Promise<TerminalOutcome> => {
    let outcome: TerminalOutcome;
    try {
      const { failure, startable } = await judged();
      const starts = startable ? await cliStarts(context, target, environment) : undefined;
      if (starts === undefined) unverified.add('HEALTH_NOT_CHECKED');
      else result.cliStarts = starts;
      outcome = { result, ...(failure ? { failure } : {}) };
    } catch (error) {
      unverified.add('HEALTH_NOT_CHECKED');
      outcome =
        error instanceof ExtensionFailure
          ? { result, failure: error }
          : { result, failure: new ExtensionFailure('INTERNAL'), error };
    }
    if (unverified.size > 0) result.unverified = [...unverified];
    return outcome;
  };
  const install = async ({ native, relay }: Prepared, options: TerminalEnvironmentOptions): Promise<RunResult> => {
    context.progress('installing');
    await assertSameTarget(target);
    const run = await runChild(
      { ...context, spawn: context.spawnInstaller ?? context.spawn },
      {
        command: target.interpreter,
        args: cliArguments(target, native),
        env: terminalEnvironment(context.base, context.platform, target, options),
        cwd: work,
      },
      // Git (in pip) prints remote and submodule addresses as written, which can carry a token.
      {
        timeoutMs: context.timeouts.installerMs,
        redact: true,
        secrets: relay?.secrets,
        mask: (text) => maskText(text, context.masks),
      }
    );
    if (run.code === ELSEWHERE_EXIT) throw elsewhere();
    context.progress('verifying');
    return run;
  };
  let installed = false;
  let built = false as boolean;
  const building = (): void => {
    built = true;
  };
  let ready: { prepared: Prepared; removed?: string };
  let run: RunResult;
  try {
    ready =
      request.action === 'terminal_remove'
        ? await prepareRemoval(context, request, work, before, target)
        : {
            prepared: await prepareInstall(
              { ...context, building },
              request,
              work,
              await cliConstraints(before, work),
              before,
              target
            ),
          };
    const { kept, lease, commit, relay, environment } = ready.prepared;
    if (commit !== undefined) result.commit = commit;
    // A kept wheel set that nothing installed from goes when the change ends, however it ends,
    // unless native's records name it or another change uses it.
    if (kept && lease)
      context.cleanups?.push(async () => installed || releaseKept(target, kept, lease).catch(() => false));
    try {
      // The CLI installs next: not once the build changed it, or left code that would run in it.
      if (built) await assertUntouched(target, known);
      run = await install(ready.prepared, environment);
    } finally {
      // Nothing after the installer goes online; the relay and its token end here.
      await relay?.close();
    }
  } catch (error) {
    if (!built) throw error;
    // The build ran there like an installer: what it did is told like what an installer did.
    context.progress('verifying');
    const failure = error instanceof ExtensionFailure ? error : new ExtensionFailure('INTERNAL');
    const told = await end(() => judge(context, request, target, known, {}, result, unverified, failure), { work });
    return error === failure ? told : { ...told, error };
  }
  const { prepared } = ready;
  const judged = (ended: RunResult): Promise<Verdict> => {
    if (ended.code === null) delete result.exitCode;
    else result.exitCode = ended.code;
    const failure = failureOf(ended, prepared.relay, request.action === 'terminal_remove');
    return judge(context, request, target, known, ready, result, unverified, failure);
  };
  const outcome = await end(async () => {
    const verdict = await judged(run);
    const { wheel, installer, environment } = prepared;
    // pip keeps an installed distribution when the wheel it is given has the same version, and
    // answers 0. What that wheel needs is there now, so pip is asked once more to replace that one
    // alone, offline. It starts the CLI again: only where a health check would.
    if (!(verdict.kept && verdict.startable && installer === 'pip' && wheel !== undefined)) return verdict;
    const { constraints } = environment;
    return judged(await install(prepared, { work, offlineLinks: path.dirname(wheel), constraints, replace: true }));
  }, prepared.environment);
  installed = !outcome.failure && !unverified.has('AFTER_UNREADABLE');
  // The sets this change left without a record, of what it removed or replaced: native restores
  // nothing from them any more.
  if (installed) {
    const now = await recordedSets(target);
    const imports = path.join(context.layout.root, TERMINAL_IMPORTS);
    for (const digest of recorded)
      if (!now.has(digest))
        context.cleanups?.push(() => releaseKept(target, path.join(imports, digest)).catch(() => false));
  }
  return outcome;
}

/** What was there before any code of a change ran: what the change is judged against. */
type Before = {
  before: SiteSnapshot;
  guardedBefore: Map<string, string>;
  startupBefore: Map<string, string>;
};

type Verdict = {
  failure?: ExtensionFailure;
  /** The installer ended well and kept the distribution that was there instead of the wheel given. */
  kept: boolean;
  /**
   * Whether the CLI may be started now: not after a change that was stopped, that something
   * still works on, or that brought code which would run in it (startup code, or files in place
   * of the CLI's own).
   */
  startable: boolean;
};

/**
 * Whether the wheel native was given is what is installed now, as far as the files say: its
 * distribution was installed or replaced since `before` (its RECORD is another one), or pip
 * recorded this very wheel for it (PEP 610; native installs from a copy, so the address says
 * nothing). True where there is nothing to compare.
 */
async function isInstalled(
  { wheel, expected }: Prepared,
  target: TerminalTarget,
  before: SiteSnapshot,
  after: SiteSnapshot
): Promise<boolean> {
  const now = expected === undefined ? undefined : after.distributions.get(expected);
  if (wheel === undefined || expected === undefined || !now) return true;
  if (before.distributions.get(expected)?.recordSha256 !== now.recordSha256) return true;
  const archive = (await directUrl(target.site, now.info))?.archive_info as
    | { hash?: unknown; hashes?: { sha256?: unknown } }
    | undefined;
  const digest = await hashFile(wheel);
  return archive?.hashes?.sha256 === digest || archive?.hash === `sha256=${digest}`;
}

/**
 * What a run did to the CLI itself: what it replaced of the CLI's files and of what runs it (its
 * interpreter, `pyvenv.cfg`, its directories), and the startup files it brought or rewrote (a
 * dependency's `.pth`, `sitecustomize`), which run with the next start of the CLI. `unknown`:
 * startup files cannot be compared, which is no reason to trust that start either.
 */
async function harmTo(
  target: TerminalTarget,
  { guardedBefore, startupBefore }: Before,
  after: SiteSnapshot | undefined
): Promise<{ replaced: string[]; startup: string[]; unknown: boolean }> {
  const files = await changedFiles(target, guardedBefore);
  const replaced = [
    ...(files.length > 0 ? [`the change replaced files of the CLI itself: ${files.slice(0, 5).join(', ')}`] : []),
    ...((await isSameTarget(target))
      ? []
      : ["the change replaced the environment's interpreter, its pyvenv.cfg or one of its directories"]),
  ];
  const startupAfter = after ? await startupPrints(target.site, after) : undefined;
  const startup = startupAfter
    ? [...startupAfter].filter(([name, print]) => startupBefore.get(name) !== print).map(([name]) => name)
    : [];
  const unknown = !startupAfter || [...startupAfter.values(), ...startupBefore.values()].includes('unreadable');
  return { replaced, startup, unknown };
}

/** @throws ExtensionFailure when what ran there since `known` harmed the CLI (`harmTo`); `judge` says how */
async function assertUntouched(target: TerminalTarget, known: Before): Promise<void> {
  const { replaced, startup } = await harmTo(target, known, await readSite(target.site));
  if (replaced.length > 0 || startup.length > 0) throw new ExtensionFailure('REQUEST_MISMATCH');
}

/**
 * Judge an installer that ended: what it changed, whether it did what was asked, and whether
 * the CLI is still what it was. Fills `result` and `unverified` as it goes. A build that ended the
 * change is judged like that too, without `prepared`: nothing was given to the installer yet.
 */
async function judge(
  context: TerminalContext,
  request: Extract<TerminalRequest, { action: 'terminal_install' | 'terminal_remove' }>,
  target: TerminalTarget,
  known: Before,
  { prepared, removed }: { prepared?: Prepared; removed?: string },
  result: TerminalChangeResult,
  unverified: Set<TerminalUnverified>,
  ended: ExtensionFailure | undefined
): Promise<Verdict> {
  const { before } = known;
  let failure = ended;
  // What the installer started may still run: what is read now may still change, and nothing
  // more is started there.
  const leftovers = await context.leftovers?.();
  if (leftovers) unverified.add('PROCESSES_REMAINING');
  let after: SiteSnapshot | undefined;
  try {
    after = await readSite(target.site);
    result.changes = distributionChanges(before, after);
    if (after.problems.length > 0) unverified.add('METADATA_PROBLEMS');
  } catch {
    unverified.add('AFTER_UNREADABLE');
  }
  const { replaced, startup, unknown } = await harmTo(target, known, after);
  if (replaced.length > 0)
    failure = new ExtensionFailure(
      failure?.code === 'CANCELLED' ? 'CANCELLED' : 'REQUEST_MISMATCH',
      [...replaced, ...(failure?.detail ?? [])],
      failure?.output
    );
  let kept = false;
  if (!failure && after && prepared) {
    failure = await requestProblem(request, prepared, target, before, after, result.changes, removed);
    kept = !failure && !(await isInstalled(prepared, target, before, after));
    if (kept)
      failure = new ExtensionFailure('REQUEST_MISMATCH', [
        `the installer kept the ${String(prepared.expected)} that was there instead of the wheel given`,
      ]);
  }
  if (startup.length > 0) {
    result.startup = startup;
    // What else went wrong is told first; that this code is there now is told with it.
    failure = new ExtensionFailure(
      !failure || failure.code === 'REQUEST_MISMATCH' ? 'STARTUP_CODE' : failure.code,
      [`the change installed startup code: ${startup.join(', ')}`, ...(failure?.detail ?? [])],
      failure?.output
    );
  }
  if (prepared?.cleanupFailed) unverified.add('CLEANUP_FAILED');
  const stopped = failure?.code === 'CANCELLED' || failure?.code === 'TIMEOUT';
  const startable = !(stopped || leftovers || replaced.length > 0 || startup.length > 0 || unknown);
  return { ...(failure ? { failure } : {}), kept, startable };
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
    ...(result.startup ? { startup: result.startup.map(text) } : {}),
    changes: result.changes.map((change) => ({
      name: text(change.name),
      before: change.before === null ? null : text(change.before),
      after: change.after === null ? null : text(change.after),
    })),
    ...(result.processes
      ? { processes: result.processes.map((entry) => ({ pid: entry.pid, name: text(entry.name) })) }
      : {}),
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
      ending: ending(context.signal),
      mask: (text) => maskText(text, context.masks),
    },
    request.action === 'terminal_set_enabled' ? { key: request.key, enabled: request.enabled } : undefined
  );
  if (outcome.result.code === ELSEWHERE_EXIT) throw elsewhere();
  // Nothing was asked to change, or nothing was sent: no result beyond the failure.
  if (outcome.failure && !outcome.save) throw outcome.failure;
  const unverified: TerminalUnverified[] = [];
  // The conversation's answers count only with the end of the process: a conversation that
  // ended with an error, a signal or a listener that failed after answering is no confirmed
  // result, even when every answer came (`converseSelections` judges the answers alone).
  const result = outcome.result;
  const abnormal = !result.cancelled && !result.timedOut && (result.code !== 0 || result.listenerFailed === true);
  if (abnormal) unverified.push('ABNORMAL_EXIT');
  const failure =
    outcome.failure ??
    (abnormal
      ? new ExtensionFailure(
          'SELECTION_NOT_CONFIRMED',
          [
            result.listenerFailed
              ? "reading that CLI's answers failed"
              : `that CLI ended with ${result.code === null ? 'a signal' : `exit code ${String(result.code)}`} after answering`,
          ],
          result.output
        )
      : undefined);
  const changed: TerminalChangeResult = {
    environmentId: target.id,
    changes: [],
    ...(outcome.result.code === null ? {} : { exitCode: outcome.result.code }),
    ...(outcome.selections ? { selections: outcome.selections.map(({ native: _native, ...row }) => row) } : {}),
    ...(outcome.save ? { selectionSave: outcome.save } : {}),
    ...(unverified.length > 0 ? { unverified } : {}),
  };
  return failure ? { result: changed, failure } : { result: changed };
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
  // Every child of the change, so that what any of them left running is found, whichever
  // step started it (the probe, a read, the installer, the health check, a conversation).
  const children: Child[] = [];
  const installers: Child[] = [];
  const started = (spec: SpawnSpec, ...lists: Child[][]): Child => {
    const child = startChild(context.spawn, spec);
    for (const list of lists) list.push(child);
    return child;
  };
  const cleanups: (() => Promise<boolean>)[] = [];
  const change: TerminalContext = {
    ...context,
    spawn: (spec) => started(spec, children),
    spawnInstaller: (spec) => started(spec, children, installers),
    spawnOwn: (spec) => startChild(context.spawn, spec),
    leftovers: () => leftoversOf(installers),
    cleanups,
  };
  const release = async (): Promise<boolean> => {
    let clean = true;
    for (const cleanup of cleanups.toReversed()) {
      // oxlint-disable-next-line no-await-in-loop -- in order: a wheel set goes before the lease on it
      if (!(await cleanup())) clean = false;
    }
    return clean;
  };
  change.progress('checking');
  if (request.action === 'terminal_install' && request.source.kind === 'git' && change.platform === 'win32')
    throw new ExtensionFailure('UNSUPPORTED_PLATFORM');
  let target: TerminalTarget;
  try {
    target = await resolveTarget(request.environmentId, change.target);
  } catch (error) {
    throw error instanceof ExtensionFailure ? scrubbed(change, error) : error;
  }
  // By its real place: a `pyvenv.cfg` an installer rewrote gives the same environment another ID.
  if (context.isHeld?.(target.root)) throw new ExtensionFailure('TERMINAL_STILL_RUNNING');
  // Any temporary directory works, spaces and all: lists that installers split get URLs.
  const work = await mkdtemp(path.join(os.tmpdir(), 'aelix-studio-terminal-'));
  cleanups.push(() => gone(work));
  const installs = request.action === 'terminal_install' || request.action === 'terminal_remove';
  let outcome: TerminalOutcome | undefined;
  let thrown: unknown;
  try {
    // Before anything runs there: is this still the package the user was asked about?
    if (request.action === 'terminal_remove') shownPackage(target, request, change.masks);
    await bindTarget(change, target, work);
    outcome = installs
      ? await installOrRemove(change, request, target, work)
      : await selection(change, request, target, work);
  } catch (error) {
    thrown = error;
  }
  const leftovers = await leftoversOf(children);
  // What an installer left may still change the environment and read what it was given: both
  // stay as they are, and the environment takes no other change (`TerminalHeld`). What an
  // extension left when the CLI was only asked something is that extension's, and is told.
  const holding: Child[] = [];
  // oxlint-disable-next-line no-await-in-loop -- one or two installer runs
  for (const child of leftovers ? installers : []) if (await child.leftovers?.()) holding.push(child);
  const held = holding.length > 0 ? { root: target.root, children: holding, release } : undefined;
  if (leftovers) {
    // Something this change started still runs. It is part of the result however the change
    // ended, an unexpected error included.
    const known = thrown === undefined || thrown instanceof ExtensionFailure;
    const failure = known
      ? ((thrown as ExtensionFailure | undefined) ?? outcome?.failure)
      : new ExtensionFailure('INTERNAL');
    const result: TerminalChangeResult = outcome?.result ?? { environmentId: target.id, changes: [] };
    result.processes = leftovers.processes;
    if (held) result.held = true;
    if (!result.unverified?.includes('PROCESSES_REMAINING'))
      result.unverified = [...(result.unverified ?? []), 'PROCESSES_REMAINING'];
    const error = known ? outcome?.error : thrown;
    outcome = { result, ...(failure ? { failure } : {}), ...(error === undefined ? {} : { error }) };
    thrown = undefined;
  }
  const clean = held ? true : await release();
  if (thrown !== undefined) throw thrown instanceof ExtensionFailure ? scrubbed(change, thrown) : thrown;
  if (!outcome) throw new ExtensionFailure('INTERNAL');
  if (!clean && !outcome.result.unverified?.includes('CLEANUP_FAILED'))
    outcome.result.unverified = [...(outcome.result.unverified ?? []), 'CLEANUP_FAILED'];
  return {
    result: scrubResult(outcome.result, change.masks),
    ...(outcome.failure ? { failure: scrubbed(change, outcome.failure) } : {}),
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
    ...(held ? { held } : {}),
  };
}
