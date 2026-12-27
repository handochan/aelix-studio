/** Build the current host’s qualified installer without publication. */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { isUnsignedRelease, writeBuildReceipt } from './releaseReceipt.mjs';

const require = createRequire(import.meta.url);
const { build, Platform, Arch } = require('electron-builder');
const yaml = require('js-yaml');
const { prepareAioncore } = require('../../../packages/shared-scripts/src/prepare-aioncore.js');
const root = path.resolve(import.meta.dirname, '../../..');
const index = process.argv.indexOf('--runtime');
const runtime = index >= 0 ? path.resolve(process.argv[index + 1]) : path.join(root, '.local/studio-preview');
const target = `${process.platform}-${process.arch}`;
const baseline = JSON.parse(fs.readFileSync(path.join(root, 'scripts/studio-preview/baseline.json')));
if (!baseline.aioncore.assets[target]) throw new Error('Host has no declared Preview runtime target');
const option = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? path.resolve(process.argv[at + 1]) : fallback;
};
const run = (command, args) => {
  const result = spawnSync(command, args, { cwd: root, env: process.env, stdio: 'inherit', shell: false });
  if (result.status !== 0) throw new Error('Installer preparation failed');
};
const receiptPath = option('--receipt', null);
const signingMode = process.env.STUDIO_RELEASE_SIGNING ?? 'internal';
if (!['internal', 'unsigned', 'required'].includes(signingMode)) throw new Error('Invalid Studio release signing mode');
if (signingMode === 'unsigned' && !isUnsignedRelease())
  throw new Error('This product version has no approval for an unsigned public release');
const publicRelease = signingMode !== 'internal';
const signedRelease = signingMode === 'required';
const signMac = signedRelease && process.platform === 'darwin';
const signWindows = signedRelease && process.platform === 'win32';
if (publicRelease && !receiptPath) throw new Error('A public release requires a build receipt');
const requireEnv = (...names) => {
  const missing = names.filter((name) => !process.env[name]?.trim());
  if (missing.length) throw new Error(`Missing release signing configuration: ${missing.join(', ')}`);
};

if (!signedRelease) {
  // Even on a machine with a signing identity, internal and unsigned builds stay ad-hoc or unsigned.
  process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
  process.env.CSC_FOR_PULL_REQUEST = 'true';
  delete process.env.CSC_LINK;
  delete process.env.WIN_CSC_LINK;
} else if (signMac) {
  requireEnv('CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID');
  if (!/^[A-Z0-9]{10}$/.test(process.env.APPLE_TEAM_ID)) throw new Error('Invalid Apple Developer Team ID');
} else if (signWindows) {
  requireEnv(
    'AZURE_TENANT_ID',
    'AZURE_CLIENT_ID',
    'AZURE_CLIENT_SECRET',
    'WINDOWS_SIGNING_ENDPOINT',
    'WINDOWS_SIGNING_ACCOUNT',
    'WINDOWS_SIGNING_PROFILE',
    'WINDOWS_SIGNING_PUBLISHER'
  );
}

const payload = option('--payload', path.join(root, '.local/packaging/runtime'));
if (!fs.existsSync(payload))
  run(path.join(runtime, 'native', ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'])), [
    '-B',
    path.join(import.meta.dirname, 'bundle.py'),
    '--runtime',
    runtime,
    '--output',
    payload,
  ]);
const manifest = JSON.parse(fs.readFileSync(path.join(payload, 'manifest.json')));
if (manifest.schema !== 'aelix.studio-preview.runtime/1' || manifest.target !== target || manifest.nativePatches.length)
  throw new Error('Invalid Preview payload');
const { createHash } = await import('node:crypto');
const digest = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const managedSource = path.join(root, 'packages/web-host/src/studio-extensions/launch');
if (
  manifest.baselineSha256 !== digest(path.join(root, 'scripts/studio-preview/baseline.json')) ||
  manifest.preparedReceiptSha256 !== digest(path.join(runtime, 'receipt.json'))
)
  throw new Error('Stale payload: archive the owned .local/packaging/runtime and rebuild');
