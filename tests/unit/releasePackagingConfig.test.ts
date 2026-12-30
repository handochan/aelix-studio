import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { delimiter, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import yaml from 'js-yaml';
import {
  isUnsignedRelease,
  qualifiedManifest,
  verifyPublishedAssets,
  writeBuildReceipt,
} from '../../scripts/studio-preview/packaging/releaseReceipt.mjs';
import { releaseProblems } from '../../scripts/studio-preview/packaging/releaseNotes.mjs';
import { normalizeLanguageCode, SUPPORTED_LANGUAGES } from '@/common/config/i18n';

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

  it('describes the packages as Aelix Studio and ships the license with its attribution', () => {
    const config = yaml.load(readProjectFile('packages/desktop/electron-builder.yml')) as {
      copyright: string;
      linux: { synopsis: string; description: string };
      mac: { extraResources: { from: string; to: string }[] };
      extraResources: { from: string; to: string }[];
    };
    expect(config.copyright).toMatch(/^Copyright © \d{4} Aelix contributors\. Based on AionUi, /);
    for (const text of [config.linux.synopsis, config.linux.description]) {
      expect(text).toContain('Aelix agent');
      expect(text).not.toContain('${');
    }
    for (const name of ['LICENSE', 'NOTICE']) {
      expect(config.extraResources).toContainEqual({ from: name, to: name });
      expect(readProjectFile(name)).toContain('Copyright 2025 AionUi (aionui.com)');
    }
    // Windows and Linux packages get these two with the rest of the Electron release.
    expect(config.mac.extraResources).toEqual([
      { from: 'node_modules/electron/dist/LICENSE', to: 'LICENSE.electron.txt' },
      { from: 'node_modules/electron/dist/LICENSES.chromium.html', to: 'LICENSES.chromium.html' },
    ]);
  });

  it('declares every library that Electron needs from a Linux system', () => {
    const { deb } = yaml.load(readProjectFile('packages/desktop/electron-builder.yml')) as {
      deb: { depends: string[] };
    };
    const builder = createRequire(createRequire(import.meta.url).resolve('electron-builder'));
    const target = readFileSync(builder.resolve('app-builder-lib/out/targets/FpmTarget.js'), 'utf8');
    const own = /getDefaultDepends\(target\) \{\s*switch \(target\) \{\s*case "deb":\s*return \[([^\]]+)\]/.exec(
      target
    );
    // The list replaces the one of electron-builder, which would otherwise be lost or change unseen.
    const names = own?.[1].match(/[\w.-]+/g) ?? [];
    expect(names).toHaveLength(9);
    expect(deb.depends.slice(0, -1)).toEqual([...names, 'libgbm1', 'libasound2t64 | libasound2']);
  });

  it('lets a system refuse the app when it is older than the oldest promised one', () => {
    const { mac, deb } = yaml.load(readProjectFile('packages/desktop/electron-builder.yml')) as {
      mac: { minimumSystemVersion: string };
      deb: { depends: string[] };
    };
    const { oldestSystems } = JSON.parse(readProjectFile('scripts/studio-preview/baseline.json')) as {
      oldestSystems: { macos: string; glibc: string };
    };
    expect(mac.minimumSystemVersion).toBe(oldestSystems.macos);
    expect(deb.depends.at(-1)).toBe(`libc6 (>= ${oldestSystems.glibc})`);
  });

  it('ships no agent packages of AionHub, which nothing reads and which come from a moving tag', () => {
    const { extraResources } = yaml.load(readProjectFile('packages/desktop/electron-builder.yml')) as {
      extraResources: { from: string }[];
    };
    expect(extraResources.map(({ from }) => from)).not.toContain('resources/hub');
    expect(existsSync(resolve(projectRoot, 'scripts/prepareHubResources.js'))).toBe(false);
    expect(readProjectFile('scripts/studio-preview/packaging/build.mjs')).not.toContain('prepareHubResources');
  });

  it('tells macOS every language of the app, so that it starts in the one of the user', () => {
    const { mac } = yaml.load(readProjectFile('packages/desktop/electron-builder.yml')) as {
      mac: { extendInfo: { CFBundleLocalizations: string[] } };
    };
    const named = mac.extendInfo.CFBundleLocalizations.map((name) => normalizeLanguageCode(name));
    // electron-builder.yml says why Persian is missing.
    expect(named.toSorted()).toEqual(SUPPORTED_LANGUAGES.filter((language) => language !== 'fa-IR').toSorted());
  });

  it('writes the notices of the npm packages into the installers and the WebUI package', () => {
    const { afterPack } = yaml.load(readProjectFile('packages/desktop/electron-builder.yml')) as { afterPack: string };
    expect(readProjectFile(afterPack)).toContain('writeThirdPartyNotices(resourcesDir, [');
    expect(readProjectFile('scripts/pack-web-cli.js')).toMatch(
      /writeThirdPartyNotices\(\s*tarballContentDir,\s*bundledPackages\(\['renderer', 'web-cli'\]\)/
    );
  });

  it('keeps the licenses of the bundled Python for the pinned Python and uv', () => {
    // uv has a fixed list of Python builds, so these two versions decide which build is bundled.
    const { python } = JSON.parse(readProjectFile('scripts/studio-preview/baseline.json')) as { python: string };
    const workflows = readdirSync(resolve(projectRoot, '.github/workflows')).map((name) =>
      readProjectFile(`.github/workflows/${name}`)
    );
    const uv = workflows.flatMap((text) => [...text.matchAll(/astral-sh\/setup-uv@[\s\S]*?version: '([^']+)'/g)]);
    expect(uv.length).toBeGreaterThan(0);
    const files = readdirSync(resolve(projectRoot, 'packages/shared-scripts/src/licenses'));
    const licenses = files.filter((name) => name.startsWith('python-'));
    expect(licenses).toHaveLength(1);
    const text = readProjectFile(`packages/shared-scripts/src/licenses/${licenses[0]}`).replace(/\s+/g, ' ');
    for (const [, version] of uv) {
      expect(text).toContain(
        `CPython ${python} from python-build-standalone, build ${licenses[0].slice(7, -4)}, as uv ${version} installs it.`
      );
    }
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

      vi.stubEnv('STUDIO_APPROVED_UPDATE_VERSION', version);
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
      // The first Beta never opens in-app updates, even if someone sets the approval variable to it.
      const updatable = version !== '0.1.0-beta.1';
      expect(receipt.updateFeedApproved).toBe(updatable);
      expect(receipt.files.some((file: { name: string }) => file.name === 'latest.yml')).toBe(updatable);
    } finally {
      vi.unstubAllEnvs();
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

  it('checks macOS acceptance against the recorded signature, for signed and unsigned public builds', () => {
    const file = { name: 'fixture.dmg', sha256: 'fixture-sha256', bytes: 10 };
    const acceptance = {
      status: 'passed',
      smokeStatus: 'passed',
      target: 'darwin-arm64',
      artifactSha256: file.sha256,
      artifactBytes: file.bytes,
      extensionQualification: { status: 'passed' },
    };
    const adHoc = { ...acceptance, adHocSignatureVerified: true, developerId: false, notarized: false };
    const notarized = { ...acceptance, adHocSignatureVerified: false, developerId: true, notarized: true };
    const receipt = (status: string) => ({
      installer: file.name,
      target: 'darwin-arm64',
      files: [file],
      mode: 'release',
      signing: { status },
    });

    expect(qualifiedManifest(receipt('ad-hoc'), adHoc).qualification.installer).toBe('passed');
    expect(() => qualifiedManifest(receipt('ad-hoc'), notarized)).toThrow();
    expect(qualifiedManifest(receipt('developer-id-notarized-stapled'), notarized).qualification.installer).toBe(
      'passed'
    );
    expect(() => qualifiedManifest(receipt('developer-id-notarized-stapled'), adHoc)).toThrow();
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

const releaseTargets = [
  ['darwin-arm64', 'mac-arm64.dmg', 'latest-arm64-mac.yml'],
  ['darwin-x64', 'mac-x64.dmg', 'latest-mac.yml'],
  ['win32-x64', 'win-x64.exe', 'latest.yml'],
  ['linux-arm64', 'linux-arm64.deb', 'latest-linux-arm64.yml'],
  ['linux-x64', 'linux-amd64.deb', 'latest-linux.yml'],
];
const webuiTargets = ['darwin-arm64', 'darwin-x86_64', 'linux-arm64', 'linux-x86_64'];
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

/** Write one file whose bytes are its own name, and describe it as a receipt does. */
function writeAsset(directory: string, name: string, bytes = name) {
  writeFileSync(resolve(directory, name), bytes);
  return { name, bytes: Buffer.byteLength(bytes), sha256: sha256(bytes) };
}

/** Build one target's files and qualification manifest as the build workflow uploads them. */
function writeTarget(
  directory: string,
  [target, suffix, updater]: string[],
  { version, commit, signed, approved }: { version: string; commit: string; signed: boolean; approved: boolean }
) {
  const darwin = target.startsWith('darwin-');
  const linux = target.startsWith('linux-');
  const installer = `aelix-studio-${version}-${suffix}`;
  const updaterFiles = darwin ? [updater, installer.replace(/\.dmg$/, '.zip')] : [updater];
  const built = [installer, ...updaterFiles].map((name) => writeAsset(directory, name));
  const files = approved ? built : built.filter(({ name }) => name === installer);
  const signature = { signerThumbprint: 'a'.repeat(40), timestampThumbprint: 'b'.repeat(40) };
  const notarized = {
    status: 'developer-id-notarized-stapled',
    teamId: 'ABC1234567',
    notarySubmissionId: '00000000-0000-0000-0000-000000000000',
  };
  const authenticode = { status: 'authenticode-timestamped', installer: signature, app: signature };
  const signing = linux
    ? { status: 'not-applicable' }
    : signed
      ? darwin
        ? notarized
        : authenticode
      : { status: darwin ? 'ad-hoc' : 'unsigned' };
  const manifest = JSON.stringify({
    version,
    commit,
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
  return { updaterFiles, manifest: writeAsset(directory, `studio-${target}-sha256.json`, manifest).name };
}

describe('qualified release mirroring', () => {
  const origin = {
    version: '0.1.0-beta.2',
    commit: 'a'.repeat(40),
    ref: 'refs/tags/v0.1.0-beta.2',
    runId: '111',
    attempt: '1',
  };

  function withFixture(
    exercise: (fixture: { evidence: string; published: string; windowsManifest: string; installer: string }) => void,
    { approved = true, signed = true, version = origin.version } = {}
  ) {
    const directory = mkdtempSync(resolve(tmpdir(), 'studio-mirror-receipt-'));
    try {
      const evidence = resolve(directory, 'evidence');
      const published = resolve(directory, 'published');
      mkdirSync(evidence);
      mkdirSync(published);
      writeFileSync(resolve(evidence, 'origin.json'), JSON.stringify({ ...origin, version }));
      for (const target of releaseTargets) {
        const written = writeTarget(published, target, { version, commit: origin.commit, signed, approved });
        writeFileSync(resolve(evidence, written.manifest), readFileSync(resolve(published, written.manifest)));
        if (!approved) for (const name of written.updaterFiles) rmSync(resolve(published, name));
      }
      const webui = JSON.stringify({
        version,
        commit: origin.commit,
        files: [writeAsset(published, 'install-aelix-studio-web.sh')],
      });
      for (const target of [evidence, published]) writeFileSync(resolve(target, 'studio-webui-sha256.json'), webui);
      exercise({
        evidence,
        published,
        windowsManifest: 'studio-win32-x64-sha256.json',
        installer: `aelix-studio-${version}-win-x64.exe`,
      });
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  }

  it('accepts qualified installer bytes, with updater promotion determined by the build approval', () => {
    withFixture(({ evidence, published }) => expect(verifyPublishedAssets(evidence, published, origin)).toBe(true));
    withFixture(({ evidence, published }) => expect(verifyPublishedAssets(evidence, published, origin)).toBe(false), {
      approved: false,
    });
  });

  it('rejects updater files on a release whose updater is closed', () => {
    withFixture(
      ({ evidence, published }) => {
        writeFileSync(resolve(published, 'latest.yml'), 'latest.yml');
        expect(() => verifyPublishedAssets(evidence, published, origin)).toThrow();
      },
      { approved: false }
    );
  });

  it('accepts unsigned builds only for the version approved for an unsigned release', () => {
    const unsigned = { approved: false, signed: false };
    withFixture(({ evidence, published }) => {
      expect(() => verifyPublishedAssets(evidence, published, origin)).toThrow();
    }, unsigned);
    const version = '0.1.0-beta.1';
    withFixture(
      ({ evidence, published }) => {
        expect(verifyPublishedAssets(evidence, published, { ...origin, version })).toBe(false);
      },
      { ...unsigned, version }
    );
    expect(isUnsignedRelease(version)).toBe(true);
    expect(isUnsignedRelease(origin.version)).toBe(false);
  });

  it('rejects replacing the installer and its published manifest with a matching hash', () => {
    withFixture(({ evidence, published, installer, windowsManifest }) => {
      const altered = Buffer.from('replacement');
      const manifest = JSON.parse(readFileSync(resolve(published, windowsManifest), 'utf8'));
      Object.assign(
        manifest.files.find(({ name }: { name: string }) => name === installer),
        { sha256: sha256(altered), bytes: altered.length }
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

  it('rejects evidence from the wrong run attempt or without the Windows or WebUI receipt', () => {
    withFixture(({ evidence, published, windowsManifest }) => {
      expect(() => verifyPublishedAssets(evidence, published, { ...origin, attempt: '2' })).toThrow();
      rmSync(resolve(evidence, windowsManifest));
      expect(() => verifyPublishedAssets(evidence, published, origin)).toThrow();
    });
    withFixture(({ evidence, published }) => {
      rmSync(resolve(evidence, 'studio-webui-sha256.json'));
      expect(() => verifyPublishedAssets(evidence, published, origin)).toThrow();
    });
  });
});

describe('release staging', () => {
  const { version } = JSON.parse(readProjectFile('package.json')) as { version: string };
  const commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: projectRoot, encoding: 'utf8' }).stdout.trim();
  const webuiArchive = (target: string) => `aelix-studio-web-${version}-${target}.tar.gz`;

  /** Lay out the downloaded Actions artifacts, then run the real staging command on them. */
  function stage(
    { operation = 'stage', ref = `refs/tags/v${version}`, signed = !isUnsignedRelease(version) } = {},
    alter: (downloads: string) => void = () => {}
  ) {
    const directory = mkdtempSync(resolve(tmpdir(), 'studio-release-stage-'));
    try {
      const downloads = resolve(directory, 'build-artifacts');
      const make = (name: string) => {
        const target = resolve(downloads, name);
        mkdirSync(target, { recursive: true });
        return target;
      };
      for (const target of releaseTargets)
        writeTarget(make(`studio-build-${target[0]}`), target, { version, commit, signed, approved: false });
      for (const target of [...webuiTargets, 'win-x86_64']) {
        const artifact = target.replace(/^win-/, 'win32-').replace('x86_64', 'x64');
        const file = writeAsset(make(`web-cli-${artifact}`), webuiArchive(target));
        writeAsset(resolve(downloads, `web-cli-${artifact}`), `${file.name}.sha256`, `${file.sha256}  ${file.name}\n`);
      }
      const script = readProjectFile('scripts/install-web.sh').replaceAll('__VERSION__', version);
      writeAsset(make('install-aelix-studio-web-script'), 'install-aelix-studio-web.sh', script);
      alter(downloads);

      const [assets, evidence] = ['release-assets', 'release-evidence'].map((name) => resolve(directory, name));
      const receipt = resolve(projectRoot, 'scripts/studio-preview/packaging/releaseReceipt.mjs');
      const { status } = spawnSync(process.execPath, [receipt, operation, downloads, assets, evidence], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_REF: ref,
          GITHUB_RUN_ID: '111',
          GITHUB_RUN_ATTEMPT: '1',
          GITHUB_STEP_SUMMARY: '',
        },
      });
      const manifest = resolve(assets, 'studio-darwin-arm64-sha256.json');
      return {
        status,
        assets: existsSync(assets) ? readdirSync(assets).sort() : [],
        listed: existsSync(manifest)
          ? JSON.parse(readFileSync(manifest, 'utf8')).files.map(({ name }: { name: string }) => name)
          : [],
      };
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  }

  const expectedAssets = [
    ...releaseTargets.flatMap(([target, suffix]) => [
      `aelix-studio-${version}-${suffix}`,
      `studio-${target}-sha256.json`,
    ]),
    ...webuiTargets.flatMap((target) => [webuiArchive(target), `${webuiArchive(target)}.sha256`]),
    'install-aelix-studio-web.sh',
    'studio-webui-sha256.json',
  ].sort();

  const staged = { status: 0, assets: expectedAssets, listed: [`aelix-studio-${version}-mac-arm64.dmg`] };

  it('stages five installers and the tested WebUI packages, and no updater file or Windows WebUI', () => {
    expect(stage()).toEqual(staged);
  });

  it('rehearses the same files without a tag, and refuses to stage without one', () => {
    const ref = 'refs/heads/main';
    expect(stage({ operation: 'rehearse', ref })).toEqual(staged);
    expect(stage({ ref }).status).not.toBe(0);
  });

  it('refuses builds whose signing differs from what this version requires', () => {
    expect(stage({ signed: isUnsignedRelease(version) }).status).not.toBe(0);
  });

  it('refuses a missing target, an altered WebUI package and an unstamped WebUI installer', () => {
    const refuse = (alter: (downloads: string) => void) => expect(stage({}, alter).status).not.toBe(0);
    refuse((downloads) => rmSync(resolve(downloads, 'studio-build-linux-arm64'), { recursive: true }));
    refuse((downloads) =>
      writeFileSync(resolve(downloads, 'web-cli-linux-x64', webuiArchive('linux-x86_64')), 'other')
    );
    refuse((downloads) =>
      writeFileSync(
        resolve(downloads, 'install-aelix-studio-web-script/install-aelix-studio-web.sh'),
        readProjectFile('scripts/install-web.sh')
      )
    );
  });
});

describe('release workflows', () => {
  type Step = { name?: string; uses?: string; run?: string; with?: Record<string, string> };
  type Job = { if?: string; needs?: string[]; permissions?: Record<string, string>; steps?: Step[] } & {
    with?: Record<string, unknown>;
    concurrency?: Record<string, unknown>;
    'timeout-minutes'?: number;
  };
  const load = (path: string) =>
    yaml.load(readProjectFile(path)) as {
      permissions?: Record<string, string>;
      jobs: Record<string, Job>;
      runs?: { steps: Step[] };
    };
  const release = load('.github/workflows/build-and-release.yml');
  const manual = load('.github/workflows/build-manual.yml');
  const { version } = JSON.parse(readProjectFile('package.json')) as { version: string };

  it('drops the signing requirement for the approved tag only', () => {
    const { signing } = release.jobs['build-pipeline'].with ?? {};
    expect(signing).toBe("${{ github.ref_name == 'v0.1.0-beta.1' && 'unsigned' || 'required' }}");
    expect(isUnsignedRelease('0.1.0-beta.1')).toBe(true);
  });

  it('hands signing credentials to signed builds only', () => {
    const recipe = readProjectFile('.github/workflows/_build-reusable.yml');
    const uses = recipe.split('\n').filter((line) => line.includes('${{') && line.includes('secrets.'));
    expect(uses).toHaveLength(7);
    for (const line of uses) expect(line).toContain("inputs.signing == 'required'");
  });

  it('creates a draft prerelease with reviewed notes, after every build passed', () => {
    const job = release.jobs.release;
    expect(job.if).toBe("vars.PUBLISH_RELEASE == 'true'");
    expect(job.needs).toEqual(['build-pipeline', 'pack-web-cli']);
    expect(job.steps?.at(-1)?.run).toBe('node scripts/studio-preview/packaging/releaseDraft.mjs release-assets');
    // Runs of one tag wait for each other, and none is cancelled in the middle of an upload.
    expect(job.concurrency).toEqual({ group: 'release-draft-${{ github.ref }}', 'cancel-in-progress': false });
  });

  it('builds public files with pinned tools', () => {
    const files = ['_build-reusable', 'pack-web-cli', 'build-and-release'];
    const text = files.map((name) => readProjectFile(`.github/workflows/${name}.yml`)).join('\n');
    const tools = [...text.matchAll(/uses: ((?:oven-sh|astral-sh)\/[\w-]+)@(\S+)/g)];
    expect(tools).toHaveLength(5);
    for (const [, , revision] of tools) expect(revision).toMatch(/^[a-f0-9]{40}$/);
    expect(text).not.toContain('bun-version: latest');
    expect(text.match(/bun-version-file: \.bun-version/g)).toHaveLength(4);
    const bun = readProjectFile('.bun-version').trim();
    expect(bun).toMatch(/^\d+\.\d+\.\d+$/);
    // The WebUI package contains the Bun runtime and ships LICENSE.md of exactly this Bun release.
    const licenses = readdirSync(resolve(projectRoot, 'packages/shared-scripts/src/licenses'));
    expect(licenses).toContain(`bun-${bun}.txt`);
  });

  it('links every installer of this version in its release notes', () => {
    const notes = readProjectFile(`docs/releases/v${version}.md`);
    const download = `https://github.com/handochan/aelix-studio/releases/download/v${version}`;
    for (const [, suffix] of releaseTargets) {
      const installer = `aelix-studio-${version}-${suffix}`;
      expect(notes).toContain(`[${installer}](${download}/${installer})`);
    }
    expect(notes).not.toContain('/releases/latest');
  });

  it('checks the notes and guides the same way in a tag build and a rehearsal', () => {
    const script = 'node scripts/studio-preview/packaging/releaseNotes.mjs';
    const runs = (job: Job) => job.steps?.map(({ run }) => run);
    expect(runs(release.jobs['code-quality'])).toContain(script);
    expect(runs(manual.jobs['rehearse-release'])).toContain(`${script} --rehearse`);
  });

  it('checks the code in a rehearsal with the commands of a tag build', () => {
    const checks = (job: Job) =>
      job.steps?.map(({ run }) => run).filter((run) => run && /^(?:bun run (?:lint|format:check)|bunx )/.test(run));
    const webui = load('.github/workflows/pack-web-cli.yml');
    expect(checks(release.jobs['code-quality'])).toHaveLength(4);
    expect(checks(webui.jobs['code-quality'])).toEqual(checks(release.jobs['code-quality']));
    expect(manual.jobs['pack-web-cli'].with).toEqual({ skip_code_quality: '${{ !inputs.rehearse_release }}' });
  });

  it('ends a stuck job of a tag build instead of waiting for six hours', () => {
    const own = Object.values(release.jobs).filter(({ steps }) => steps);
    expect(own).toHaveLength(2);
    for (const job of own) expect(job['timeout-minutes']).toBeLessThanOrEqual(45);
  });

  it('rehearses with the staging steps of a real release, and cannot publish', () => {
    const staging = (job: Job) => job.steps?.find(({ uses }) => uses === './.github/actions/stage-release')?.with;
    expect(staging(release.jobs.release)).toEqual({ operation: 'stage' });
    expect(staging(manual.jobs['rehearse-release'])).toEqual({ operation: 'rehearse' });
    expect(manual.permissions).toEqual({ contents: 'read' });
    for (const job of Object.values(manual.jobs)) expect(job.permissions).toBeUndefined();
    expect(readProjectFile('.github/workflows/build-manual.yml')).not.toContain('gh release');
    expect(readProjectFile('.github/actions/stage-release/action.yml')).not.toContain('gh release');
  });
});

describe('release notes and guides', () => {
  let directory: string;
  const blob = 'https://github.com/handochan/aelix-studio/blob/main';
  const write = (file: string, text: string) => {
    mkdirSync(resolve(directory, file, '..'), { recursive: true });
    writeFileSync(resolve(directory, file), text);
  };

  beforeEach(() => {
    directory = mkdtempSync(resolve(tmpdir(), 'studio-release-notes-'));
    write('package.json', JSON.stringify({ version: '1.2.3-beta.4' }));
    write(
      'docs/releases/v1.2.3-beta.4.md',
      `[guide](${blob}/docs/guides/studio/limits.md#one) [text](${blob}/LICENSE)`
    );
    for (const name of ['install.md', 'limits.md', 'limits.ko-KR.md']) write(`docs/guides/studio/${name}`, '# Guide');
    write('LICENSE', 'text');
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('accepts finished notes, and any tag only when it names this version', () => {
    expect(releaseProblems(directory, 'v1.2.3-beta.4')).toEqual([]);
    expect(releaseProblems(directory, undefined)).toEqual([]);
    expect(releaseProblems(directory, 'v1.2.3')).toHaveLength(1);
  });

  it('finds missing notes, a missing install guide and a missing linked page', () => {
    for (const file of ['docs/guides/studio/install.md', 'docs/guides/studio/limits.md', 'LICENSE']) {
      const text = readFileSync(resolve(directory, file), 'utf8');
      rmSync(resolve(directory, file));
      expect(releaseProblems(directory, undefined)).toEqual([`Missing or empty: ${file}`]);
      write(file, text);
    }
    rmSync(resolve(directory, 'docs/releases'), { recursive: true });
    expect(releaseProblems(directory, undefined)).toEqual(['Missing or empty: docs/releases/v1.2.3-beta.4.md']);
  });

  it('finds an unfinished section by its marker or by its visible heading alone', () => {
    const guide = 'docs/guides/studio/limits.ko-KR.md';
    for (const text of [
      '<!-- PENDING:start -->',
      '# A\n\n## Pending: not merged yet',
      '# A\n\n## 병합 대기: 남은 제한',
    ]) {
      write(guide, text);
      expect(releaseProblems(directory, undefined)).toEqual([`Unfinished pending section: ${guide}`]);
    }
    write(guide, '# A\n\nA pending approval is shown in the chat.');
    expect(releaseProblems(directory, undefined)).toEqual([]);
  });

  it('looks into folders below the guides, and ignores their pictures', () => {
    write('docs/guides/studio/images/first-start.png', 'PENDING');
    expect(releaseProblems(directory, undefined)).toEqual([]);
    write('docs/guides/studio/more/page.md', '<!-- PENDING:start -->');
    expect(releaseProblems(directory, undefined)).toHaveLength(1);
  });

  it('stops a tag build, and only warns in a rehearsal, where the run summary says so', () => {
    const summary = resolve(directory, 'summary.md');
    const check = (...args: string[]) => {
      rmSync(summary, { force: true });
      const script = resolve(projectRoot, 'scripts/studio-preview/packaging/releaseNotes.mjs');
      const env = { ...process.env, GITHUB_REF_NAME: 'v1.2.3-beta.4', GITHUB_STEP_SUMMARY: summary };
      const { status, stdout } = spawnSync(process.execPath, [script, ...args], {
        cwd: directory,
        encoding: 'utf8',
        env,
      });
      return { status, stdout, summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '' };
    };
    const ready = 'The release notes and the user guides are ready.\n';
    expect(check()).toEqual({ status: 0, stdout: ready, summary: '' });
    expect(check('--rehearse')).toEqual({ status: 0, stdout: ready, summary: '' });

    write('docs/guides/studio/limits.md', '<!-- PENDING:start -->');
    const problem = 'Unfinished pending section: docs/guides/studio/limits.md';
    expect(check()).toMatchObject({ status: 1, stdout: `::error::${problem}\n` });
    const rehearsal = check('--rehearse');
    expect(rehearsal).toMatchObject({ status: 0, stdout: `::warning::${problem}\n` });
    expect(rehearsal.summary).toBe(`### A tag build would stop here\n\n- ${problem}\n\n`);
  });
});

// The fake `gh` is an executable script, which Windows does not run. Every case starts about ten processes.
describe.skipIf(process.platform === 'win32')('release draft', { timeout: 60_000 }, () => {
  const tag = 'v1.2.3-beta.4';
  const title = 'Aelix Studio 1.2.3-beta.4';
  const uploading = 'Uploading, do not publish (run 77.1)';
  const older = { id: 1, tag_name: 'v0.0.1', name: 'Aelix Studio 0.0.1', draft: false };
  type Release = { id: number; tag_name: string; name: string; draft: boolean };
  const script = resolve(projectRoot, 'scripts/studio-preview/packaging/releaseDraft.mjs');
  let directory: string;
  let clone: string;
  const git = (cwd: string, ...args: string[]) => {
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
    const result = spawnSync('git', [...identity, ...args], { cwd, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  const read = (file: string) => JSON.parse(readFileSync(resolve(directory, file), 'utf8'));
  const releases = () => read('releases.json') as Release[];

  beforeAll(() => {
    directory = mkdtempSync(resolve(tmpdir(), 'studio-release-draft-'));
    clone = resolve(directory, 'clone');
    const origin = resolve(directory, 'origin');
    mkdirSync(origin);
    git(origin, 'init', '-q');
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'one');
    git(origin, 'tag', '-a', tag, '-m', 'release');
    git(directory, 'clone', '-q', origin, clone);
    mkdirSync(resolve(directory, 'staged'));
    for (const name of ['a.dmg', 'b.json']) writeFileSync(resolve(directory, 'staged', name), name);
    // Like GitHub: a failed upload leaves the draft behind, nothing stops a second one for the same tag, and an
    // update that does not repeat the tag takes it away from the draft.
    // FAKE lists what goes wrong during the upload, or what somebody else does in the meantime. With "file-late-2",
    // the first two answers are old: the last file is missing. "draft-late-2" hides the whole draft, "digest-late-2"
    // shows the last file before it is complete, and "title-late-2" shows the draft before its last update.
    writeFileSync(
      resolve(directory, 'gh'),
      `#!${process.execPath}
      const fs = require('node:fs'); const path = require('node:path'); const { createHash } = require('node:crypto');
      const store = ${JSON.stringify(resolve(directory, 'releases.json'))};
      const all = JSON.parse(fs.readFileSync(store)); const args = process.argv.slice(2);
      const fake = (name) => (process.env.FAKE ?? '').split(' ').includes(name);
      const save = (value) => fs.writeFileSync(store, JSON.stringify(value));
      const late = ${JSON.stringify(resolve(directory, 'late.json'))};
      const [, what, times] = /(file|draft|digest|title)-late-(\\d+)/.exec(process.env.FAKE) ?? [];
      const answerLate = (route, old, count = Number(times)) =>
        fs.writeFileSync(late, JSON.stringify({ route, old, count }));
      const answer = (route, now) => {
        const saved = fs.existsSync(late) ? JSON.parse(fs.readFileSync(late)) : {};
        const isLate = saved.route === route && saved.count > 0;
        if (isLate) answerLate(route, saved.old, saved.count - 1);
        console.log(JSON.stringify(isLate ? saved.old : now));
      };
      const last = Number(args.at(-1).split('/').at(-1));
      if (args[0] === 'api' && args.includes('DELETE')) {
        if (fake('delete-fails')) process.exit(1);
        save(all.filter(({ id }) => id !== last));
      } else if (args[0] === 'api' && args.includes('PATCH')) {
        const id = Number(args[3].split('/').at(-1));
        const fields = Object.fromEntries(args.filter((_, index) => args[index - 1] === '-f').map((field) => field.split('=')));
        if (!fields.tag_name || fake('tag-lost')) fields.tag_name = '';
        save(all.map((release) => (release.id === id ? { ...release, ...fields } : release)));
        if (what === 'title') answerLate('one', all.find((release) => release.id === id));
        if (fake('answer-lost')) process.exit(1);
      } else if (args[0] === 'api' && last) answer('one', all.find(({ id }) => id === last));
      else if (args[0] === 'api') answer('list', [all]);
      else {
        fs.writeFileSync(${JSON.stringify(resolve(directory, 'created.json'))}, JSON.stringify(args));
        const files = args.slice(args.lastIndexOf('--prerelease') + 1);
        const assets = (fake('cut') ? files.slice(0, 1) : files).map((file) => ({
          name: path.basename(file), size: fs.statSync(file).size + (fake('resized') ? 1 : 0), state: 'uploaded',
          digest: 'sha256:' + (fake('corrupt') ? '0' : createHash('sha256').update(fs.readFileSync(file)).digest('hex')),
        }));
        if (fake('extra-file')) assets.push({ ...assets[0], name: 'unknown.txt' });
        const add = (id, name, draft) => ({
          id, tag_name: args[2], name, draft, prerelease: args.includes('--prerelease'), html_url: 'https://release/' + id, assets,
        });
        const name = fake('renamed') ? 'Renamed by hand' : args[args.indexOf('--title') + 1];
        all.push(add(2, name, args.includes('--draft') && !fake('published')));
        if (fake('other-draft')) all.push(add(3, ${JSON.stringify(title)}, true));
        if (fake('other-published')) all.push(add(3, ${JSON.stringify(title)}, false));
        save(all);
        const before = (files) => [all.map((release) => (release.id === 2 ? { ...release, assets: files } : release))];
        if (what === 'draft') answerLate('list', [all.filter(({ id }) => id !== 2)]);
        if (what === 'file') answerLate('list', before(assets.slice(0, -1)));
        if (what === 'digest')
          answerLate('list', before(assets.with(-1, { ...assets.at(-1), size: 0, state: 'starter', digest: null })));
        if (fake('cut')) process.exit(1);
      }`
    );
    chmodSync(resolve(directory, 'gh'), 0o755);
  }, 60_000);
  beforeEach(() => {
    writeFileSync(resolve(directory, 'releases.json'), JSON.stringify([older]));
    rmSync(resolve(directory, 'late.json'), { force: true });
  });
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  const create = (fake = '', env = {}) =>
    spawnSync(process.execPath, [script, resolve(directory, 'staged')], {
      cwd: clone,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${directory}${delimiter}${process.env.PATH}`,
        GITHUB_REF_NAME: tag,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_RUN_ID: '77',
        GITHUB_RUN_ATTEMPT: '1',
        FAKE: fake,
        ...env,
      },
    });

  it('creates one pre-release draft with the reviewed notes, and refuses to add a second one', () => {
    expect(create().status).toBe(0);
    const created = read('created.json').join(' ');
    expect(created).toContain('--draft --verify-tag');
    expect(created).toContain(`--title ${uploading} --notes-file docs/releases/${tag}.md --prerelease`);
    expect(created).not.toMatch(/--latest|--generate-notes/);
    expect(releases()).toHaveLength(2);
    const assets = [{ name: 'a.dmg' }, { name: 'b.json' }];
    expect(releases()[1]).toMatchObject({ tag_name: tag, name: title, draft: true, prerelease: true, assets });

    const again = create();
    expect(again.status).toBe(1);
    expect(again.stdout).toContain('https://release/2');
    expect(releases()).toHaveLength(2);
  });

  it.each(['file-late-1', 'draft-late-1', 'digest-late-1', 'title-late-1'])(
    'reads again when one answer lags behind a change (%s)',
    (fake) => {
      const { status, stdout } = create(fake);
      expect(status).toBe(0);
      expect(stdout.match(/Reading again/g)).toHaveLength(1);
      expect(releases()[1]).toMatchObject({ tag_name: tag, name: title, draft: true });
    }
  );

  it.each(['file-late-99', 'digest-late-99', 'title-late-99'])('gives up when every answer stays old (%s)', (fake) => {
    // Without the pauses between the reads.
    const failed = create(fake, { NODE_OPTIONS: '--import=data:text/javascript,Atomics.wait=()=>{}' });
    expect(failed.status).toBe(1);
    expect(failed.stdout.match(/Reading again/g)).toHaveLength(8);
    expect(failed.stdout).toContain('The draft of this run is deleted');
    expect(releases()).toEqual([older]);
  });

  it.each(['cut', 'corrupt', 'resized', 'extra-file', 'answer-lost', 'tag-lost'])(
    'fails at once after "%s" and leaves no draft behind, so that a rerun works',
    (fake) => {
      const failed = create(fake);
      expect(failed.status).toBe(1);
      expect(failed.stdout).not.toContain('Reading again');
      expect(failed.stdout).toContain('The draft of this run is deleted');
      expect(releases()).toEqual([older]);
      expect(create().status).toBe(0);
    }
  );

  it.each(['other-draft', 'cut other-draft', 'cut other-published'])(
    'keeps what somebody else made during the upload (%s)',
    (fake) => {
      const failed = create(fake);
      expect(failed.status).toBe(1);
      expect(releases().map(({ id }) => id)).toEqual([1, 3]);
      if (fake === 'other-draft') expect(failed.stdout).toContain('https://release/3');
    }
  );

  it('does not claim that nothing is left when it cannot find its draft', () => {
    const failed = create('cut renamed');
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain('No draft of this run was found. Check the Releases page.');
    expect(releases().map(({ id }) => id)).toEqual([1, 2]);
  });

  it('never deletes a published release, and says that files can be missing', () => {
    const failed = create('cut published');
    expect(failed.status).toBe(1);
    expect(releases()[1]).toMatchObject({ id: 2, name: uploading, draft: false });
    expect(failed.stdout).toContain('files can be missing: https://release/2');
    expect(failed.stdout).not.toContain('deleted');
  });

  it.each(['cut', 'corrupt'])('says how to find an unfinished draft that it cannot delete (%s)', (fake) => {
    const failed = create(`${fake} delete-fails`);
    expect(failed.status).toBe(1);
    // The draft gets its real title only after the comparison, so what is left never looks complete.
    expect(releases()[1]).toMatchObject({ name: uploading, draft: true });
    expect(failed.stdout).toContain(`Look for the draft "${uploading}"`);
    expect(failed.stdout).not.toContain('is deleted');
  });

  it.each([
    ['', title],
    ['untagged-1a2b3c', 'Uploading, do not publish (run 76.1)'],
  ])('finds an older draft that lost its tag ("%s", "%s")', (tag_name, name) => {
    const left = { id: 9, tag_name, name, draft: true, html_url: 'https://release/9' };
    writeFileSync(resolve(directory, 'releases.json'), JSON.stringify([older, left]));
    const refused = create();
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain('https://release/9');
    expect(releases()).toEqual([older, left]);
  });

  it('is not disturbed by the upload of another version', () => {
    const other = { id: 9, tag_name: 'v9.9.9', name: 'Uploading, do not publish (run 80.1)', draft: true };
    writeFileSync(resolve(directory, 'releases.json'), JSON.stringify([older, other]));
    expect(create().status).toBe(0);
    expect(releases().map(({ name }) => name)).toEqual([older.name, other.name, title]);
  });

  it('refuses a tag that moved after the build started', () => {
    const origin = resolve(directory, 'origin');
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'two');
    git(origin, 'tag', '-f', '-a', tag, '-m', 'moved');
    expect(create().status).toBe(1);
    expect(releases()).toEqual([older]);
  });
});
