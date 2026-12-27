/** Hash the build output, bind it to the installed-byte verdict, and verify the release download. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../../..');
const resultDir = path.join(root, '.local/provider-installer');
const artifactDir = path.join(resultDir, 'artifacts');
const version = readJson(path.join(root, 'package.json')).version;
const darwinSigning = { signed: 'developer-id-notarized-stapled', unsigned: 'ad-hoc' };
const linuxSigning = { signed: 'not-applicable', unsigned: 'not-applicable' };
const targets = {
  'darwin-arm64': { ext: 'dmg', metadata: 'latest-arm64-mac.yml', releaseSigning: darwinSigning },
  'darwin-x64': { ext: 'dmg', metadata: 'latest-mac.yml', releaseSigning: darwinSigning },
  'linux-arm64': { ext: 'deb', metadata: 'latest-linux-arm64.yml', releaseSigning: linuxSigning },
  'linux-x64': { ext: 'deb', metadata: 'latest-linux.yml', releaseSigning: linuxSigning },
  'win32-x64': {
    ext: 'exe',
    metadata: 'latest.yml',
    releaseSigning: { signed: 'authenticode-timestamped', unsigned: 'unsigned' },
  },
};
// The owner approved a public release without code signing for the first Beta only (#9,
// 2026-12-27). Every other version needs platform signatures or its own recorded decision.
const unsignedReleases = ['0.1.0-beta.1'];
// CI installs and runs these standalone WebUI packages. The Windows package is only packed, so it
// stays an Actions artifact.
const webuiTargets = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];
const webuiInstaller = 'install-aelix-studio-web.sh';
const webuiManifest = 'studio-webui-sha256.json';

/** Whether this product version may be published without platform signatures. */
export function isUnsignedRelease(releaseVersion = version) {
  return unsignedReleases.includes(releaseVersion);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function commit() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}

function digest(file, algorithm, encoding) {
  const hash = createHash(algorithm);
  const buffer = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    let size;
    while ((size = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, size));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest(encoding);
}

export function fileReceipt(directory, name) {
  assert.equal(name, path.basename(name), 'Expected a flat artifact filename');
  const file = path.join(directory, name);
  const info = fs.lstatSync(file);
  assert(info.isFile() && info.size > 0, `Missing or empty release asset: ${name}`);
  return { name, bytes: info.size, sha256: digest(file, 'sha256', 'hex') };
}

/** Files that only the in-app updater uses. The macOS updater installs the ZIP, not the DMG. */
function updaterFiles({ target, installer }) {
  const { ext, metadata } = targets[target];
  return ext === 'dmg' ? [metadata, installer.replace(/\.dmg$/, '.zip')] : [metadata];
}

/** Updater files reach a release only when the owner approved in-app updates for its version. */
function releaseNames(receipt) {
  return [receipt.installer, ...(receipt.updateFeedApproved ? updaterFiles(receipt) : [])];
}

function checkReceiptIdentity(receipt, expected) {
  assert.equal(receipt.version, expected.version);
  assert.equal(receipt.commit, expected.commit);
  const platform = targets[receipt.target];
  assert(platform, 'Unsupported artifact target');
  const filename = path.basename(receipt.installer);
  assert.equal(filename, receipt.installer);
  assert(filename.startsWith(`aelix-studio-${expected.version}-`) && filename.endsWith(`.${platform.ext}`));
  assert.deepEqual(receipt.files.map(({ name }) => name).sort(), releaseNames(receipt).sort());
}

function checkReceipt(receipt, directory, expected = { version, commit: commit() }) {
  checkReceiptIdentity(receipt, expected);
  for (const file of receipt.files) assert.deepEqual(fileReceipt(directory, file.name), file);
}

