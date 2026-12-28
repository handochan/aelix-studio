/**
 * Notices for the npm packages inside a Studio package.
 *
 * npm code ships in two ways: compiled into a bundle, or copied as it is. Every bundler run records
 * the packages it took in, and a packed desktop app lists the packages it carries. The notices are
 * written from these two lists, so they name what ships and not the whole development tree.
 */
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '../../..');
const LICENSE_TEXTS = path.join(__dirname, 'licenses');

/** Licenses whose terms the notices file meets. Any other license stops the build. */
const ALLOWED_LICENSES = new Set([
  '0BSD',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BlueOak-1.0.0',
  'CC0-1.0',
  'ISC',
  'MIT',
  'MPL-2.0',
  'OFL-1.1',
  'Unlicense',
]);

/**
 * Licenses that a person accepted for one version of one package, because its package.json names no
 * license, names it loosely, or names one that is not on the list above.
 */
const REVIEWED_LICENSES = {
  'argparse@2.0.1': 'Python-2.0',
  'duck@0.1.12': 'BSD-2-Clause',
  'khroma@2.1.0': 'MIT',
  'pako@1.0.11': 'MIT AND Zlib',
  'qrcode-terminal@0.12.0': 'Apache-2.0',
};

/** Texts for parts of a package whose license the package itself does not ship. */
const ADDED_TEXTS = { katex: 'katex-fonts.txt', 'monaco-editor': 'monaco-codicons.txt', pako: 'pako-zlib.txt' };

const LICENSE_FILE = /(?:licen[sc]e|copying|copyright|notice)[^/]*$/i;
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/i;
const CODE_FILE = /\.(?:[cm]?[jt]sx?|json|map|css|html|svg)$/i;
const PACKAGE_MANIFEST = /\/node_modules\/(?:@[^/]+\/)?[^@/][^/]*\/package\.json$/;
const RULE = '='.repeat(80);

const HEADER = `Third-party notices for the npm packages in Aelix Studio

Aelix Studio contains the npm packages below, compiled into its own files or copied as published.
Each entry names the package, its license and its source, followed by the license texts it ships.
This file covers npm packages only. LICENSE and NOTICE cover Aelix Studio itself.`;

const toPosix = (file) => file.replaceAll('\\', '/');
const compare = (left, right) => (left < right ? -1 : Number(left > right));
const readText = (file) =>
  fs
    .readFileSync(file, 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/^(?:[ \t]*\n)+|\s+$/g, '');
const readManifest = (folder) => JSON.parse(readText(path.join(folder, 'package.json')));
const recordFile = (bundle, root) => path.join(root, 'out/third-party', `${bundle}.json`);

/** Save which npm packages the files of one bundle belong to. Studio's own files belong to none. */
function recordPackages(bundle, files, root = PROJECT_ROOT) {
  const folders = files
    .map((file) => /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+/.exec(toPosix(path.resolve(root, file)))?.[0])
    .filter(Boolean)
    .map((folder) => toPosix(path.relative(root, folder)));
  const record = recordFile(bundle, root);
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(record, `${JSON.stringify([...new Set(folders)].toSorted(compare), null, 2)}\n`);
}

/** The file behind a module of a Vite build, whose id can start with a NUL and end with a query. */
function moduleFile(id) {
  const file = id.replaceAll('\0', '').split('?')[0];
  // Vite adds helpers of its own to a bundle. Those for CommonJS come with the vite package as well.
  return /^(?:vite\/|commonjsHelpers\.js$)/.test(file) ? require.resolve('vite/package.json') : file;
}

/**
 * Vite plugin that records the npm packages of one bundle. Workers are bundles of their own, so give
 * the same plugin to `worker.plugins`.
 *
 * @returns {import('vite').Plugin}
 */
