import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { qualifiedManifest, writeBuildReceipt } from '../../scripts/studio-preview/packaging/releaseReceipt.mjs';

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
