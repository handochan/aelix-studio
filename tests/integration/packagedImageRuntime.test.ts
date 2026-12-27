import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildStudioAelixLaunch } from '../../packages/web-host/src/studio-auth/runtime';
import { prepareRuntime } from '../fixtures/running-input-images/packaged/runtime.mjs';

const python = process.platform === 'win32' ? ['python.exe'] : ['bin', 'python3'];
/** Stands in for the bundled launcher and reports how it was started. */
const bundledLauncher = `import json, os, sys
print(json.dumps({"argv": sys.argv, "python": sys.executable, "writes": os.environ["STUDIO_FIXTURE_WRITES"]}))
`;
const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// The packaged image suite runs only on request, so this checks its launch in every PR.
describe('runtime of the packaged image suite', () => {
  let root: string;
  let bundle: string;
  let directory: string;

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'image-suite-')));
    bundle = path.join(root, 'bundle');
    directory = path.join(root, 'runtime');
    for (const name of ['python/bin', 'adapter-site', 'native-site']) {
      fs.mkdirSync(path.join(bundle, name), { recursive: true });
    }
    fs.writeFileSync(path.join(bundle, 'python', ...python), '', { mode: 0o755 });
    fs.writeFileSync(path.join(bundle, 'adapter-site/kept.txt'), 'bundle');
    fs.mkdirSync(path.join(bundle, 'adapter-site/aelix_acp'));
    fs.writeFileSync(path.join(bundle, 'adapter-site/aelix_acp/session.py'), 'class Session:\n    rpc = None\n');
    fs.writeFileSync(path.join(bundle, 'launch.cjs'), 'bundled loader');
    fs.writeFileSync(path.join(bundle, 'launch.py'), bundledLauncher);
    fs.writeFileSync(
      path.join(bundle, 'manifest.json'),
      JSON.stringify({
        schema: 'aelix.studio-preview.runtime/1',
        target: `${process.platform}-${process.arch}`,
        recipeSha256: { 'launch.py': 'bundled', 'launch.cjs': 'bundled' },
      })
    );
    vi.stubEnv('AELIX_STUDIO_RUNTIME', directory);
    vi.stubEnv('AELIX_CODING_AGENT_DIR', path.join(root, 'agent'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const prepare = () =>
    prepareRuntime({
      bundle,
      directory,
      acpArguments: ['--model=fixture'],
      environment: { STUDIO_FIXTURE_WRITES: 'writes.jsonl' },
    });

  it('is started by Studio as its builtin Aelix, in the only form that the Host accepts', () => {
    const runtime = prepare();
    const launch = JSON.parse(buildStudioAelixLaunch(path.join(root, 'studio'))!);
    const launcher = path.join(directory, 'launch.py');
    expect(launch.command).toBe(path.join(directory, 'python', ...python));
    expect(launch.args).toEqual(['-I', '-S', '-B', '-X', 'utf8', launcher, 'acp', '--profile', 'coding']);
    // The acceptance launcher adds its own arguments, because Studio passes none from outside.
    expect(JSON.parse(fs.readFileSync(path.join(directory, 'acceptance.json'), 'utf8'))).toEqual({
      bundle,
      acpArguments: ['--model=fixture'],
      environment: { STUDIO_FIXTURE_WRITES: 'writes.jsonl' },
    });
    const { recipeSha256 } = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
    expect(recipeSha256['launch.py']).toBe(sha256(launcher));
    expect(fs.readFileSync(launcher, 'utf8')).toContain('def observe_acp(');
    runtime.detach();
  });

  it('starts the bundled launcher with the arguments and the environment of the suite', () => {
    prepare();
    const { args } = JSON.parse(buildStudioAelixLaunch(path.join(root, 'studio'))!);
    const interpreter = process.platform === 'win32' ? 'python' : 'python3';
    const { argv, python: executable, writes } = JSON.parse(execFileSync(interpreter, args, { encoding: 'utf8' }));
    // ACP starts native through the acceptance launcher too, which then redirects the provider.
    const native = ['-I', '-S', '-B', '-Xutf8', path.join(directory, 'launch.py'), 'native'];
    expect(argv).toEqual([
      path.join(bundle, 'launch.py'),
      'acp',
      '--aelix',
      executable,
      ...native.map((argument) => `--aelix-arg=${argument}`),
      '--profile',
      'coding',
      '--model=fixture',
    ]);
    expect(writes).toBe('writes.jsonl');
  });

  it('leaves the bundle as it was when the profile is removed', () => {
    const runtime = prepare();
    expect(fs.readFileSync(path.join(directory, 'adapter-site/kept.txt'), 'utf8')).toBe('bundle');
    runtime.detach();
    // Only copies stay, so nothing in the profile leads into the bundle.
    expect(fs.readdirSync(directory).toSorted()).toEqual([
      'acceptance.json',
      'launch.cjs',
      'launch.py',
      'manifest.json',
    ]);
    fs.rmSync(directory, { recursive: true });
    expect(fs.readFileSync(path.join(bundle, 'adapter-site/kept.txt'), 'utf8')).toBe('bundle');
    expect(fs.readFileSync(path.join(bundle, 'launch.py'), 'utf8')).toBe(bundledLauncher);
  });
});