export function writeBuildReceipt({ directory, target, signing, mode, receiptPath, parseYaml }) {
  const { ext, metadata } = targets[target];
  const installers = fs.readdirSync(directory).filter((name) => name.endsWith(`.${ext}`));
  assert.equal(installers.length, 1, 'Expected exactly one installer');
  const [installer] = installers;
  const updaterAsset = ext === 'dmg' ? installer.replace(/\.dmg$/, '.zip') : installer;
  if (target === 'darwin-arm64') fs.renameSync(path.join(directory, 'latest-mac.yml'), path.join(directory, metadata));
  const updateInfo = parseYaml(fs.readFileSync(path.join(directory, metadata), 'utf8'));
  const expectedFile = updateInfo.files.find(({ url }) => url === updaterAsset);
  assert.equal(updateInfo.version, version, 'Unexpected updater metadata version');
  assert(expectedFile, 'Updater metadata does not name the expected desktop asset');
  assert.equal(expectedFile.sha512, digest(path.join(directory, updaterAsset), 'sha512', 'base64'));
  // Non-differential NSIS metadata omits size; the SHA-256 receipt independently records it.
  if (expectedFile.size !== undefined)
    assert.equal(expectedFile.size, fs.statSync(path.join(directory, updaterAsset)).size);
  const receipt = {
    version,
    commit: commit(),
    target,
    mode,
    signing,
    updateFeedApproved: version !== '0.1.0-beta.1' && process.env.STUDIO_APPROVED_UPDATE_VERSION === version,
    installer,
  };
  receipt.files = releaseNames(receipt).map((name) => fileReceipt(directory, name));
  checkReceipt(receipt, directory);
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  writeJson(receiptPath, receipt);
}

export function qualifiedManifest(receipt, acceptance) {
  const installer = receipt.files.find(({ name }) => name === receipt.installer);
  assert.equal(acceptance.target, receipt.target);
  assert.equal(acceptance.artifactSha256, installer.sha256);
  assert.equal(acceptance.artifactBytes, installer.bytes);
  assert.equal(acceptance.status, 'passed');
  assert.equal(acceptance.smokeStatus, 'passed');
  assert.equal(acceptance.extensionQualification.status, 'passed');
  if (receipt.target.startsWith('darwin-')) {
    const signed = receipt.signing.status === darwinSigning.signed;
    assert.equal(acceptance.adHocSignatureVerified, !signed);
    assert.equal(acceptance.developerId, signed);
    assert.equal(acceptance.notarized, signed);
  }
  const outbound = receipt.target.startsWith('linux-') ? 'passed' : 'not-applicable';
  if (outbound === 'passed') {
    assert(acceptance.outboundGateSha256 && acceptance.wholeAppOutboundSha256);
    assert.equal(acceptance.hostNativeExternalAttempts, 0);
    assert.equal(acceptance.hostNativeUnparsedRecords, 0);
    assert.equal(acceptance.hostNativeClassificationErrors, 0);
    // Whole-app totals are report-only in the Provider audit. The qualifier
    // independently enforces its blocking Host/native scope and positive controls.
  }
  return {
    ...receipt,
    qualification: {
      installer: 'passed',
      providerSmoke: acceptance.smokeStatus,
      extensions: acceptance.extensionQualification.status,
      outbound,
    },
  };
}

function qualify() {
  const receipt = readJson(path.join(resultDir, 'build.json'));
  checkReceipt(receipt, artifactDir);
  const manifest = qualifiedManifest(receipt, readJson(path.join(resultDir, 'acceptance.json')));
  writeJson(path.join(artifactDir, `studio-${receipt.target}-sha256.json`), manifest);
  const installer = receipt.files.find(({ name }) => name === receipt.installer);
  const summary = `- ${receipt.target} · ${installer.name} · SHA-256 \`${installer.sha256}\` · ${receipt.signing.status}\n`;
  console.log(summary.trim());
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}

