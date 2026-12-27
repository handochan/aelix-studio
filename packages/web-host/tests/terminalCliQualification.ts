/**
 * Real-CLI qualification of terminal CLI changes (D04 stage 2, Studio #165). Not part of the
 * unit suite: it drives `ExtensionService` against a real, throwaway terminal `aelix` and asks
 * that CLI itself, after each step, what it lists and loads.
 *
 * Never point it at a real home: it installs into, turns off, turns on and removes from the
 * CLI it finds there. Prepare a scratch home with the public release, checked against its
 * `SHA256SUMS` (v0.1.1: aelix 49bcf39d…, aelix_agent_core af623fc9…, aelix_ai 04a47146…,
 * aelix_coding_agent d094f68b…):
 *
 *   gh release download v0.1.1 -R handochan/aelix-ai -p '*.whl' -p SHA256SUMS -D <work>/wheels
 *   (cd <work>/wheels && shasum -a 256 -c SHA256SUMS --ignore-missing)
 *   env -i PATH=/usr/bin:/bin HOME=<work>/home UV_CACHE_DIR=<work>/uv-cache \
 *     UV_TOOL_DIR=<work>/home/.local/share/uv/tools UV_TOOL_BIN_DIR=<work>/home/.local/bin \
 *     <absolute uv> tool install --python <absolute python3.12> --find-links <work>/wheels 'aelix==0.1.1'
 *   touch <work>/home/.aelix-qualification-scratch
 *
 * That environment has no pip, so native installs with uv. One made by pipx in a second scratch
 * home, whose native installs with pip, is qualified the same way, with its place in that home as
 * last argument (on macOS `Library/Application Support/pipx/venvs/aelix`):
 *
 *   env -i PATH=/usr/bin:/bin HOME=<work>/home UV_CACHE_DIR=<work>/uv-cache \
 *     UV_TOOL_DIR=<work>/pipx-itself <absolute uv> tool run pipx install \
 *     --python <absolute python3.12> --pip-args '--find-links <work>/wheels' 'aelix==0.1.1'
 *
 * Then, from the repository root:
 *
 *   HOME=<work>/home bun packages/web-host/tests/terminalCliQualification.ts <work> [<place>]
 *
 * The service gets only `PATH=/usr/bin:/bin`, `HOME` and `TMPDIR`: nothing else of the shell
 * running it (`UV_*`, `PIP_*`, `AELIX_*`) reaches the listing or the changes.
 *
 * It prints one JSON line per step, with only what the step is judged by, and exits 1 when what
 * the CLI shows differs from what the step should have done, or when a look at the CLI itself
 * failed: a list or an RPC run that did not end with exit code 0, or an answer that was not a
 * success. What is changed and what is looked at is one environment: the only one listed, checked
 * to be the scratch one before anything changes. It also checks that a refused import, and a
 * removal of what the user was not shown, change nothing, and that the screen-facing reply never
 * names the scratch home.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExtensionService } from '../src/studio-extensions/host/service';
import type { ExtensionOperation, ExtensionReply, TerminalCliListing } from '../src/studio-extensions/types';
import { writeWheel } from './fixtures/extensionWheels';

const work = path.resolve(process.argv[2] ?? '');
const home = path.join(work, 'home');
/** Where the installer put the environment of `aelix`, from the home directory. */
const place = process.argv[3] ?? '.local/share/uv/tools/aelix';
// The marker says this home was made for the run: nothing else is ever changed.
if (!process.argv[2] || process.env.HOME !== home || !existsSync(path.join(home, '.aelix-qualification-scratch'))) {
  console.error('usage: HOME=<work>/home bun terminalCliQualification.ts <work> [<place>], with a marked scratch home');
  process.exit(2);
}
const env = { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: os.tmpdir() };
const service = new ExtensionService({
  runtime: path.join(work, 'no-runtime'),
  root: path.join(work, 'userdata', 'aelix-runtime'),
  env,
  timeouts: { installerMs: 1_500_000, verifyMs: 1_500_000 },
  terminal: { env, home, deadlineMs: 60_000 },
});
/** The scratch environment: what the steps change, and what `observe` looks at. */
const venv = path.join(home, place);
const cli = path.join(venv, 'bin', 'aelix');
let failed = false;

const report = (step: string, value: Record<string, unknown>, pass: boolean): void => {
  if (!pass) failed = true;
  console.log(JSON.stringify({ step, pass, ...value }));
};