for (const [name, source] of [
  ...['bundle.py', 'launch.py', 'build.mjs', 'runtime.py', 'build-requirements.txt', 'native-requirements.lock'].map(
    (name) => [name, path.join(import.meta.dirname, name)]
  ),
  ['launch.cjs', path.join(import.meta.dirname, '../host-release/launch.cjs')],
  ['managedSnapshot.py', path.join(managedSource, 'managedSnapshot.py')],
  ...['managed_module.py', 'LICENSE', 'NOTICE'].map((name) => [
    'managed-verifier/' + name,
    path.join(managedSource, 'upstream', name),
  ]),
])
  if (manifest.recipeSha256?.[name] !== digest(source))
    throw new Error('Stale payload recipe: archive the owned .local/packaging/runtime and rebuild');
const inventory = JSON.parse(fs.readFileSync(path.join(payload, 'checksums.json')));
const current = fs
  .readdirSync(payload, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() || entry.isSymbolicLink())
  .map((entry) => path.relative(payload, path.join(entry.parentPath, entry.name)))
  .filter((relative) => relative !== 'checksums.json')
  .sort();
if (JSON.stringify(current) !== JSON.stringify(Object.keys(inventory).sort()))
  throw new Error('Preview payload inventory changed');
for (const [relative, expected] of Object.entries(inventory)) {
  const file = path.resolve(payload, relative);
  if (!file.startsWith(payload + path.sep) || !fs.realpathSync(file).startsWith(payload + path.sep))
    throw new Error('Preview payload path escaped');
  if (expected.startsWith('symlink:')) {
    if (
      !fs.lstatSync(file).isSymbolicLink() ||
      path.isAbsolute(fs.readlinkSync(file)) ||
      fs.readlinkSync(file) !== expected.slice(8)
    )
      throw new Error('Preview payload symlink changed');
  } else if (!fs.lstatSync(file).isFile() || digest(file) !== expected)
    throw new Error('Preview payload bytes changed');
}
if (process.argv.includes('--verify-only')) {
  console.log('Preview payload identity and inventory verified');
  process.exit(0);
}
run('bun', ['run', 'package']);
run('node', ['scripts/build-mcp-servers.js']);
prepareAioncore({
  projectRoot: root,
  platform: process.platform,
  arch: process.arch,
  version: require('../../../package.json').aioncoreVersion,
});
const prepared = JSON.parse(fs.readFileSync(path.join(runtime, 'receipt.json')));
if (
  digest(
    path.join(
      root,
      'resources/bundled-aioncore',
      target,
      process.platform === 'win32' ? 'aelix-studio-host.exe' : 'aelix-studio-host'
    )
  ) !== prepared.aioncoreBinarySha256
)
  throw new Error('Prepared packaging host differs from the qualified pinned host release');
run('node', ['scripts/prepareHubResources.js']);
const config = yaml.load(fs.readFileSync(path.join(root, 'packages/desktop/electron-builder.yml'), 'utf8'));
config.extraResources.push({ from: payload, to: 'studio-preview' });
config.directories.output = option('--output', path.join(root, '.local/provider-installer/artifacts'));
config.electronDist = path.join(path.dirname(require.resolve('electron/package.json')), 'dist');
// macOS updates use the ZIP. The DMG receives its own staple before installer qualification.
config.dmg = { ...config.dmg, sign: signMac, writeUpdateInfo: false };
config.mac = signMac
  ? { ...config.mac, forceCodeSigning: true, notarize: true }
  : { ...config.mac, identity: '-', notarize: false };
config.win = signWindows
  ? {
      ...config.win,
      forceCodeSigning: true,
      azureSignOptions: {
        endpoint: process.env.WINDOWS_SIGNING_ENDPOINT,
        codeSigningAccountName: process.env.WINDOWS_SIGNING_ACCOUNT,
        certificateProfileName: process.env.WINDOWS_SIGNING_PROFILE,
        publisherName: process.env.WINDOWS_SIGNING_PUBLISHER,
      },
    }
  : { ...config.win, signExecutable: false };
