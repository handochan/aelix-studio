import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import yaml from 'js-yaml';
import {
  qualifiedManifest,
  verifyPublishedAssets,
  writeBuildReceipt,
} from '../../scripts/studio-preview/packaging/releaseReceipt.mjs';

const projectRoot = resolve(__dirname, '../..');
const itWithBash = spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0 ? it : it.skip;

function readProjectFile(path: string): string {
  return readFileSync(resolve(projectRoot, path), 'utf8');
}

function yamlBlock(content: string, key: string): string {
  const startMatch = content.match(new RegExp(`^${key}:\\s*$`, 'm'));
  if (!startMatch || startMatch.index === undefined) return '';

  const blockStart = startMatch.index + startMatch[0].length;
  const rest = content.slice(blockStart);
  const nextTopLevelKey = rest.search(/^[a-zA-Z][a-zA-Z0-9]*:\s*$/m);
  return nextTopLevelKey === -1 ? rest : rest.slice(0, nextTopLevelKey);
}

describe('release packaging configuration', () => {
  it('keeps mac zip artifacts enabled', () => {
    const config = readProjectFile('packages/desktop/electron-builder.yml');
    const macBlock = yamlBlock(config, 'mac');

    expect(macBlock).toContain('    - dmg');
    expect(macBlock).toContain('    - zip');
  });

  it('does not build Windows zip artifacts', () => {
    const config = readProjectFile('packages/desktop/electron-builder.yml');
    const winBlock = yamlBlock(config, 'win');

    expect(winBlock).toContain('    - nsis');
    expect(winBlock).not.toContain('    - zip');
  });

  it('uses the standard assisted NSIS launch option and shortcuts in the shared recipe', () => {
    const nsis = yamlBlock(readProjectFile('packages/desktop/electron-builder.yml'), 'nsis');
    expect(nsis).toMatch(/runAfterFinish: true[\s\S]*createDesktopShortcut: true[\s\S]*createStartMenuShortcut: true/);
    expect(readProjectFile('scripts/studio-preview/packaging/build.mjs')).not.toContain('config.nsis =');
  });

  it('uploads mac zip artifacts without a stale Windows zip glob', () => {
    const workflow = readProjectFile('.github/workflows/_build-reusable.yml');

    expect(workflow).toContain('.local/provider-installer/artifacts/aelix-studio-*-mac-*.zip');
    expect(workflow).not.toContain('aelix-studio-*-win32-*.zip');
  });

  it('retries mac prepackaged builds with both dmg and zip targets', () => {
    const script = readProjectFile('scripts/build-with-builder.js');

    expect(script).toMatch(/--mac\s+dmg\s+zip\s+--\$\{targetArch\}\s+--prepackaged/);
  });

  it('records the real NSIS installer size when updater metadata omits it', () => {
    const directory = mkdtempSync(resolve(tmpdir(), 'studio-artifact-receipt-'));
    try {
      const { version } = JSON.parse(readProjectFile('package.json'));
      const payload = 'NSIS fixture';
      const name = `aelix-studio-${version}-win-x64.exe`;
      const sha512 = createHash('sha512').update(payload).digest('base64');
      const sha256 = createHash('sha256').update(payload).digest('hex');
      const receiptPath = resolve(directory, 'build.json');
      writeFileSync(resolve(directory, name), payload);
      writeFileSync(resolve(directory, 'latest.yml'), JSON.stringify({ version, files: [{ url: name, sha512 }] }));

      writeBuildReceipt({
        directory,
        target: 'win32-x64',
        mode: 'internal',
        signing: { status: 'unsigned' },
        receiptPath,
        parseYaml: JSON.parse,
      });

      const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
      expect(receipt).toMatchObject({ installer: name, mode: 'internal', signing: { status: 'unsigned' } });
      expect(receipt.files).toContainEqual({ name, sha256, bytes: Buffer.byteLength(payload) });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('uses the existing Linux outbound verdict with report-only whole-app totals', () => {
    const file = { name: 'fixture.deb', sha256: 'fixture-sha256', bytes: 10 };
    const receipt = { installer: file.name, target: 'linux-arm64', files: [file], mode: 'internal' };
    const acceptance = {
      status: 'passed',
      smokeStatus: 'passed',
      target: receipt.target,
      artifactSha256: file.sha256,
      artifactBytes: file.bytes,
      extensionQualification: { status: 'passed' },
      outboundGateSha256: 'scoped-report',
      wholeAppOutboundSha256: 'whole-app-report',
      hostNativeExternalAttempts: 0,
      hostNativeUnparsedRecords: 0,
      hostNativeClassificationErrors: 0,
      wholeAppExternalAttempts: 558,
      wholeAppUnparsedRecords: 286,
    };

    expect(qualifiedManifest(receipt, acceptance).qualification.outbound).toBe('passed');
    expect(() => qualifiedManifest(receipt, { ...acceptance, status: 'failed' })).toThrow();
  });

  itWithBash('fails release asset preparation when a mac zip is missing', () => {
    const tempDir = mkdtempSync(resolve(tmpdir(), 'aionui-release-assets-'));
    const artifactsDir = resolve(tempDir, 'build-artifacts');
    const outputDir = resolve(tempDir, 'release-assets');

    try {
      const env = { ...process.env, MOCK_VERSION: '1.0.0' };
      const createResult = spawnSync('bash', ['scripts/create-mock-release-artifacts.sh', artifactsDir], {
        cwd: projectRoot,
        env,
        encoding: 'utf8',
      });
      expect(createResult.status).toBe(0);

      rmSync(resolve(artifactsDir, 'studio-build-darwin-arm64', 'aelix-studio-1.0.0-mac-arm64.zip'), { force: true });

      const prepareResult = spawnSync('bash', ['scripts/prepare-release-assets.sh', artifactsDir, outputDir], {
        cwd: projectRoot,
        env,
        encoding: 'utf8',
      });

      expect(prepareResult.status).not.toBe(0);
      expect(`${prepareResult.stdout}\n${prepareResult.stderr}`).toContain('Missing macOS zip artifact');
    } finally {
      rmSync(tempDir, { force: true, recursive: true });
    }
  });
});

type WorkflowPermissions = string | Record<string, string>;
type WorkflowJob = { environment?: string; permissions?: WorkflowPermissions };

/** `write-all` includes `id-token: write`; any other shorthand (`read-all`) does not. */
const grantsOidc = (permissions?: WorkflowPermissions) =>
  typeof permissions === 'string' ? permissions === 'write-all' : permissions?.['id-token'] === 'write';

describe('release distribution credentials', () => {
  const workflows = readdirSync(resolve(projectRoot, '.github/workflows')).filter((name) => /\.ya?ml$/.test(name));
  const load = (name: string) =>
    yaml.load(readProjectFile(`.github/workflows/${name}`)) as {
      permissions?: WorkflowPermissions;
      jobs?: Record<string, WorkflowJob>;
    };
  const jobsOf = (name: string) => load(name).jobs ?? {};

  it('runs the S3 mirror in its dedicated environment', () => {
    const job = jobsOf('release-distribute.yml').distribute;
    expect(job.environment).toBe('studio-release-distribution');
    expect(job.permissions).toEqual({ contents: 'read', actions: 'read', 'id-token': 'write' });
  });

  it('grants an OIDC token to no other job', () => {
    const grants = workflows.flatMap((name) =>
      Object.entries(jobsOf(name))
        .filter(([, job]) => grantsOidc(job.permissions))
        .map(([id]) => `${name}:${id}`)
    );
    expect(grants).toEqual(['release-distribute.yml:distribute']);
    for (const name of workflows) {
      expect(grantsOidc(load(name).permissions)).toBe(false);
    }
  });

  it('counts the write-all shorthand as an OIDC grant', () => {
    expect(grantsOidc('write-all')).toBe(true);
    expect(grantsOidc({ 'id-token': 'write' })).toBe(true);
    expect(grantsOidc('read-all')).toBe(false);
    expect(grantsOidc({ contents: 'write' })).toBe(false);
    expect(grantsOidc(undefined)).toBe(false);
  });
});

describe('qualified release mirroring', () => {
  const origin = {
    version: '0.1.0-beta.2',
    commit: 'a'.repeat(40),
    ref: 'refs/tags/v0.1.0-beta.2',
    runId: '111',
    attempt: '1',
  };
  const cases = [
    ['darwin-arm64', 'mac-arm64.dmg', 'latest-arm64-mac.yml'],
    ['darwin-x64', 'mac-x64.dmg', 'latest-mac.yml'],
    ['win32-x64', 'win-x64.exe', 'latest.yml'],
    ['linux-arm64', 'linux-arm64.deb', 'latest-linux-arm64.yml'],
    ['linux-x64', 'linux-amd64.deb', 'latest-linux.yml'],
  ];

  function withFixture(
    exercise: (fixture: { evidence: string; published: string; windowsManifest: string; installer: string }) => void,
    approved = true
  ) {
    const directory = mkdtempSync(resolve(tmpdir(), 'studio-mirror-receipt-'));
    try {
      const evidence = resolve(directory, 'evidence');
      const published = resolve(directory, 'published');
      mkdirSync(evidence);
      mkdirSync(published);
      writeFileSync(resolve(evidence, 'origin.json'), JSON.stringify(origin));
      const createAsset = (name: string) => {
        const bytes = Buffer.from(name);
        writeFileSync(resolve(published, name), bytes);
        return { name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      };
      for (const [target, suffix, updater] of cases) {
        const darwin = target.startsWith('darwin-');
        const linux = target.startsWith('linux-');
        const installer = `aelix-studio-${origin.version}-${suffix}`;
        const files = [createAsset(installer), createAsset(updater)];
        if (darwin) files.push(createAsset(installer.replace(/\.dmg$/, '.zip')));
        const signature = { signerThumbprint: 'a'.repeat(40), timestampThumbprint: 'b'.repeat(40) };
        const signing = darwin
          ? {
              status: 'developer-id-notarized-stapled',
              teamId: 'ABC1234567',
              notarySubmissionId: '00000000-0000-0000-0000-000000000000',
            }
          : linux
            ? { status: 'not-applicable' }
            : { status: 'authenticode-timestamped', installer: signature, app: signature };
        const manifest = JSON.stringify({
          version: origin.version,
          commit: origin.commit,
          mode: 'release',
          target,
          installer,
          files,
          signing,
          updateFeedApproved: approved,
          qualification: {
            installer: 'passed',
            providerSmoke: 'passed',
            extensions: 'passed',
            outbound: linux ? 'passed' : 'not-applicable',
          },
        });
        const name = `studio-${target}-sha256.json`;
        writeFileSync(resolve(published, name), manifest);
        writeFileSync(resolve(evidence, name), manifest);
      }
      exercise({
        evidence,
        published,
        windowsManifest: 'studio-win32-x64-sha256.json',
        installer: `aelix-studio-${origin.version}-win-x64.exe`,
      });
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  }

  it('accepts qualified installer bytes, with updater promotion determined by the signed build approval', () => {
    withFixture(({ evidence, published }) => expect(verifyPublishedAssets(evidence, published, origin)).toBe(true));
    withFixture(
      ({ evidence, published }) => expect(verifyPublishedAssets(evidence, published, origin)).toBe(false),
      false
    );
  });

  it('rejects replacing the installer and its published manifest with a matching hash', () => {
    withFixture(({ evidence, published, installer, windowsManifest }) => {
      const altered = Buffer.from('replacement');
      const manifest = JSON.parse(readFileSync(resolve(published, windowsManifest), 'utf8'));
      Object.assign(
        manifest.files.find(({ name }: { name: string }) => name === installer),
        {
          sha256: createHash('sha256').update(altered).digest('hex'),
          bytes: altered.length,
        }
      );
      writeFileSync(resolve(published, installer), altered);
      writeFileSync(resolve(published, windowsManifest), JSON.stringify(manifest));
      expect(() => verifyPublishedAssets(evidence, published, origin)).toThrow();
    });
  });

  it('rejects changed installer bytes even when the length and manifest stay the same', () => {
    withFixture(({ evidence, published, installer }) => {
      const path = resolve(published, installer);
      const bytes = readFileSync(path);
      bytes[0] ^= 1;
      writeFileSync(path, bytes);
      expect(() => verifyPublishedAssets(evidence, published, origin)).toThrow();
    });
  });

  it('rejects an extra uploaded file even when all qualified assets are present', () => {
    withFixture(({ evidence, published }) => {
      writeFileSync(resolve(published, 'another-installer.exe'), 'fixture');
      expect(() => verifyPublishedAssets(evidence, published, origin)).toThrow();
    });
  });

  it('rejects evidence from the wrong run attempt or without the Windows signing receipt', () => {
    withFixture(({ evidence, published, windowsManifest }) => {
      expect(() => verifyPublishedAssets(evidence, published, { ...origin, attempt: '2' })).toThrow();
      rmSync(resolve(evidence, windowsManifest));
      expect(() => verifyPublishedAssets(evidence, published, origin)).toThrow();
    });
  });
});