async function settle(reply: ExtensionReply): Promise<ExtensionOperation | ExtensionReply> {
  if (reply.ok === false) return reply;
  let state = reply.data as ExtensionOperation;
  while (!['completed', 'failed', 'cancelled'].includes(state.phase)) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const next = await service.request('qualification', { action: 'poll', operationId: state.operationId });
    if (next.ok === false) return next;
    state = next.data as ExtensionOperation;
  }
  return state;
}

/**
 * What that CLI lists and loads now, asked by a run of its own (not through Studio). A look that
 * failed is not a finding: it throws.
 */
function observe(): { listed: string; loaded: string[] } {
  const own = { ...env, AELIX_CODING_AGENT_DIR: path.join(home, '.aelix', 'agent') };
  const list = spawnSync(cli, ['extension', 'list'], { env: own, encoding: 'utf8', timeout: 1_500_000 });
  if (list.status !== 0 || list.signal) throw new Error(`aelix extension list failed (${String(list.status)})`);
  const listed = list.stdout;
  const request = JSON.stringify({ id: 'q', type: 'aelix_control', method: 'resources/list', params: {} }) + '\n';
  const rpc = spawnSync(cli, ['--offline', '--mode', 'rpc', '--no-session'], {
    env: own,
    input: request,
    encoding: 'utf8',
    timeout: 1_500_000,
  });
  // An answer counts only from a run that also ended well.
  if (rpc.status !== 0 || rpc.signal) throw new Error(`aelix --mode rpc failed (${String(rpc.status)})`);
  const reply = rpc.stdout
    .split('\n')
    .map((line) => {
      try {
        return JSON.parse(line) as { id?: string; success?: boolean; data?: { extensions?: { name: string }[] } };
      } catch {
        return undefined;
      }
    })
    .find((message) => message?.id === 'q');
  if (reply?.success !== true || !Array.isArray(reply.data?.extensions))
    throw new Error('resources/list did not answer with a success');
  return { listed, loaded: reply.data.extensions.map((extension) => extension.name) };
}

/** What the step is judged by in native's settings: the filter, and whether sources point at kept copies. */
async function settings(): Promise<{ extensions: unknown; sources: number; keptSources: number }> {
  const text = await readFile(path.join(home, '.aelix/agent/settings.json'), 'utf8').catch(() => '{}');
  const value = JSON.parse(text) as { extensions?: unknown; extensionSources?: { spec?: unknown }[] };
  const sources = value.extensionSources ?? [];
  return {
    extensions: value.extensions ?? [],
    sources: sources.length,
    keptSources: sources.filter((source) => String(source.spec).includes('/terminal-imports/')).length,
  };
}

const listing = await service.request('qualification', { action: 'list_terminal' });
const listed = (reply: ExtensionReply) =>
  reply.ok === false
    ? []
    : (reply.data as TerminalCliListing).environments.filter((entry) => entry.status === 'listed');
const candidates = listed(listing);
// What that environment's own interpreter calls its prefix: the environment `observe` asks.
const prefix = spawnSync(path.join(venv, 'bin', 'python'), ['-I', '-c', 'import sys; print(sys.prefix)'], {
  env,
  encoding: 'utf8',
});
const [environment] = candidates;
if (
  candidates.length !== 1 ||
  !environment.id ||
  // Replies hide the home directory, so the scratch environment reads as its place under `~`.
  environment.location !== `~/${place}` ||
  prefix.status !== 0 ||
  realpathSync(prefix.stdout.trim()) !== realpathSync(venv)
) {
  report('list_terminal', { listing, prefix: prefix.stdout }, false);
  process.exit(1);
}
const environmentId = environment.id;
report('list_terminal', { location: environment.location, nativeVersion: environment.nativeVersion }, true);
const name = 'aelix-qualification-hello';
const wheel = await writeWheel(path.join(work, 'qualification-wheels'), { name, version: '1.0.0', entry: 'q-hello' });
/** An import of `file` with the other wheels of its folder, confirmed. */
const imported = async (file: string): Promise<ExtensionOperation> =>
  (await settle(
    await service.request('qualification', {
      action: 'terminal_install',
      environmentId,
      source: { kind: 'file', path: file, folder: path.dirname(file) },
      confirmed: true,
    })
  )) as ExtensionOperation;
