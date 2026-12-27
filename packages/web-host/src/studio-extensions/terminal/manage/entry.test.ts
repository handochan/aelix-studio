/**
 * The start of the user's CLI with a real Python (Studio #165, round 3 of #171): what runs is
 * bound to the selected environment before any of its code runs, in a venv with linked and
 * with copied interpreters (on Windows the one kind `venv` makes there). A `.pth` file adds a
 * directory outside the environment, as pipx's shared libraries do. The fake CLI of
 * `run.test.ts` cannot show any of this: Python decides it.
 */
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runToExit, spawnChild } from '../../process';
import { ExtensionFailure } from '../../types';
import { bindTarget, cliArguments, ELSEWHERE_EXIT, PROBE_SOURCE, type TerminalContext } from './run';
import type { TerminalTarget } from './target';

const PYTHON = ['python3', 'python'].find(
  (name) => spawnSync(name, ['-c', 'import sys; assert sys.version_info >= (3, 9)']).status === 0
);

const WINDOWS = process.platform === 'win32';
/** What a process needs to start at all: nothing on POSIX, the system's place on Windows. */
const SYSTEM: Record<string, string> = WINDOWS
  ? Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          /^(SystemRoot|SystemDrive|windir)$/i.test(entry[0]) && entry[1] !== undefined
      )
    )
  : { PATH: '/usr/bin:/bin' };