function recordBundledPackages(bundle, root = PROJECT_ROOT) {
  const files = new Set();
  return {
    name: 'record-bundled-packages',
    generateBundle(_options, output) {
      for (const chunk of Object.values(output)) {
        for (const [id, { renderedLength }] of Object.entries(chunk.modules ?? {})) {
          const file = moduleFile(id);
          // A script with length zero left no code in the bundle. Styles always say zero, because they
          // go to a file of their own.
          if (renderedLength > 0 || !SCRIPT_FILE.test(file)) files.add(file);
        }
      }
    },
    writeBundle() {
      recordPackages(bundle, [...files], root);
    },
  };
}

/** The files that put code into a bundle, from the metafile of esbuild or Bun. */
function bundledFiles({ outputs }) {
  return Object.values(outputs).flatMap(({ inputs }) =>
    Object.keys(inputs).filter((file) => inputs[file].bytesInOutput > 0)
  );
}

/** Folders of the npm packages that were compiled into the named bundles. */
function bundledPackages(bundles, root = PROJECT_ROOT) {
  return bundles.flatMap((bundle) => {
    const record = recordFile(bundle, root);
    if (!fs.existsSync(record)) throw new Error(`Build the ${bundle} bundle again: ${record} is missing`);
    return JSON.parse(readText(record)).map((folder) => path.resolve(root, folder));
  });
}

/** Folders of the npm packages that an app archive carries as they are, without Studio's workspaces. */
function archivedPackages(archive, root = PROJECT_ROOT) {
  const builderRequire = createRequire(require.resolve('electron-builder'));
  const { extractFile, listPackage } = createRequire(builderRequire.resolve('app-builder-lib'))('@electron/asar');
  const store = path.join(root, 'node_modules/.bun');
  const installed = fs.readdirSync(store);
  const workspaces = new Set(
    fs
      .readdirSync(path.join(root, 'packages'))
      .map((name) => path.join(root, 'packages', name))
      .filter((folder) => fs.existsSync(path.join(folder, 'package.json')))
      .map((folder) => readManifest(folder).name)
  );
  return listPackage(archive)
    .filter((member) => PACKAGE_MANIFEST.test(toPosix(member)))
    .map((member) => JSON.parse(extractFile(archive, member.slice(1)).toString('utf8')))
    .filter(({ name }) => !workspaces.has(name))
    .map(({ name, version }) => {
      const id = `${name.replace('/', '+')}@${version}`;
      // Bun adds a hash to the folder of a package that has peer dependencies.
      const folder = installed.find((entry) => entry === id || entry.startsWith(`${id}+`));
      if (!folder) throw new Error(`The app carries ${name}@${version}, which is not installed in ${store}`);
      return path.join(store, folder, 'node_modules', name);
    });
}

/** The license of a package if it may ship: reviewed for this version, or one on the list. */
function acceptedLicense({ name, version, license, licenses }) {
  const reviewed = REVIEWED_LICENSES[`${name}@${version}`];
  if (reviewed) return reviewed;
  // Old manifests have { type } objects, or a list of them to choose from.
  const declared = [license ?? licenses ?? []].flat().map((entry) => entry?.type ?? entry);
  const expression = declared.join(' OR ').replace(/^\(([^()]*)\)$/, '$1');
  // A nested expression counts as unknown until a person has read it.
  if (/[()]/.test(expression)) return undefined;
  const choices = expression.split(' OR ').map((choice) => choice.split(' AND '));
  return choices.some((ids) => ids.every((id) => ALLOWED_LICENSES.has(id))) ? expression : undefined;
}

/** The copyright line in the readme of a package, or else one that names its author. */
function copyrightLine(folder, { name, author }) {
  const readme = fs.readdirSync(folder).find((file) => /^readme/i.test(file));
  const stated = readme && /^\W*(copyright\b.*\d{4}.*)$/im.exec(readText(path.join(folder, readme)))?.[1];
  return (
    stated?.replace('&lt;', '<').replace('&gt;', '>') ??
    `Copyright (c) ${(author?.name ?? author) || `the authors of ${name}`}`
  );
}

