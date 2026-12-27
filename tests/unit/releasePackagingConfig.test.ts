import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import yaml from 'js-yaml';
import {
  isUnsignedRelease,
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

  it('describes the packages as Aelix Studio and ships the license with its attribution', () => {
    const config = yaml.load(readProjectFile('packages/desktop/electron-builder.yml')) as {
      copyright: string;
      linux: { synopsis: string; description: string };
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
  const files = [installer, ...updaterFiles].map((name) => writeAsset(directory, name));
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
      return { status, assets: existsSync(assets) ? readdirSync(assets).sort() : [] };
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

  it('stages five installers and the tested WebUI packages, and no updater file or Windows WebUI', () => {
    expect(stage()).toEqual({ status: 0, assets: expectedAssets });
  });

  it('rehearses the same files without a tag, and refuses to stage without one', () => {
    const ref = 'refs/heads/main';
    expect(stage({ operation: 'rehearse', ref })).toEqual({ status: 0, assets: expectedAssets });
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
    const create = job.steps?.find(({ run }) => run?.includes('gh release create'))?.run ?? '';
    expect(create).toContain('--draft --verify-tag');
    expect(create).toContain('--prerelease');
    expect(create).toContain('--notes-file "docs/releases/$GITHUB_REF_NAME.md"');
    expect(create).not.toMatch(/--latest|--generate-notes|--draft=false/);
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

  it('stops a tag build while the notes or guides are unfinished', () => {
    const verify = release.jobs['code-quality'].steps?.find(({ run }) => run?.includes('docs/releases'))?.run ?? '';
    expect(verify).toContain('grep -rn PENDING "$notes" docs/guides/studio');
    expect(verify).toMatch(/PENDING[\s\S]*exit 1/);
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