const afterPack = require(path.join(root, config.afterPack));
const builderRequire = createRequire(require.resolve('electron-builder'));
const { listPackage } = createRequire(builderRequire.resolve('app-builder-lib'))('@electron/asar');
config.afterPack = async (context) => {
  await afterPack(context);
  const resources =
    context.electronPlatformName === 'darwin'
      ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
      : path.join(context.appOutDir, 'resources');
  const members = listPackage(path.join(resources, 'app.asar'));
  if (members.some((name) => /^[\\/]packages[\\/]web-cli(?:[\\/]|$)/.test(name)))
    throw new Error('Standalone WebUI sources leaked into the desktop ASAR');
};
config.afterSign = undefined;
delete config.electronDownload;
const platform = { darwin: Platform.MAC, linux: Platform.LINUX, win32: Platform.WINDOWS }[process.platform];
const formats = { darwin: ['dmg', 'zip'], linux: ['deb'], win32: ['nsis'] }[process.platform];
const capture = (command, args, options) => {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim();
  } catch (error) {
    throw new Error(`Signing command failed: ${command} ${args[0]} (exit ${error.status ?? 'unknown'})`);
  }
};
const verifyDeveloperId = (file, deep = false) => {
  // Apple trust anchor + Developer ID Application certificate extension + expected team.
  const requirement = `=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${process.env.APPLE_TEAM_ID}"`;
  capture('codesign', ['--verify', '--strict', ...(deep ? ['--deep'] : []), '-R', requirement, file]);
};
const verifyStaple = (file) => capture('xcrun', ['stapler', 'validate', file]);
const verifyAuthenticode = (file) => {
  const signature = capture(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `
      $ErrorActionPreference = 'Stop'
      $signature = Get-AuthenticodeSignature -LiteralPath $env:STUDIO_SIGNED_FILE
      if ($signature.Status -ne 'Valid' -or -not $signature.TimeStamperCertificate) {
        throw "Studio Authenticode signature is invalid or lacks a timestamp"
      }
      if ($signature.SignerCertificate.GetNameInfo('SimpleName', $false) -cne $env:WINDOWS_SIGNING_PUBLISHER) {
        throw "Unexpected Studio Authenticode publisher"
      }
      @{
        signerThumbprint = $signature.SignerCertificate.Thumbprint
        timestampThumbprint = $signature.TimeStamperCertificate.Thumbprint
      } | ConvertTo-Json -Compress
    `,
    ],
    { env: { ...process.env, STUDIO_SIGNED_FILE: file } }
  );
  return JSON.parse(signature);
};
const signing = { status: process.platform === 'darwin' ? 'ad-hoc' : 'unsigned' };
if (signMac) {
  config.afterSign = ({ appOutDir, packager }) => {
    const app = path.join(appOutDir, `${packager.appInfo.productFilename}.app`);
    verifyDeveloperId(app, true);
    verifyStaple(app);
  };
  config.artifactBuildCompleted = ({ file, target: artifactTarget }) => {
    if (artifactTarget?.name !== 'dmg') return;
    verifyDeveloperId(file);
    const result = JSON.parse(
      capture('xcrun', [
        'notarytool',
        'submit',
        file,
        '--apple-id',
        process.env.APPLE_ID,
        '--password',
        process.env.APPLE_APP_SPECIFIC_PASSWORD,
        '--team-id',
        process.env.APPLE_TEAM_ID,
        '--wait',
        '--timeout',
        '25m',
        '--output-format',
        'json',
      ])
    );
    if (result.status !== 'Accepted' || !result.id) throw new Error('Apple did not accept the Studio DMG');
    capture('xcrun', ['stapler', 'staple', file]);
    verifyStaple(file);
    verifyDeveloperId(file);
    Object.assign(signing, {
      status: 'developer-id-notarized-stapled',
      teamId: process.env.APPLE_TEAM_ID,
      notarySubmissionId: result.id,
    });
  };
}
const artifacts = await build({
  targets: platform.createTarget(formats, process.arch === 'arm64' ? Arch.arm64 : Arch.x64),
  config,
  publish: 'never',
});

if (signMac && signing.status !== 'developer-id-notarized-stapled')
  throw new Error('No signed and stapled DMG receipt was generated');
if (signWindows) {
  const installers = artifacts.filter((file) => file.endsWith('.exe'));
  if (installers.length !== 1) throw new Error('Expected one signed NSIS installer');
  Object.assign(signing, {
    status: 'authenticode-timestamped',
    installer: verifyAuthenticode(installers[0]),
    app: verifyAuthenticode(path.join(config.directories.output, 'win-unpacked', 'Aelix Studio.exe')),
  });
}
if (publicRelease && process.platform === 'linux') signing.status = 'not-applicable';
if (receiptPath)
  writeBuildReceipt({
    directory: config.directories.output,
    target,
    signing,
    mode: publicRelease ? 'release' : 'internal',
    receiptPath,
    parseYaml: yaml.load,
  });
