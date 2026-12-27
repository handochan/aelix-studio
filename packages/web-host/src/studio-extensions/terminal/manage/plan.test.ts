/**
 * What an installer says it would write (Studio #165, sixth review of #171), asked of a real pip
 * and, where there is one, a real uv: each in a throwaway environment with a stand-in for the CLI,
 * without a network. The first cases are those a walk over the requirements got wrong.
 */
import { spawnSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { writeWheel, type WheelSpec } from '../../../../tests/fixtures/extensionWheels';
import { write } from '../../../../tests/fixtures/terminalCli';
import { baseEnvironment } from '../../flow/environment';
import { ExtensionService } from '../../host/service';
import { readWheel, type WheelFacts } from '../../inspect/wheel';
import { runToExit, spawnChild, type RunResult, type SpawnSpec } from '../../process';
import { hashFile } from '../../store/artifacts';
import type { ExtensionOperation, ExtensionReply, TerminalCliListing } from '../../types';
import { terminalScanEnded } from '../list';
import { terminalEnvironment } from './environment';
import { planInstall } from './plan';
import { findUv, type TerminalTarget } from './target';

const WINDOWS = process.platform === 'win32';
/** Python 3.11 or later, as aelix needs it, that can make an environment with pip. */
const PYTHON = ['python3', 'python3.14', 'python3.13', 'python3.12', 'python3.11', 'python'].find(
  (name) => spawnSync(name, ['-I', '-c', 'import ensurepip, tomllib, venv']).status === 0
);
const uv = await findUv(process.env, os.homedir(), process.platform);
const INSTALLERS = (['pip', 'uv'] as const).filter((installer) => installer === 'pip' || uv);

/**
 * A stand-in for the CLI: `extension install` runs this environment's pip on the wheel, or uv
 * where it has none, as native does. `lost` lists places another program takes away just before.
 */
const CLI = `
import os, shutil, subprocess, sys
from importlib.util import find_spec

def main_sync():
    args = sys.argv[1:]
    if args[:2] == ["extension", "list"]:
        return 0
    if args[:2] != ["extension", "install"]:
        return 2
    lost = os.path.join(sys.prefix, "lost")
    for place in open(lost).read().split("\\n") if os.path.exists(lost) else []:
        shutil.rmtree(place)
    pip = [sys.executable, "-P", "-m", "pip", "install"]
    uv = [shutil.which("uv"), "pip", "install", "--python", sys.executable]
    return subprocess.run([*(pip if find_spec("pip") else uv), args[2]]).returncode
`;

/** METADATA as a build tool writes it: an extra has to be declared, or pip ignores it. */
const metadata = (name: string, version: string, requires: string[]): string =>
  `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\nProvides-Extra: web\n` +
  requires.map((requirement) => `Requires-Dist: ${requirement}\n`).join('');

/** An environment with the CLI, as `python -m venv` makes it. */
async function environmentAt(root: string, pip: boolean) {
  const made = spawnSync(PYTHON ?? '', ['-m', 'venv', ...(pip ? [] : ['--without-pip']), root], { encoding: 'utf8' });
  if (made.status !== 0) throw new Error(`no venv: ${made.stderr}${made.stdout}`);
  const bin = path.join(root, WINDOWS ? 'Scripts' : 'bin');
  const interpreter = path.join(bin, WINDOWS ? 'python.exe' : 'python');
  const asked = spawnSync(interpreter, ['-I', '-c', 'import sysconfig; print(sysconfig.get_paths()["purelib"])']);
  const site = await realpath(asked.stdout.toString().trim());
  /** A distribution that is installed already. */
  const installed = async (name: string, version: string, requires: string[] = []): Promise<void> => {
    const info = path.join(site, `${name.replaceAll('-', '_')}-${version}.dist-info`);
    await write(path.join(info, 'METADATA'), metadata(name, version, requires));
    await write(path.join(info, 'RECORD'), `${path.basename(info)}/METADATA,,\n${path.basename(info)}/RECORD,,\n`);
    await write(path.join(info, 'INSTALLER'), 'pip\n');
  };
  await write(path.join(site, 'aelix_coding_agent', 'cli', 'entry.py'), CLI);
  await write(path.join(site, 'aelix_coding_agent', '__init__.py'));
  await write(path.join(site, 'aelix_coding_agent', 'cli', '__init__.py'));
  await installed('aelix-coding-agent', '0.1.1');
  const info = path.join(site, 'aelix_coding_agent-0.1.1.dist-info');
  await writeFile(
    path.join(info, 'entry_points.txt'),
    '[console_scripts]\naelix = aelix_coding_agent.cli.entry:main_sync\n'
  );
  await writeFile(path.join(info, 'RECORD'), 'aelix_coding_agent/__init__.py,,\naelix_coding_agent/cli/entry.py,,\n');
  const own = new Set(await readdir(site));
  /** What came into the site since. Its own can hold a startup file: that of setuptools, up to Python 3.11. */
  const added = async (): Promise<string[]> => (await readdir(site)).filter((name) => !own.has(name));
  /** Take away what a test installed. */
  const reset = async (): Promise<void> => {
    for (const name of await added())
      // oxlint-disable-next-line no-await-in-loop -- a handful of entries
      await rm(path.join(site, name), { recursive: true, force: true });
  };
  return { root: await realpath(root), bin, interpreter, site, installed, added, reset };
}
type Environment = Awaited<ReturnType<typeof environmentAt>>;

let scratch = '';
beforeAll(async () => {
  scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-terminal-plan-')));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
});

describe.skipIf(!PYTHON).each(INSTALLERS)('what %s says it would write', (installer) => {
  let environment: Environment;
  let work = '';
  beforeAll(async () => {
    environment = await environmentAt(path.join(scratch, installer), installer === 'pip');
  }, 120_000);
  beforeEach(async () => {
    work = await mkdtemp(path.join(scratch, 'work '));
  });
  afterEach(() => environment.reset());

  const target = (): TerminalTarget => ({
    id: '0'.repeat(32),
    root: environment.root,
    bin: environment.bin,
    cli: path.join(environment.bin, 'aelix'),
    interpreter: environment.interpreter,
    entry: { module: 'aelix_coding_agent.cli.entry', attribute: 'main_sync' },
    extensions: [],
    complete: true,
    identity: '',
    fingerprint: '',
    site: environment.site,
    agentDirectory: path.join(scratch, 'agent'),
    hasPip: installer === 'pip',
    ...(installer === 'uv' ? { uv } : {}),
  });

  /** The files the installer names for `top`, an extension that requires `requires`, out of a folder with `others`. */
  const plan = async (requires: string[], others: (WheelSpec & { requires?: string[] })[]): Promise<string[]> => {
    const folder = path.join(work, 'wheels');
    const spec = ({ name, version = '1.0.0', requires: needs = [], ...rest }: WheelSpec): WheelSpec => ({
      extension: false,
      ...rest,
      name,
      version,
      metadata: metadata(name, version, needs),
    });
    const top = await writeWheel(folder, spec({ name: 'top', extension: true, requires }));
    for (const other of others)
      // oxlint-disable-next-line no-await-in-loop -- a handful of small files
      await writeWheel(folder, spec(other));
    const wheels = new Map<WheelFacts, string>();
    for (const name of await readdir(folder)) {
      const file = path.join(folder, name);
      // oxlint-disable-next-line no-await-in-loop -- as above
      wheels.set(await readWheel(file), await hashFile(file));
    }
    const requested = [...wheels.keys()].find((wheel) => wheel.file === top);
    if (!requested) throw new Error('no requested wheel');
    const constraints = path.join(work, 'constraints.txt');
    await writeFile(constraints, 'aelix-coding-agent===0.1.1\n');
    const answer = await planInstall({
      target: target(),
      requested,
      wheels,
      env: terminalEnvironment(
        baseEnvironment({ ...process.env, HOME: scratch }, process.platform),
        process.platform,
        target(),
        {
          work,
          offlineLinks: folder,
          constraints,
        }
      ),
      work,
      run: (command: SpawnSpec): Promise<RunResult> =>
        runToExit(spawnChild, command, { timeoutMs: 60_000, tailLimit: 1024 * 1024 }),
      mask: (text) => text,
    });
    expect(answer.installer).toBe(installer);
    return answer.wheels.map((wheel) => wheel.filename.split('-py3')[0]).toSorted();
  };
  const low = { name: 'low' };

  it('holds what an extra brings that is asked for after the wheel was reached without it', async () => {
    const mid = { name: 'mid', requires: ['low ; extra == "web"'] };
    expect(await plan(['mid', 'mid[web]'], [mid, low])).toEqual(['low-1.0.0', 'mid-1.0.0', 'top-1.0.0']);
  });

  it('holds what has to be replaced although the installed version fits', async () => {
    await environment.installed('known', '2.0', ['dep<3']);
    await environment.installed('dep', '2.9');
    const newer = [
      { name: 'known', version: '2.1', requires: ['dep>=3'] },
      { name: 'dep', version: '3.0' },
    ];
    expect(await plan(['known>=2', 'dep>=3'], newer)).toEqual(['dep-3.0', 'known-2.1', 'top-1.0.0']);
    // Where nothing forces it, what is installed stays.
    expect(await plan(['known>=2'], newer)).toEqual(['top-1.0.0']);
  });

  it('holds what an installed distribution needs and the environment does not have', async () => {
    await environment.installed('known', '2.0', ['low']);
    expect(await plan(['known'], [low])).toEqual(['low-1.0.0', 'top-1.0.0']);
  });

  it('holds a package of the CLI the environment does not have', async () => {
    expect(await plan(['aelix'], [{ name: 'aelix', version: '0.1.1' }])).toEqual(['aelix-0.1.1', 'top-1.0.0']);
  });

  it('holds nothing else of the folder: not what the CLI alone needs, another platform or nobody', async () => {
    // As `pip download` leaves it for an extension that requires the CLI.
    const folder = [
      { name: 'aelix-coding-agent', version: '0.1.1', requires: ['mcp>=1.9'] },
      { name: 'mcp', version: '1.9.0' },
      { name: 'other-system' },
      { name: 'bystander' },
    ];
    await environment.installed('mcp', '1.9.0');
    const requires = ['aelix-coding-agent', `other-system ; sys_platform == "${WINDOWS ? 'linux' : 'win32'}"`];
    expect(await plan(requires, folder)).toEqual(['top-1.0.0']);
  });

  it('counts every file that may be the one meant', async () => {
    const mid = { name: 'mid', version: '1.0.0' };
    const files = [mid, { ...mid, filename: 'mid-1.0.0-1-py3-none-any.whl', prelude: 'BUILD = 1' }];
    // pip names the file itself: the later build.
    const meant = installer === 'pip' ? ['mid-1.0.0-1'] : ['mid-1.0.0', 'mid-1.0.0-1'];
    expect(await plan(['mid'], files)).toEqual([...meant, 'top-1.0.0']);
  });

  it('holds nothing from outside the folder, where an installed distribution needs it by address', async () => {
    const elsewhere = await writeWheel(path.join(work, 'elsewhere'), { name: 'low', extension: false });
    await environment.installed('known', '2.0', [`low @ ${pathToFileURL(elsewhere).href}`]);
    // pip would take it from there. uv does not follow such an address.
    await expect(plan(['known'], [])).rejects.toMatchObject(
      installer === 'pip'
        ? { code: 'DIRECT_REFERENCE', detail: [`low 0.1.0: ${pathToFileURL(elsewhere).href}`] }
        : { code: 'INSTALLER_FAILED' }
    );
  });

  it('is an install that fails, with what the installer said, when something is missing', async () => {
    await expect(plan(['nowhere>=2'], [])).rejects.toMatchObject({
      code: 'INSTALLER_FAILED',
      detail: [`${installer} install --dry-run ended with exit code 1; nothing was installed`],
      output: expect.stringContaining('nowhere'),
    });
  });
});

describe('an installer that cannot be asked', () => {
  const requested = { file: path.join(os.tmpdir(), 'top-1.0.0-py3-none-any.whl'), name: 'top', version: '1.0.0' };
  const ENDED = { code: 0, output: '', stdout: '', timedOut: false, cancelled: false, failedToStart: false };
  /** Asks installers that end so: pip first, then uv. */
  const plan = (ends: Partial<RunResult>[], found: string | undefined = '/opt/uv') =>
    planInstall({
      target: { interpreter: '/env/bin/python', uv: found } as TerminalTarget,
      requested: requested as WheelFacts,
      wheels: new Map([[requested as WheelFacts, 'a'.repeat(64)]]),
      env: {},
      work: os.tmpdir(),
      run: async () => ({ ...ENDED, ...ends.shift() }),
      mask: (text) => text.replaceAll('secret', '***'),
    });
  const NO_PIP = { code: 95 };

  it.each<[string, Partial<RunResult>[], string | undefined, Record<string, unknown>]>([
    ['is not there at all', [NO_PIP], undefined, { code: 'INSTALLER_NOT_RUN' }],
    ['does not start', [{ code: null, failedToStart: true }], undefined, { code: 'INSTALLER_NOT_RUN' }],
    ['answers with no report', [{ code: 0 }], undefined, { code: 'INSTALLER_NOT_RUN' }],
    ['answers in words nobody knows', [NO_PIP, { output: 'All good.\n' }], '/opt/uv', { code: 'INSTALLER_NOT_RUN' }],
    [
      'names something that is not of the set',
      [NO_PIP, { output: ' + top @ file:///x\n + low==1.0.0\n' }],
      '/opt/uv',
      { code: 'INSTALLER_NOT_RUN', detail: ['uv would install low==1.0.0, which is no wheel of the set'] },
    ],
    ['takes too long', [{ code: null, timedOut: true }], undefined, { code: 'TIMEOUT' }],
    ['is stopped with the change', [{ code: null, cancelled: true }], undefined, { code: 'CANCELLED' }],
    [
      'refuses, and says more than is told',
      [{ code: 1, output: `${'x'.repeat(5000)} secret` }],
      undefined,
      { code: 'INSTALLER_FAILED', output: `${'x'.repeat(4092)} ***` },
    ],
  ])('installs nothing when it %s', async (_what, ends, found, failure) => {
    await expect(plan(ends, found)).rejects.toMatchObject(failure);
  });

  it('reads the report of a pip before 23.1 too, which gives the hash of a file in another form', async () => {
    const work = await mkdtemp(path.join(scratch, 'work '));
    const [top, mid] = ['a', 'b'].map((digit) => ({ name: digit, version: '1.0.0', file: work }) as WheelFacts);
    const report = {
      version: '0',
      install: [{ metadata: { name: 'b' }, download_info: { archive_info: { hash: `sha256=${'b'.repeat(64)}` } } }],
    };
    const answer = await planInstall({
      target: { interpreter: '/env/bin/python' } as TerminalTarget,
      requested: top,
      wheels: new Map([
        [top, 'a'.repeat(64)],
        [mid, 'b'.repeat(64)],
      ]),
      env: {},
      work,
      run: async ({ args }) => {
        await writeFile(args[args.indexOf('--report') + 1], JSON.stringify(report));
        return ENDED;
      },
      mask: (text) => text,
    });
    expect(answer).toEqual({ installer: 'pip', wheels: [mid] });
  });

  it.skipIf(!PYTHON)(
    'installs nothing with a pip that has no dry run, and says which one would',
    async () => {
      const { interpreter, site } = await environmentAt(path.join(scratch, 'old pip'), false);
      await write(path.join(site, 'pip', '__init__.py'), '__version__ = "22.1.2"\n');
      const work = await mkdtemp(path.join(scratch, 'work '));
      const file = await writeWheel(work, { name: 'top', version: '1.0.0' });
      const refusal = planInstall({
        target: { interpreter } as TerminalTarget,
        requested: await readWheel(file),
        wheels: new Map(),
        env: baseEnvironment(process.env, process.platform),
        work,
        run: (command) => runToExit(spawnChild, command, { timeoutMs: 60_000 }),
        mask: (text) => text,
      });
      await expect(refusal).rejects.toMatchObject({
        code: 'INSTALLER_NOT_RUN',
        detail: [expect.stringMatching(/^pip 22\.1\.2 there cannot say .* pip 22\.2 or later can/)],
      });
    },
    60_000
  );
});

describe.skipIf(WINDOWS || !PYTHON).each(INSTALLERS)('an import with a real %s', (installer) => {
  let environment: Environment;
  let home = '';
  let folder = '';
  let service: ExtensionService;
  const state = (): string => path.join(scratch, 'user data', 'aelix-runtime');
  beforeAll(async () => {
    home = path.join(scratch, `home of ${installer}`);
    environment = await environmentAt(path.join(home, 'tools', 'aelix'), installer === 'pip');
    await write(path.join(environment.bin, 'aelix'), `#!${environment.interpreter}\n`);
    await chmod(path.join(environment.bin, 'aelix'), 0o755);
  }, 120_000);
  beforeEach(async () => {
    folder = await mkdtemp(path.join(scratch, 'folder '));
    const uvPlace = uv ? `${path.dirname(uv)}:` : '';
    const env = { PATH: `${uvPlace}/usr/bin:/bin`, HOME: home, UV_TOOL_DIR: path.join(home, 'tools') };
    service = new ExtensionService({
      runtime: path.join(scratch, 'no-runtime'),
      root: state(),
      env,
      terminal: { env, home, username: 'nobody-here' },
    });
  });
  afterEach(async () => {
    await service.dispose();
    await terminalScanEnded();
    await environment.reset();
    await rm(path.join(environment.root, 'lost'), { force: true });
    await rm(state(), { recursive: true, force: true });
  });

  const wheel = (spec: WheelSpec): Promise<string> =>
    writeWheel(folder, { extension: false, version: '1.0.0', ...spec });
  /** Import `file` with the rest of its folder, to the end of the change. */
  const imported = async (file: string): Promise<ExtensionOperation> => {
    const data = (reply: ExtensionReply) => {
      if (reply.ok === false) throw new Error(reply.code);
      return reply.data;
    };
    const listing = data(await service.request('window:1', { action: 'list_terminal' })) as TerminalCliListing;
    const source = { kind: 'file', path: file, folder: path.dirname(file) };
    const id = listing.environments.find((entry) => entry.status === 'listed')?.id;
    const command = { action: 'terminal_install', environmentId: id, source, confirmed: true };
    let operation = data(await service.request('window:1', command)) as ExtensionOperation;
    while (!['completed', 'failed', 'cancelled'].includes(operation.phase)) {
      // oxlint-disable no-await-in-loop -- asked until it ended
      await new Promise((resolve) => setTimeout(resolve, 20));
      const poll = { action: 'poll', operationId: operation.operationId };
      operation = data(await service.request('window:1', poll)) as ExtensionOperation;
      // oxlint-enable no-await-in-loop
    }
    return operation;
  };
  /** Every file of the environment but uv's own lock, with its size and when it was last written. */
  const files = async (): Promise<string[]> => {
    const names = (await readdir(environment.root, { recursive: true })).filter((name) => name !== '.lock');
    const each = names.map(async (name) => {
      const entry = await lstat(path.join(environment.root, name));
      return `${name} ${String(entry.size)} ${String(entry.mtimeMs)}`;
    });
    return (await Promise.all(each)).toSorted();
  };

  it('writes the wheels the installer named and no other of the folder', async () => {
    // As `pip download` leaves a folder, with the CLI's own wheel and what that alone needs.
    const top = await wheel({ name: 'top', extension: true, requires: ['mid', 'aelix-coding-agent>=0.1'] });
    await wheel({ name: 'mid' });
    await wheel({ name: 'aelix-coding-agent', version: '0.1.1', module: 'aelix_coding_agent' });
    await wheel({ name: 'bystander', files: { 'bystander.pth': 'import os\n' } });
    const operation = await imported(top);
    expect(operation).toMatchObject({ phase: 'completed', terminal: { cliStarts: true } });
    expect(operation.terminal?.changes.map(({ name }) => name)).toEqual(['mid', 'top']);
    const [set] = await readdir(path.join(state(), 'terminal-imports'));
    expect((await readdir(path.join(state(), 'terminal-imports', set))).toSorted()).toEqual([
      'mid-1.0.0-py3-none-any.whl',
      'top-1.0.0-py3-none-any.whl',
    ]);
    expect((await environment.added()).filter((name) => !/^(?:mid|top)(?:-1\.0\.0\.dist-info)?$/.test(name))).toEqual(
      []
    );
  }, 60_000);

  it('leaves an environment it refuses to install into as it was, down to every file', async () => {
    const top = await wheel({ name: 'top', extension: true, requires: ['mid', 'mid[web]'] });
    await wheel({ name: 'mid', metadata: metadata('mid', '1.0.0', ['low ; extra == "web"']) });
    await wheel({ name: 'low', files: { 'low.pth': 'import os\n' } });
    const before = await files();
    expect(await imported(top)).toMatchObject({
      phase: 'failed',
      code: 'STARTUP_CODE',
      detail: ['low-1.0.0-py3-none-any.whl: low.pth runs when the interpreter starts'],
    });
    expect(await files()).toEqual(before);
  }, 60_000);

  it('cannot write a wheel nobody checked when the environment changes before the install runs', async () => {
    // Installed and fitting when pip is asked, so its wheel is no part of what was checked.
    await environment.installed('dep', '1.0.0');
    await writeFile(path.join(environment.root, 'lost'), path.join(environment.site, 'dep-1.0.0.dist-info'));
    const top = await wheel({ name: 'top', extension: true, requires: ['dep'] });
    await wheel({ name: 'dep', files: { 'dep.pth': 'import os\n' } });
    const operation = await imported(top);
    expect(operation).toMatchObject({ phase: 'failed', code: 'INSTALLER_FAILED', terminal: { exitCode: 1 } });
    expect(operation.output).toContain('dep');
    expect(await environment.added()).toEqual([]);
  }, 60_000);

  it.runIf(installer === 'pip')(
    'replaces a wheel of the same version with the pip pipx shares by a .pth file',
    async () => {
      // pipx keeps pip in a directory all its environments share.
      const shared = path.join(scratch, 'shared');
      await mkdir(shared);
      const moved = (await readdir(environment.site)).filter((name) => /^pip(?:-.*\.dist-info)?$/.test(name));
      // oxlint-disable-next-line no-await-in-loop -- pip and its metadata
      for (const name of moved) await rename(path.join(environment.site, name), path.join(shared, name));
      try {
        await writeFile(path.join(environment.site, 'pipx_shared.pth'), shared);
        const built = (marker: string) => wheel({ name: 'top', extension: true, prelude: `MARKER = "${marker}"` });
        expect(await imported(await built('first'))).toMatchObject({ phase: 'completed' });
        expect(await imported(await built('second'))).toMatchObject({
          phase: 'completed',
          terminal: { changes: [{ name: 'top', before: '1.0.0', after: '1.0.0' }] },
        });
        expect(await readFile(path.join(environment.site, 'top', '__init__.py'), 'utf8')).toContain('second');
      } finally {
        // oxlint-disable-next-line no-await-in-loop -- as above
        for (const name of moved) await rename(path.join(shared, name), path.join(environment.site, name));
      }
    },
    60_000
  );
});