function qualificationReceipt(directory, target, expected) {
  const manifest = `studio-${target}-sha256.json`;
  const manifestFile = fileReceipt(directory, manifest);
  const receipt = readJson(path.join(directory, manifest));
  checkReceiptIdentity(receipt, expected);
  assert.equal(receipt.target, target);
  assert.equal(receipt.mode, 'release');
  const signed = !isUnsignedRelease(receipt.version);
  assert.equal(receipt.signing.status, targets[target].releaseSigning[signed ? 'signed' : 'unsigned']);
  assert.equal(typeof receipt.updateFeedApproved, 'boolean');
  if (signed && target.startsWith('darwin-')) {
    assert.match(receipt.signing.teamId, /^[A-Z0-9]{10}$/);
    assert.match(receipt.signing.notarySubmissionId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  }
  if (signed && target === 'win32-x64') {
    for (const signature of [receipt.signing.installer, receipt.signing.app]) {
      assert.match(signature.signerThumbprint, /^[a-f0-9]{40}$/i);
      assert.match(signature.timestampThumbprint, /^[a-f0-9]{40}$/i);
    }
  }
  assert.deepEqual(receipt.qualification, {
    installer: 'passed',
    providerSmoke: 'passed',
    extensions: 'passed',
    outbound: target.startsWith('linux-') ? 'passed' : 'not-applicable',
  });
  const { files, updateFeedApproved } = receipt;
  return {
    manifest: manifestFile,
    files,
    unreleased: updateFeedApproved ? [] : updaterFiles(receipt),
    updateFeedApproved,
  };
}

/** Collect the standalone WebUI packages that the same run installed and started. */
function webuiSources(downloadDir) {
  const sources = webuiTargets.flatMap((target) => {
    const directory = path.join(downloadDir, `web-cli-${target}`);
    const archive = `aelix-studio-web-${version}-${target.replace(/x64$/, 'x86_64')}.tar.gz`;
    const receipt = fileReceipt(directory, archive);
    const checksum = `${archive}.sha256`;
    assert.equal(fs.readFileSync(path.join(directory, checksum), 'utf8'), `${receipt.sha256}  ${archive}\n`);
    return [
      { directory, file: receipt },
      { directory, file: fileReceipt(directory, checksum) },
    ];
  });
  const directory = path.join(downloadDir, 'install-aelix-studio-web-script');
  const script = fs.readFileSync(path.join(directory, webuiInstaller), 'utf8');
  assert(script.includes(`VERSION="\${VERSION:-${version}}"`), 'The WebUI installer is not stamped with this version');
  return [...sources, { directory, file: fileReceipt(directory, webuiInstaller) }];
}

function webuiReceipt(directory, expected) {
  const receipt = readJson(path.join(directory, webuiManifest));
  assert.equal(receipt.version, expected.version);
  assert.equal(receipt.commit, expected.commit);
  return [fileReceipt(directory, webuiManifest), ...receipt.files];
}

function addFiles(destination, files) {
  for (const file of files) {
    assert(!destination.has(file.name), `Duplicate release asset: ${file.name}`);
    destination.set(file.name, file);
  }
}

/** A rehearsal stages the same files from a dry run, on any ref, for a build that has no tag yet. */
function stageRelease(downloadDir, releaseDir, evidenceDir, rehearsal = false) {
  const expected = { version, commit: commit() };
  const { GITHUB_REF, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env;
  if (!rehearsal) assert.equal(GITHUB_REF, `refs/tags/v${version}`);
  assert(/^\d+$/.test(GITHUB_RUN_ID) && /^\d+$/.test(GITHUB_RUN_ATTEMPT));
  const names = new Map();
  const sources = Object.keys(targets).map((target) => {
    const directory = path.join(downloadDir, `studio-build-${target}`);
    const { manifest, files, unreleased } = qualificationReceipt(directory, target, expected);
    addFiles(names, [manifest, ...files]);
    const built = [manifest.name, ...files.map(({ name }) => name), ...unreleased];
    assert.deepEqual(fs.readdirSync(directory).sort(), built.sort());
    for (const file of files) assert.deepEqual(fileReceipt(directory, file.name), file);
    return { directory, manifest, files };
  });
  const webui = webuiSources(downloadDir);
  fs.mkdirSync(releaseDir);
  fs.mkdirSync(evidenceDir);
  for (const { directory, manifest, files } of sources) {
    for (const { name } of [manifest, ...files])
      fs.copyFileSync(path.join(directory, name), path.join(releaseDir, name));
    fs.copyFileSync(path.join(directory, manifest.name), path.join(evidenceDir, manifest.name));
  }
  for (const { directory, file } of webui)
    fs.copyFileSync(path.join(directory, file.name), path.join(releaseDir, file.name));
  for (const directory of [releaseDir, evidenceDir])
    writeJson(path.join(directory, webuiManifest), { ...expected, files: webui.map(({ file }) => file) });
  const origin = {
    ...expected,
    ref: GITHUB_REF,
    runId: GITHUB_RUN_ID,
    attempt: GITHUB_RUN_ATTEMPT,
  };
  writeJson(path.join(evidenceDir, 'origin.json'), origin);
  verifyPublishedAssets(evidenceDir, releaseDir, origin);
  const staged = fs.readdirSync(releaseDir).map((name) => fileReceipt(releaseDir, name));
  const rows = staged.map(({ name, bytes, sha256 }) => `| ${name} | ${bytes} | \`${sha256}\` |`);
  const summary = ['| File | Bytes | SHA-256 |', '| --- | ---: | --- |', ...rows, ''].join('\n');
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}

/** Compare downloaded Release assets to immutable evidence from the successful tag workflow. */
export function verifyPublishedAssets(evidenceDir, publishedDir, origin) {
  assert.deepEqual(readJson(path.join(evidenceDir, 'origin.json')), origin);
  const expectedFiles = new Map();
  const manifests = [];
  const approvals = new Set();
  for (const target of Object.keys(targets)) {
    const { manifest, files, updateFeedApproved } = qualificationReceipt(evidenceDir, target, origin);
    addFiles(expectedFiles, [manifest, ...files]);
    manifests.push(manifest.name);
    approvals.add(updateFeedApproved);
  }
  addFiles(expectedFiles, webuiReceipt(evidenceDir, origin));
  assert.deepEqual(fs.readdirSync(evidenceDir).sort(), [...manifests, webuiManifest, 'origin.json'].sort());
  assert.equal(approvals.size, 1, 'Release installers disagree about updater approval');
  assert.deepEqual(fs.readdirSync(publishedDir).sort(), [...expectedFiles.keys()].sort());
  for (const [name, info] of expectedFiles) assert.deepEqual(fileReceipt(publishedDir, name), info);
  return approvals.has(true);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [, , operation, source, destination, evidence] = process.argv;
  if (operation === 'qualify') {
    qualify();
  } else if (['stage', 'rehearse'].includes(operation) && source && destination && evidence) {
    stageRelease(source, destination, evidence, operation === 'rehearse');
  } else if (operation === 'verify-mirror' && source && destination) {
    const { STUDIO_RELEASE_TAG, STUDIO_RELEASE_COMMIT, STUDIO_RELEASE_RUN, STUDIO_RELEASE_ATTEMPT } = process.env;
    const approved = verifyPublishedAssets(source, destination, {
      version: STUDIO_RELEASE_TAG.slice(1),
      commit: STUDIO_RELEASE_COMMIT,
      ref: `refs/tags/${STUDIO_RELEASE_TAG}`,
      runId: STUDIO_RELEASE_RUN,
      attempt: STUDIO_RELEASE_ATTEMPT,
    });
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `update_feed_approved=${approved}\n`);
  } else {
    throw new Error(
      'Use qualify, stage|rehearse <qualified-dir> <release-dir> <evidence-dir>, or verify-mirror <evidence-dir> <release-dir>'
    );
  }
}