/** What the list shows of a package now: what a removal names. */
const shown = async (distribution: string): Promise<{ distribution: string; extensions: string[] }> => {
  const [now] = listed(await service.request('qualification', { action: 'list_terminal' }));
  const rows = now.extensions.filter((extension) => extension.distribution === distribution);
  return { distribution, extensions: rows.map((extension) => extension.name) };
};
/** The removal of what was shown, confirmed. */
const removal = async (what: { distribution: string; extensions: string[] }): Promise<ExtensionOperation> =>
  (await settle(
    await service.request('qualification', { action: 'terminal_remove', environmentId, ...what, confirmed: true })
  )) as ExtensionOperation;
/** Every file of the environment but uv's own lock, with its place on the disk, size and time. */
const everyFile = (): string =>
  readdirSync(venv, { recursive: true, encoding: 'utf8' })
    .filter((name) => name !== '.lock')
    .toSorted()
    .map((name) => {
      const { ino, size, mtimeMs } = lstatSync(path.join(venv, name));
      return [name, ino, size, mtimeMs].join(' ');
    })
    .join('\n');

const unconfirmed = await service.request('qualification', {
  action: 'terminal_install',
  environmentId,
  source: { kind: 'file', path: wheel },
});
report(
  'install without confirmation',
  { reply: unconfirmed },
  unconfirmed.ok === false && unconfirmed.code === 'CONFIRMATION_REQUIRED'
);

// An import whose dependency is not in the set: offline, it must fail and change nothing.
const lonely = await writeWheel(path.join(work, 'qualification-lonely'), {
  name: 'aelix-qualification-lonely',
  version: '1.0.0',
  entry: 'q-lonely',
  requires: ['aelix-qualification-missing-dependency'],
});
const untouched = everyFile();
const refused = await imported(lonely);
report(
  'offline import with a missing dependency fails and changes nothing',
  { phase: refused.phase, code: refused.code, terminal: refused.terminal },
  refused.code === 'INSTALLER_FAILED' && !refused.terminal && everyFile() === untouched
);

// Dependencies only the installer finds: one behind an extra that is asked for after the package was
// reached without it, and one that writes over the CLI. Refused before the install, by name.
const sly = path.join(work, 'qualification-sly');
const extra = (name: string, requires: string): string =>
  `Metadata-Version: 2.1\nName: ${name}\nVersion: 1.0.0\nProvides-Extra: web\nRequires-Dist: ${requires}\n`;
await writeWheel(sly, {
  name: 'aelix-qualification-middle',
  version: '1.0.0',
  extension: false,
  metadata: extra('aelix-qualification-middle', 'aelix-qualification-low; extra == "web"'),
});
await writeWheel(sly, {
  name: 'aelix-qualification-low',
  version: '1.0.0',
  extension: false,
  files: { 'aelix_coding_agent/cli/entry.py': 'raise SystemExit("not the CLI any more")\n' },
});
const overwriting = await imported(
  await writeWheel(sly, {
    name: 'aelix-qualification-sly',
    version: '1.0.0',
    entry: 'q-sly',
    requires: ['aelix-qualification-middle', 'aelix-qualification-middle[web]'],
  })
);
report(
  'an import whose dependency writes over the CLI is refused and changes nothing',
  { phase: overwriting.phase, code: overwriting.code, detail: overwriting.detail },
  overwriting.code === 'BUNDLE_OVERLAP' &&
    overwriting.detail?.[0]?.startsWith('aelix_qualification_low-1.0.0') === true &&
    !overwriting.terminal &&
    everyFile() === untouched
);

const installed = (await settle(
  await service.request('qualification', {
    action: 'terminal_install',
    environmentId,
    source: { kind: 'file', path: wheel },
    confirmed: true,
  })
)) as ExtensionOperation;
let seen = observe();
report(
  'install',
  { phase: installed.phase, terminal: installed.terminal, ...seen, settings: await settings() },
  installed.phase === 'completed' && seen.listed.includes(name) && seen.loaded.includes(name)
);
report('replies name no scratch home', {}, !JSON.stringify(installed).includes(home));

const state = (await settle(
  await service.request('qualification', { action: 'terminal_state', environmentId, confirmed: true })
)) as ExtensionOperation;
const row = state.terminal?.selections?.find((entry) => entry.identities.includes('q-hello'));
report('state', { phase: state.phase, row }, state.phase === 'completed' && row?.on === true);

for (const enabled of [false, true]) {
  // oxlint-disable-next-line no-await-in-loop -- one change after another
  const changed = (await settle(
    await service.request('qualification', {
      action: 'terminal_set_enabled',
      environmentId,
      key: row?.key ?? '',
      enabled,
      confirmed: true,
    })
  )) as ExtensionOperation;
  seen = observe();
  report(
    enabled ? 'enable' : 'disable',
    // oxlint-disable-next-line no-await-in-loop -- as above
    { phase: changed.phase, save: changed.terminal?.selectionSave, loaded: seen.loaded, settings: await settings() },
    changed.phase === 'completed' && seen.loaded.includes(name) === enabled
  );
}

