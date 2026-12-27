import { constants } from 'node:fs';
import { copyFile, mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { OnlineAccess } from '../../flow/environment.js';
import { fetchGitSource, readBuildDeclarations } from '../../flow/online/checkout.js';
import {
  decidePrivateGitDependencies,
  dependencyNeedingGitAccess,
  privateGitAccess,
  publicGitCheck,
  scanGitDependencies,
} from '../../flow/online/credentials.js';
import type { ProxyRelay } from '../../flow/online/proxy/relay.js';
import { runToExit, type RunResult } from '../../process.js';
import { recover } from '../../store/cleanup.js';
import { ensureLayout, type Bundle } from '../../store/layout.js';
import { acquireMutationLock, removeFromState, type MutationLock } from '../../store/lock.js';
import { ExtensionFailure, type OnlineExtensionSource } from '../../types.js';
import { maskText } from '../list.js';
import { ending, terminalEnvironment } from './environment.js';
import type { Installer } from './plan.js';
import type { TerminalContext } from './run.js';
import { assertSameTarget, type TerminalTarget } from './target.js';

type GitSource = Extract<OnlineExtensionSource, { kind: 'git' }>;

/** What a Git install of a terminal change goes online with: Studio's index, a private home, the proxy. */
export type GitOnline = { indexUrl: string; home: string; access: OnlineAccess; relay?: ProxyRelay };

/**
 * Whether Studio checks a Git source out itself, instead of handing its address to native: for
 * a subdirectory, which is checked before anything of it is built, and with private Git, whose
 * credentials reach Studio's own Git and never an installer (Studio #173).
 */
export const needsCheckout = (source: { kind: string; subdirectory?: string }, privateGit: boolean): boolean =>
  source.kind === 'git' && (privateGit || source.subdirectory !== undefined);

/** `BUILD_SOURCE` found no pip in the environment. pip itself does not end with this. */
const NO_PIP_EXIT = 95;

/** The environment's pip, started as `python -m pip` starts it, where it has one: native asks the same way. */
const BUILD_SOURCE = `
import runpy, sys
from importlib.util import find_spec
if find_spec("pip") is None:
    sys.exit(${NO_PIP_EXIT})
runpy.run_module("pip", run_name="__main__", alter_sys=True)
`;

/** The failure of a build that did not end well, as the installer's own would be told. */
function buildFailure(run: RunResult, relay: ProxyRelay | undefined): ExtensionFailure | undefined {
  if (run.cancelled) return new ExtensionFailure('CANCELLED', [], run.output);
  if (run.timedOut) return new ExtensionFailure('TIMEOUT', ['building the extension took too long'], run.output);
  if (run.code === 0) return undefined;
  if (relay?.credentialsRejected())
    return new ExtensionFailure('PROXY_CREDENTIALS_REJECTED', ['the proxy refused the credentials'], run.output);
  const dependency = dependencyNeedingGitAccess(run.output);
  // Its name alone: the screen shows this detail under the text of the code.
  if (dependency !== undefined) return new ExtensionFailure('PRIVATE_GIT_DEPENDENCY', [dependency], run.output);
  return new ExtensionFailure(
    run.failedToStart ? 'INSTALLER_NOT_RUN' : 'INSTALLER_FAILED',
    [`building the extension ended with exit code ${String(run.code)}`],
    run.output
  );
}

/**
 * Build the checked copy into one wheel, alone in `<work>/wheel`, with the installer native runs
 * in that environment: its pip, or uv where it has none. Both build for its interpreter. It is an
 * installer run: it has no Git access of the user's, what the build code leaves running holds the
 * environment, and the dependencies are left to the install.
 */
async function buildWheel(
  context: TerminalContext,
  target: TerminalTarget,
  directory: string,
  work: string,
  online: GitOnline
): Promise<{ wheel: string; installer: Installer }> {
  const out = path.join(work, 'built');
  await mkdir(out);
  await assertSameTarget(target);
  const env = terminalEnvironment(context.base, context.platform, target, { work, online });
  context.building?.();
  const build = (command: string, args: string[]): Promise<RunResult> =>
    runToExit(
      context.spawnInstaller ?? context.spawn,
      { command, args, env, cwd: work },
      {
        ...ending(context.signal),
        timeoutMs: context.timeouts.installerMs,
        redact: true,
        secrets: online.relay?.secrets,
        mask: (text) => maskText(text, context.masks),
      }
    );
  const wheelOf = ['wheel', '--no-deps', '--wheel-dir', out, directory];
  let installer: Installer = 'pip';
  let run = await build(target.interpreter, ['-I', '-B', '-c', BUILD_SOURCE, ...wheelOf]);
  if (run.code === NO_PIP_EXIT) {
    if (!target.uv)
      throw new ExtensionFailure('INSTALLER_NOT_RUN', [
        'that environment has no pip, and no uv was found to build with',
      ]);
    installer = 'uv';
    run = await build(target.uv, ['build', '--wheel', '--python', target.interpreter, '--out-dir', out, directory]);
  }
  const failure = buildFailure(run, online.relay);
  if (failure) throw failure;
  const wheels = (await readdir(out)).filter((name) => name.toLowerCase().endsWith('.whl'));
  if (wheels.length !== 1)
    throw new ExtensionFailure('INSTALLER_FAILED', ['the build did not leave exactly one wheel'], run.output);
  // uv leaves a file of its own next to the wheel, and a build may leave more: only the wheel goes on.
  const alone = path.join(work, 'wheel');
  await mkdir(alone);
  const wheel = path.join(alone, wheels[0]);
  await copyFile(path.join(out, wheels[0]), wheel, constants.COPYFILE_EXCL);
  return { wheel, installer };
}

/**
 * Take the state lock, as a Studio change does: what is staged in Studio's state is the
 * holder's, who also removes what an interrupted change left there.
 */
async function lockState(context: TerminalContext, bundle: Bundle): Promise<MutationLock> {
  await ensureLayout(context.layout);
  const lock = await acquireMutationLock({
    bundle,
    layout: context.layout,
    spawn: context.spawn,
    env: context.base,
    waitMs: context.timeouts.lockMs,
    signal: context.signal,
  });
  try {
    await recover(context.layout, lock);
    return lock;
  } catch (error) {
    await lock.release();
    throw error;
  }
}

/**
 * Check a Git source out as Studio installs do (ADR 5.10) and build it into a wheel for the
 * terminal environment.
 *
 * The clone, the revision, the submodules, the subdirectory and the copy that follows no link are
 * Studio's (`fetchGitSource`), in its state directory and under its lock; with private Git only
 * that Git gets the user's access, and Git dependencies the installer could not read are
 * refused before anything is built. Git has a `HOME` and a temporary directory of its own, removed
 * before that: the build and the install, which run code of the repository, find nothing there.
 * The copy is gone before this returns: what is kept for native to restore from is the wheel
 * (`keepWheels`), never a repository.
 *
 * @throws ExtensionFailure `RUNTIME_UNAVAILABLE` without the bundled runtime, `BUSY` while
 * another Studio process changes extensions, `CONFLICT` when the lock was lost, and what
 * `fetchGitSource`, `decidePrivateGitDependencies` and the build end with
 */
export async function buildFromCheckout(
  context: TerminalContext,
  target: TerminalTarget,
  source: GitSource,
  work: string,
  online: GitOnline
): Promise<{ wheel: string; installer: Installer; commit: string; cleanupFailed: boolean }> {
  const { bundle, layout } = context;
  if (!bundle)
    throw new ExtensionFailure('RUNTIME_UNAVAILABLE', [
      'checking the repository out for the terminal CLI needs the Studio runtime bundle',
    ]);
  // Studio's Git is the system's, as for its own installs: an environment that installs with
  // uv would put uv's directory first on PATH, and that may hold another Git.
  const { uv: _uv, ...system } = target;
  const area = path.join(work, 'git');
  const home = path.join(area, 'home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  const environment = (access: OnlineAccess): Record<string, string> =>
    terminalEnvironment(context.base, context.platform, system, {
      work: area,
      online: { indexUrl: online.indexUrl, home, access },
    });
  const env = environment(online.access);
  const own = { ...context, spawn: context.spawnOwn ?? context.spawn };
  const privateGitEnv = context.settings.settings.privateGit
    ? environment({
        ...online.access,
        privateGit: await privateGitAccess(own, home, context.timeouts.verifyMs, source.url),
      })
    : undefined;
  const lock = await lockState(own, bundle);
  const signal = context.signal ? AbortSignal.any([context.signal, lock.loss]) : lock.loss;
  const guarded = { ...own, bundle, signal, secrets: online.relay?.secrets };
  let staging: string | undefined;
  try {
    const { checkout, commit, notes } = await fetchGitSource(
      guarded,
      lock,
      env,
      source,
      context.timeouts.installerMs,
      undefined,
      privateGitEnv
    );
    if (!checkout) throw new ExtensionFailure('INTERNAL');
    ({ staging } = checkout);
    if (privateGitEnv)
      await decidePrivateGitDependencies(
        scanGitDependencies(await readBuildDeclarations(guarded, checkout.directory), source.url),
        publicGitCheck(guarded, { env, cwd: area })
      );
    // One that stays ends the change here, before any code of the repository runs.
    await rm(area, { recursive: true, force: true });
    context.progress('installing');
    const built = await buildWheel({ ...context, signal }, target, checkout.directory, work, online);
    // Nothing is installed yet: a copy of the repository that cannot be removed ends the change here.
    await removeFromState(layout, lock, staging);
    staging = undefined;
    // A public clone that could not be removed: the next change of extensions removes it.
    return { ...built, commit, cleanupFailed: notes !== undefined };
  } catch (error) {
    if (lock.lost()) throw new ExtensionFailure('CONFLICT', ['the lock was lost while the repository was checked out']);
    if (
      error instanceof ExtensionFailure &&
      error.code === 'GIT_FETCH_FAILED' &&
      online.relay?.credentialsRejected() &&
      !context.signal?.aborted
    )
      throw new ExtensionFailure('PROXY_CREDENTIALS_REJECTED', ['the proxy refused the credentials'], error.output);
    throw error;
  } finally {
    if (staging) await removeFromState(layout, lock, staging).catch(() => {});
    await lock.release();
  }
}
