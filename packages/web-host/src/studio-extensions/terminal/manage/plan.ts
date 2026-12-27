import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalName } from '../../inspect/metadata.js';
import { compareInstalledVersions, parseVersion } from '../../inspect/version.js';
import type { WheelFacts } from '../../inspect/wheel.js';
import type { RunResult, SpawnSpec } from '../../process.js';
import { ExtensionFailure } from '../../types.js';
import { listSafeFileUrl } from './environment.js';
import type { TerminalTarget } from './target.js';

/** The installer native runs there: the environment's pip, or uv where it has none. */
export type Installer = 'pip' | 'uv';

/** What an installer says it would write: wheels of the set it was given, nothing else. */
export type InstallPlan = { installer: Installer; wheels: WheelFacts[] };

export type PlanRequest = {
  target: TerminalTarget;
  /** The wheel the user asked for. */
  requested: WheelFacts;
  /** The checked wheels the installer finds (`env`), that one too, with the SHA-256 of their files. */
  wheels: Map<WheelFacts, string>;
  /** The environment of the install, with the place of those wheels. */
  env: Record<string, string>;
  /** The change's own directory. */
  work: string;
  /** Runs one process of the change, and keeps its output unmasked. */
  run: (spec: SpawnSpec) => Promise<RunResult>;
  /** Hides in output what a reply must not hold. */
  mask: (text: string) => string;
};

/** How much of the output of an installer that refused is told. */
const TOLD = 4096;

/** Exit codes of `PIP_SOURCE`, which pip itself does not use. */
const NO_PIP_EXIT = 95;
const OLD_PIP_EXIT = 96;

/**
 * The environment's pip, started as `python -m pip` starts it, unless there is none, where native
 * takes uv, or one that cannot be asked: `--dry-run` and `--report` came with pip 22.2.
 */
const PIP_SOURCE = `
import re, runpy, sys
from importlib.util import find_spec
if find_spec("pip") is None:
    sys.exit(${NO_PIP_EXIT})
import pip
if [int(part) for part in re.findall(r"\\d+", pip.__version__)[:2]] < [22, 2]:
    print(pip.__version__)
    sys.exit(${OLD_PIP_EXIT})
runpy.run_module("pip", run_name="__main__", alter_sys=True)
`;

/** A distribution uv would add or replace: ` + name==version`, or ` + name @ address` for the one asked for. */
const UV_ADDS = /^\s*[+~]\s+([\w.-]+)(?:==(\S+))?/;

const notRun = (reason: string): ExtensionFailure => new ExtensionFailure('INSTALLER_NOT_RUN', [reason]);

const sameVersion = (one: string, other: string): boolean => {
  const [left, right] = [parseVersion(one), parseVersion(other)];
  return left && right ? compareInstalledVersions(left, right) === 0 : one === other;
};

type ReportEntry = {
  metadata?: { name?: unknown; version?: unknown };
  download_info?: { url?: unknown; archive_info?: { hash?: unknown; hashes?: { sha256?: unknown } } };
};

/** The wheels a report of pip names. It gives each with the hash of its file: that file is meant. */
async function reported(file: string, wheels: Map<WheelFacts, string>): Promise<WheelFacts[]> {
  let entries: ReportEntry[] | undefined;
  try {
    const { install } = JSON.parse(await readFile(file, 'utf8')) as { install?: ReportEntry[] };
    entries = Array.isArray(install) ? install : undefined;
  } catch {
    entries = undefined;
  }
  if (!entries) throw notRun('pip did not say what it would install');
  return entries.flatMap(({ metadata, download_info: from }) => {
    const digest = from?.archive_info?.hashes?.sha256 ?? String(from?.archive_info?.hash).replace(/^sha256=/, '');
    const meant = [...wheels].filter(([, hash]) => hash === digest).map(([wheel]) => wheel);
    if (meant.length > 0) return meant;
    // Not of the set: an installed distribution requires it by address, and pip would fetch it there.
    const what = `${String(metadata?.name)} ${String(metadata?.version)}`;
    throw new ExtensionFailure('DIRECT_REFERENCE', [`${what}: ${String(from?.url)}`]);
  });
}

/**
 * The wheels a dry run of uv names. It gives names and versions, no files: every wheel of the set
 * with that version counts, since any of them may be the one it takes.
 */
function named(output: string, requested: WheelFacts, wheels: WheelFacts[]): WheelFacts[] {
  const found = output.split('\n').flatMap((line) => {
    const [, name, version = ''] = UV_ADDS.exec(line) ?? [];
    if (name === undefined) return [];
    if (canonicalName(name) === requested.name) return [requested];
    const fits = wheels.filter((wheel) => wheel.name === canonicalName(name) && sameVersion(wheel.version, version));
    if (fits.length === 0) throw notRun(`uv would install ${line.trim().slice(2)}, which is no wheel of the set`);
    return fits;
  });
  // uv always writes the wheel it is given by address: an answer without it was not understood.
  if (!found.includes(requested)) throw notRun('uv did not say what it would install');
  return [...new Set(found)];
}

/**
 * Ask the installer native will run what it would write for a wheel: a dry run, which installs
 * nothing, with the arguments native gives and the environment of the install. Which wheels that
 * takes is the installer's to say (extras, markers, what is installed already and what that needs);
 * nothing here works it out again.
 *
 * @throws ExtensionFailure `INSTALLER_FAILED` when it cannot install the wheel, `DIRECT_REFERENCE`
 * when it would fetch something from elsewhere, `INSTALLER_NOT_RUN` when there is no installer or
 * none that can be asked, `CANCELLED`, `TIMEOUT`
 */
export async function planInstall(request: PlanRequest): Promise<InstallPlan> {
  const { target, requested, wheels, env, work } = request;
  const wheel = listSafeFileUrl(requested.file);
  const ask = async (command: string, args: string[]): Promise<RunResult> => {
    const run = await request.run({ command, args, env, cwd: work });
    if (run.cancelled) throw new ExtensionFailure('CANCELLED');
    if (run.timedOut)
      throw new ExtensionFailure('TIMEOUT', ['the installer took too long to say what it would install']);
    return run;
  };
  const answered = (installer: Installer, run: RunResult): void => {
    if (run.code === 0) return;
    throw new ExtensionFailure(
      run.failedToStart ? 'INSTALLER_NOT_RUN' : 'INSTALLER_FAILED',
      [`${installer} install --dry-run ended with exit code ${String(run.code)}; nothing was installed`],
      request.mask(run.output).slice(-TOLD)
    );
  };
  const report = path.join(work, 'plan.json');
  const dryRun = ['install', '--dry-run', '--report', report, wheel];
  const pip = await ask(target.interpreter, ['-P', '-B', '-c', PIP_SOURCE, ...dryRun]);
  if (pip.code === OLD_PIP_EXIT)
    throw notRun(
      `pip ${pip.stdout.trim().split('\n').at(-1) ?? ''} there cannot say what it would install, which has to be checked first: ` +
        'pip 22.2 or later can, so update it in that environment'
    );
  if (pip.code !== NO_PIP_EXIT) {
    answered('pip', pip);
    return { installer: 'pip', wheels: await reported(report, wheels) };
  }
  if (!target.uv) throw notRun('that environment has no pip, and no uv was found to install with');
  const uv = await ask(target.uv, ['pip', 'install', '--dry-run', '--python', target.interpreter, wheel]);
  answered('uv', uv);
  return { installer: 'uv', wheels: named(uv.output, requested, [...wheels.keys()]) };
}