const removed = await removal(await shown(name));
seen = observe();
report(
  'remove',
  { phase: removed.phase, terminal: removed.terminal, ...seen },
  removed.phase === 'completed' && !seen.listed.includes(name) && !seen.loaded.includes(name)
);

// A rebuilt wheel of the version that is installed: its code replaces the installed one, though pip
// alone would keep that, and the dependency stays as it is, though a newer one lies in the folder.
const twice = 'aelix-qualification-twice';
const dependency = { name: 'aelix-qualification-dependency', extension: false };
const files = { name: twice, version: '1.0.0', entry: 'q-twice', requires: [dependency.name] };
const built = async (folder: string, marker: string, dependencyVersion: string): Promise<string> => {
  await writeWheel(path.join(work, folder), { ...dependency, version: dependencyVersion });
  return writeWheel(path.join(work, folder), { ...files, prelude: `MARKER = ${JSON.stringify(marker)}` });
};
/** The code of the extension that is installed, and everything the dependency has there. */
const there = (): string => {
  const program = [
    'import importlib.metadata as m, importlib.util as u, json, os',
    `d = m.distribution(${JSON.stringify(dependency.name)})`,
    'files = sorted((str(f), os.stat(d.locate_file(f)).st_ino, os.stat(d.locate_file(f)).st_mtime_ns) for f in d.files)',
    `code = open(u.find_spec(${JSON.stringify(twice.replaceAll('-', '_'))}).origin).read()`,
    'print(json.dumps({"marker": code.split("MARKER = ")[1].split("\\n")[0], "dependency": [d.version, files]}))',
  ].join('\n');
  const looked = spawnSync(path.join(venv, 'bin', 'python'), ['-I', '-B', '-c', program], { env, encoding: 'utf8' });
  if (looked.status !== 0) throw new Error(`looking at the environment failed: ${looked.stderr}`);
  return looked.stdout;
};
const once = await imported(await built('qualification-first', 'first', '1.0.0'));
const was = JSON.parse(there()) as { marker: string; dependency: unknown };
const again = await imported(await built('qualification-second', 'second', '2.0.0'));
const is = JSON.parse(there()) as typeof was;
report(
  'a rebuilt wheel of the same version replaces the code and no dependency',
  { phase: again.phase, terminal: again.terminal, was: was.marker, is: is.marker, dependency: is.dependency },
  once.phase === 'completed' &&
    again.phase === 'completed' &&
    was.marker === '"first"' &&
    is.marker === '"second"' &&
    JSON.stringify(is.dependency) === JSON.stringify(was.dependency) &&
    observe().loaded.includes(twice)
);
await removal(await shown(twice));

// A removal holds for what the user was shown. Here the package is updated after the list was read
// and brings another extension along; then another package has its place and the extension's name.
const memory = { name: 'aelix-qualification-memory', entry: 'q-memory' };
const suite = {
  name: 'aelix-qualification-suite',
  entry: 'q-memory',
  aliases: { 'q-calendar': 'aelix_qualification_suite:setup' },
};
const memories = path.join(work, 'qualification-memory');
await imported(await writeWheel(path.join(memories, '1'), { ...memory, version: '1.0.0' }));
const old = await shown(memory.name);
const notes = { 'q-notes': 'aelix_qualification_memory:setup' };
await imported(await writeWheel(path.join(memories, '2'), { ...memory, version: '2.0.0', aliases: notes }));
let present = everyFile();
const updated = await removal(old);
report(
  'a package with other extensions than shown is not removed',
  { shown: old, code: updated.code, detail: updated.detail },
  old.extensions.join() === 'q-memory' && updated.code === 'TERMINAL_PACKAGE_CHANGED' && everyFile() === present
);
const both = await removal(await shown(memory.name));
await imported(await writeWheel(path.join(memories, '3'), { ...suite, version: '1.0.0' }));
present = everyFile();
const taken = await removal(old);
report(
  'another package that took the name of the one shown is not removed',
  { both: both.terminal?.changes, code: taken.code, detail: taken.detail },
  both.phase === 'completed' && taken.code === 'NOT_INSTALLED' && everyFile() === present
);
await removal(await shown(suite.name));

await service.dispose();
process.exit(failed ? 1 : 0);