/** The license files of a package, or the standard text of its license if it ships none. */
function licenseTexts(folder, manifest, license) {
  const texts = fs
    .readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && LICENSE_FILE.test(entry.name) && !CODE_FILE.test(entry.name))
    .map((entry) => toPosix(path.relative(folder, path.join(entry.parentPath, entry.name))))
    .filter((file) => !file.includes('node_modules/'))
    .toSorted(compare)
    .map((file) => `--- ${file} ---\n\n${readText(path.join(folder, file))}`);
  const standard = path.join(LICENSE_TEXTS, `${license}.txt`);
  if (!texts.length && fs.existsSync(standard)) {
    const source = `--- no license file in the package, standard text of ${license} ---`;
    texts.push(`${source}\n\n${copyrightLine(folder, manifest)}\n\n${readText(standard)}`);
  }
  const added = ADDED_TEXTS[manifest.name];
  if (added) texts.push(`--- added for this package ---\n\n${readText(path.join(LICENSE_TEXTS, added))}`);
  return texts;
}

/** A web address for the source of a package. */
function sourceAddress({ name, repository, homepage }) {
  const declared = typeof repository === 'string' ? repository : repository?.url;
  return (declared ?? homepage ?? `https://www.npmjs.com/package/${name}`)
    .replace(/^(?:github:)?([\w.-]+\/[\w.-]+)$/, 'https://github.com/$1')
    .replace(/^(?:git\+)?(?:https?|git|ssh):\/\/(?:[^@/]+@)?/, 'https://')
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/\.git$/, '');
}

/**
 * Write THIRD-PARTY-NOTICES.txt for the npm packages in the given folders and return how many it names.
 * The optional note goes to the top of the file. Throws when a package has no accepted license or no
 * license text.
 */
function writeThirdPartyNotices(directory, folders, note) {
  const notices = new Map();
  const problems = [];
  for (const folder of folders) {
    const manifest = readManifest(folder);
    const { name, version } = manifest;
    if (notices.has(`${name}@${version}`)) continue;
    const license = acceptedLicense(manifest);
    const texts = license ? licenseTexts(folder, manifest, license) : [];
    if (!license) {
      problems.push(`${name}@${version}: ${JSON.stringify(manifest.license ?? manifest.licenses) ?? 'no license'}`);
    } else if (!texts.length) problems.push(`${name}@${version}: no license text for ${license}`);
    const title = `${name} ${version}\nLicense: ${license}\nSource: ${sourceAddress(manifest)}`;
    notices.set(`${name}@${version}`, { name, version, text: [`${RULE}\n${title}`, ...texts].join('\n\n') });
  }
  if (problems.length) {
    throw new Error(
      `These npm packages would ship without an accepted license:\n  ${problems.toSorted(compare).join('\n  ')}\n` +
        'Read their license, then see REVIEWED_LICENSES in packages/shared-scripts/src/third-party-notices.js.'
    );
  }
  const entries = [...notices.values()]
    .toSorted((left, right) => compare(left.name, right.name) || compare(left.version, right.version))
    .map(({ text }) => text);
  const parts = [HEADER, note, ...entries].filter(Boolean);
  fs.writeFileSync(path.join(directory, 'THIRD-PARTY-NOTICES.txt'), `${parts.join('\n\n')}\n`);
  return entries.length;
}

/**
 * Put the licenses of the libraries inside the bundled Python next to the app's other license files.
 * The repository keeps them per build of that Python, so another build needs a file of its own.
 */
function copyPythonLicenses(resources) {
  const python = path.join(resources, 'studio-preview/python');
  // Packages without the Preview runtime contain no Python.
  if (!fs.existsSync(python)) return;
  const file = `python-${readText(path.join(python, 'BUILD'))}.txt`;
  const licenses = path.join(LICENSE_TEXTS, file);
  if (!fs.existsSync(licenses)) {
    throw new Error(`Another Python build is bundled. Add packages/shared-scripts/src/licenses/${file} for it.`);
  }
  fs.copyFileSync(licenses, path.join(resources, 'LICENSE.python.txt'));
}

module.exports = {
  archivedPackages,
  bundledFiles,
  bundledPackages,
  copyPythonLicenses,
  recordBundledPackages,
  recordPackages,
  writeThirdPartyNotices,
};