describe.skipIf(!PYTHON)('starting the CLI with a real Python', () => {
  let scratch = '';
  beforeAll(async () => {
    scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-terminal-entry-')));
  });
  afterAll(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  /** A venv (linked or copied interpreter) with a CLI module in its site and one outside it on a `.pth`. */
  const venv = async (mode: '--symlinks' | '--copies') => {
    const root = path.join(scratch, `env ${mode.slice(2)}`);
    const made = spawnSync(PYTHON ?? '', ['-m', 'venv', '--without-pip', mode, root]);
    // Some Python builds (macOS framework builds) cannot copy their interpreter: nothing to test there.
    if (made.status !== 0) return undefined;
    const bin = path.join(root, WINDOWS ? 'Scripts' : 'bin');
    const interpreter = path.join(bin, WINDOWS ? 'python.exe' : 'python');
    const site = await realpath(
      spawnSync(interpreter, ['-I', '-c', 'import sysconfig; print(sysconfig.get_paths()["purelib"])'])
        .stdout.toString()
        .trim()
    );
    await mkdir(path.join(site, 'aelix_fake'));
    await writeFile(path.join(site, 'aelix_fake', '__init__.py'), '');
    await writeFile(
      path.join(site, 'aelix_fake', 'cli.py'),
      'import sys\ndef main():\n    print("ran", sys.argv[1:])\n    return 0\n'
    );
    const outside = path.join(scratch, `outside ${mode.slice(2)}`);
    const marker = path.join(outside, 'IMPORTED');
    await mkdir(path.join(outside, 'elsewhere_cli'), { recursive: true });
    await writeFile(
      path.join(outside, 'elsewhere_cli', '__init__.py'),
      `open(${JSON.stringify(marker)}, "w").close()\ndef main():\n    return 0\n`
    );
    await writeFile(path.join(site, 'outside.pth'), outside + '\n');
    const realRoot = await realpath(root);
    const target = (overrides: Partial<TerminalTarget> = {}): TerminalTarget => ({
      id: '0'.repeat(32),
      root: realRoot,
      bin,
      cli: path.join(bin, WINDOWS ? 'aelix.exe' : 'aelix'),
      interpreter,
      entry: { module: 'aelix_fake.cli', attribute: 'main' },
      extensions: [],
      complete: true,
      identity: '',
      fingerprint: '',
      site,
      agentDirectory: path.join(scratch, 'agent'),
      hasPip: true,
      ...overrides,
    });
    return { target, marker };
  };

  const start = (target: TerminalTarget) =>
    runToExit(
      spawnChild,
      {
        command: target.interpreter,
        args: cliArguments(target, ['extension', 'list']),
        env: SYSTEM,
        cwd: scratch,
      },
      { timeoutMs: 30_000 }
    );
  const context = (): TerminalContext =>
    ({
      spawn: spawnChild,
      platform: process.platform,
      base: SYSTEM,
      timeouts: { installerMs: 30_000, verifyMs: 30_000 },
    }) as unknown as TerminalContext;

  it('refuses an interpreter that stands outside any environment', async () => {
    // The place looks like an environment, but no pyvenv.cfg makes it one.
    const root = path.join(scratch, 'no environment');
    const bin = path.join(root, WINDOWS ? 'Scripts' : 'bin');
    await mkdir(bin, { recursive: true });
    const base = spawnSync(PYTHON ?? '', ['-c', 'import sys; print(sys.executable)'])
      .stdout.toString()
      .trim();
    const probe = [
      'import sys',
      `sys.executable = ${JSON.stringify(path.join(bin, WINDOWS ? 'python.exe' : 'python'))}`,
      PROBE_SOURCE,
    ].join('\n');
    const answer = spawnSync(base, ['-I', '-S', '-B', '-c', probe], { env: SYSTEM, encoding: 'utf8' });
    expect(JSON.parse(answer.stdout)).toMatchObject({ prefix: root, venv: false });
  });

  // Links need a privilege on Windows; its interpreter there is a copy that starts the base one.
  for (const mode of WINDOWS ? (['--copies'] as const) : (['--symlinks', '--copies'] as const)) {
    describe(`a venv made with ${mode}`, () => {
      let created: Awaited<ReturnType<typeof venv>>;
      beforeAll(async () => {
        created = await venv(mode);
      }, 60_000);
      const made = {
        target: (overrides?: Partial<TerminalTarget>) => {
          if (!created) throw new Error('no venv');
          return created.target(overrides);
        },
        get marker() {
          return created?.marker ?? '';
        },
      };
      const skip = (): boolean => created === undefined;

      it('runs the CLI module of the environment, with its arguments', async (test) => {
        if (skip()) test.skip();
        const result = await start(made.target());
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("ran ['extension', 'list']");
      });

      it('finds its site directory with the site.py of Debian and Ubuntu', async (test) => {
        if (skip()) test.skip();
        // Theirs names site-packages only while sys.prefix differs from the base. With -S both are
        // the base until something sets the prefix, as site.venv() does when the CLI starts.
        const debian = [
          'import site, sys',
          'plain = site.getsitepackages',
          'def patched(prefixes=None):',
          '    paths = plain(prefixes)',
          '    if sys.base_prefix != sys.prefix:',
          '        return paths',
          '    return [path.replace("site-packages", "dist-packages") for path in paths]',
          'site.getsitepackages = patched',
          PROBE_SOURCE,
        ].join('\n');
        const { interpreter, site } = made.target();
        const answer = spawnSync(interpreter, ['-I', '-S', '-B', '-c', debian], { env: SYSTEM, encoding: 'utf8' });
        const { purelib, platlib } = JSON.parse(answer.stdout) as { purelib: string; platlib: string };
        // The first or the last of the paths, as `bindTarget` takes them: Debian's own site.py names
        // more directories after it, and on Windows the environment itself comes before it.
        const real = (place: string): Promise<string> => realpath(place).catch(() => place);
        expect(await Promise.all([purelib, platlib].map(real))).toContain(await real(site));
      });

      it('refuses a module from outside the environment before any of it runs', async (test) => {
        if (skip()) test.skip();
        const result = await start(made.target({ entry: { module: 'elsewhere_cli', attribute: 'main' } }));
        expect(result.code).toBe(ELSEWHERE_EXIT);
        await expect(access(made.marker)).rejects.toThrow();
      });

      it('refuses an interpreter whose active prefix is not the selected environment', async (test) => {
        if (skip()) test.skip();
        const result = await start(made.target({ root: scratch }));
        expect(result.code).toBe(ELSEWHERE_EXIT);
        expect(result.output).toContain('does not run the selected environment');
      });

      it('binds the target to what that interpreter says it runs', async (test) => {
        if (skip()) test.skip();
        const work = await mkdtemp(path.join(scratch, 'work '));
        await expect(bindTarget(context(), made.target(), work)).resolves.toBeUndefined();
        const other = bindTarget(context(), made.target({ root: path.join(scratch, 'elsewhere') }), work);
        await expect(other).rejects.toBeInstanceOf(ExtensionFailure);
      });
    });
  }
});
