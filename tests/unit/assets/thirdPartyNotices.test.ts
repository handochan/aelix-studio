import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { build } from 'vite';

const {
  archivedPackages,
  bundledFiles,
  bundledPackages,
  copyPythonLicenses,
  recordBundledPackages,
  recordPackages,
  writeThirdPartyNotices,
} = require('../../../packages/shared-scripts/src/third-party-notices');

const projectRoot = resolve(__dirname, '../../..');
const installed = (name: string): string => realpathSync(resolve(projectRoot, 'node_modules', name));
const versionOf = (name: string): string =>
  (JSON.parse(readFileSync(join(installed(name), 'package.json'), 'utf8')) as { version: string }).version;

describe('third-party notices', () => {
  let root: string;
  const notices = (): string => readFileSync(join(root, 'THIRD-PARTY-NOTICES.txt'), 'utf8');

  function write(file: string, content: string): void {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }

  /** Add a package to the fixture and return its folder. */
  function addPackage(name: string, manifest: Record<string, unknown>, files: Record<string, string> = {}): string {
    const folder = `node_modules/${name}`;
    write(`${folder}/package.json`, JSON.stringify({ name, version: '1.0.0', ...manifest }));
    for (const [file, content] of Object.entries(files)) write(`${folder}/${file}`, content);
    return join(root, folder);
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'third-party-notices-')));
  });

  // On Windows a file that was just written can stay open for a moment.
  afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  it('gives each package its license, source and texts, in the same order every time', () => {
    const folders = ['react', 'monaco-editor', 'katex', 'mermaid', '@arco-design/web-react'].map(installed);
    expect(writeThirdPartyNotices(root, folders)).toBe(5);
    const first = notices();
    expect(writeThirdPartyNotices(root, [...folders, ...folders].toReversed())).toBe(5);
    expect(notices()).toBe(first);

    const titles = [...first.matchAll(/^={80}\n(\S+) /gm)].map(([, name]) => name);
    expect(titles).toEqual(['@arco-design/web-react', 'katex', 'mermaid', 'monaco-editor', 'react']);
    expect(first).toContain(
      `\nreact ${versionOf('react')}\nLicense: MIT\nSource: https://github.com/facebook/react\n\n--- LICENSE ---\n\nMIT License\n`
    );
    expect(first).toContain('Copyright (c) Meta Platforms, Inc. and affiliates.');
    // Parts of a package with a license of their own.
    expect(first).toContain('--- ThirdPartyNotices.txt ---');
    expect(first).toContain('SIL OPEN FONT LICENSE Version 1.1');
    expect(first).toMatch(/codicon\.ttf has its own license:[\s\S]+Attribution 4\.0 International\n\n=+\n/);
    expect(first).not.toContain(projectRoot);
  });

  it('puts a note above the packages', () => {
    const folder = addPackage('noted', { license: 'MIT' });
    writeThirdPartyNotices(root, [folder], 'See LICENSE.bun.md.');
    expect(notices()).toMatch(/^Third-party notices [\s\S]+\n\nSee LICENSE\.bun\.md\.\n\n={80}\nnoted 1\.0\.0\n/);
    writeThirdPartyNotices(root, [folder]);
    expect(notices()).not.toContain('undefined');
  });

  it('uses the standard text and the copyright line of a package without a license file', () => {
    const readme = '# stated\n\n## License\n\nMIT\n\nCopyright (c) 2012 Ada &lt;ada@example.com&gt;\n';
    writeThirdPartyNotices(root, [
      addPackage('stated', { license: 'MIT', author: 'Somebody Else' }, { 'Readme.md': readme }),
      addPackage('authored', { license: 'Apache-2.0', author: { name: 'Grace' } }),
      addPackage('silent', { license: 'MIT', repository: 'someone/silent' }, { 'src/license.js': 'code' }),
    ]);
    const [, authored, silent, stated] = notices().split(/^={80}\n/m);
    expect(stated).toContain('standard text of MIT ---\n\nCopyright (c) 2012 Ada <ada@example.com>\n\nPermission is');
    expect(authored).toMatch(/Copyright \(c\) Grace\n\n +Apache License\n +Version 2\.0/);
    expect(silent).toContain('Source: https://github.com/someone/silent\n');
    expect(silent).toContain('Copyright (c) the authors of silent\n');
    expect(silent).not.toContain('code');
  });

  it('stops for a package without an accepted license, and names every one', () => {
    const refused = {
      unnamed: {},
      copyleft: { license: 'GPL-3.0-only' },
      both: { license: '(MIT AND GPL-2.0-only)' },
      nested: { license: 'GPL-2.0-only AND (ISC OR MIT OR X11)' },
      old: { licenses: [{ type: 'BSD' }] },
      // The license of argparse was accepted for that package in one version only.
      argparse: { license: 'Python-2.0', version: '9.0.0' },
    };
    const folders = Object.entries(refused).map(([name, manifest]) =>
      addPackage(name, manifest, { LICENSE: 'Permission is hereby granted' })
    );
    folders.push(addPackage('fine', { license: '(MIT OR GPL-3.0-or-later)' }, { LICENSE: 'text' }));
    folders.push(addPackage('textless', { license: 'BlueOak-1.0.0' }));

    let message = '';
    try {
      writeThirdPartyNotices(root, folders);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message.match(/^ {2}\S+/gm)?.map((line) => line.trim())).toEqual([
      'argparse@9.0.0:',
      'both@1.0.0:',
      'copyleft@1.0.0:',
      'nested@1.0.0:',
      'old@1.0.0:',
      'textless@1.0.0:',
      'unnamed@1.0.0:',
    ]);
    expect(message).toContain('unnamed@1.0.0: no license\n');
    expect(message).toContain('textless@1.0.0: no license text for BlueOak-1.0.0\n');
    expect(existsSync(join(root, 'THIRD-PARTY-NOTICES.txt'))).toBe(false);
  });

  it('records what a Vite build puts into its chunks, styles and workers', async () => {
    addPackage('used', { type: 'module', main: 'index.js' }, { 'index.js': "export const used = 'used';" });
    addPackage('unused', { type: 'module', main: 'index.js' }, { 'index.js': "export const unused = 'unused';" });
    addPackage('threaded', { type: 'module', main: 'index.js' }, { 'index.js': "export const threaded = 'yes';" });
    addPackage('styled', {}, { 'theme.css': '.styled { color: red; }' });
    write('worker.js', "import { threaded } from 'threaded';\npostMessage(threaded);\n");
    write(
      'entry.js',
      [
        "import { used } from 'used';",
        "import { unused } from 'unused';",
        "import('styled/theme.css');",
        "new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });",
        'console.log(used);',
      ].join('\n')
    );
    const recorder = recordBundledPackages('renderer', root);
    await build({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [recorder],
      worker: { plugins: () => [recorder] },
      build: {
        outDir: 'out/renderer',
        rollupOptions: {
          input: join(root, 'entry.js'),
          // The renderer build assigns packages to a chunk like this, also those that end up unused.
          output: { manualChunks: (id) => (id.includes('node_modules') ? 'vendor' : undefined) },
        },
      },
    });

    // The helper that loads a chunk later is code of Vite itself.
    const names = bundledPackages(['renderer'], root).map((folder: string) => basename(folder));
    expect(names.toSorted()).toEqual(['styled', 'threaded', 'used', 'vite']);
  });

  it('takes the packages of an esbuild or Bun metafile that put code into the output', () => {
    const files = bundledFiles({
      outputs: {
        'server.js': {
          inputs: {
            'node_modules/.bun/a@1.0.0/node_modules/a/index.js': { bytesInOutput: 10 },
            'node_modules/.bun/a@1.0.0/node_modules/a/more.js': { bytesInOutput: 10 },
            'node_modules/.bun/@scope+b@1.0.0/node_modules/@scope/b/lib/index.js': { bytesInOutput: 1 },
            'node_modules/.bun/c@1.0.0/node_modules/c/index.js': { bytesInOutput: 0 },
            'packages/web-cli/src/index.ts': { bytesInOutput: 5 },
          },
        },
      },
    });
    recordPackages('server', files, root);
    expect(bundledPackages(['server'], root)).toEqual([
      join(root, 'node_modules/.bun/@scope+b@1.0.0/node_modules/@scope/b'),
      join(root, 'node_modules/.bun/a@1.0.0/node_modules/a'),
    ]);
    expect(() => bundledPackages(['server', 'other'], root)).toThrow('Build the other bundle again');
  });

  it('ships the licenses that belong to the bundled Python build, and refuses another build', () => {
    copyPythonLicenses(root);
    expect(existsSync(join(root, 'LICENSE.python.txt'))).toBe(false);

    write('studio-preview/python/BUILD', '20261021');
    copyPythonLicenses(root);
    const licenses = readFileSync(join(root, 'LICENSE.python.txt'), 'utf8');
    expect(licenses).toContain('python-build-standalone, build 20261021');
    // Every library of the table has its text below, apart from the two that the file names as missing.
    const table = licenses.split('Installers for\n')[1].split('\n\n')[0].split('\n');
    const libraries = table.map((line) => line.trim().split(/ {2,}/)[0].replace(' (liblzma)', ''));
    const texts = [...licenses.matchAll(/^={80}\n(.+)\n\n/gm)].map(([, title]) => title);
    const missing = libraries.filter((library) => !texts.some((title) => title.startsWith(library)));
    expect(missing).toEqual(['SQLite', 'Tix', 'libX11']);
    expect(licenses).toContain('SQLite is in the public domain.');
    expect(licenses).toMatch(/not in this file, LICENSE\.libX11\.txt and LICENSE\.tix\.txt/);

    write('studio-preview/python/BUILD', '20270101\n');
    expect(() => copyPythonLicenses(root)).toThrow('src/licenses/python-20270101.txt');
  });

  it('finds the packages that a packed app carries as they are', async () => {
    const builder = createRequire(require.resolve('electron-builder'));
    const { createPackage, extractFile, listPackage } = createRequire(builder.resolve('app-builder-lib'))(
      '@electron/asar'
    ) as {
      createPackage: (source: string, archive: string) => Promise<void>;
      extractFile: (archive: string, member: string) => Buffer;
      listPackage: (archive: string) => string[];
    };
    // The library remembers the list of an archive by its path, so every archive gets its own name.
    const pack = async (name: string): Promise<string> => {
      const archive = join(root, name);
      await createPackage(join(root, 'app'), archive);
      // It also returns before the last bytes are written.
      const manifests = listPackage(archive).filter((member) => member.endsWith('package.json'));
      await vi.waitFor(
        () => manifests.map((member) => JSON.parse(String(extractFile(archive, member.slice(1))))),
        9000
      );
      return archive;
    };
    const carry = (folder: string, name: string, version: string): void =>
      write(`app/node_modules/${folder}/package.json`, JSON.stringify({ name, version }));

    carry('react', 'react', versionOf('react'));
    carry('react/cjs', 'not-a-package-folder', '1.0.0');
    carry('react/node_modules/@codemirror/state', '@codemirror/state', versionOf('@codemirror/state'));
    carry('@aionui/web-host', '@aionui/web-host', '0.0.0');
    write('app/package.json', JSON.stringify({ name: 'aelix-studio', version: '0.1.0' }));
    const folders = archivedPackages(await pack('app.asar')) as string[];
    expect(folders.map((folder) => realpathSync(folder)).toSorted()).toEqual(
      [installed('@codemirror/state'), installed('react')].toSorted()
    );

    carry('unknown', 'unknown', '1.0.0');
    const archive = await pack('unknown.asar');
    expect(() => archivedPackages(archive)).toThrow('The app carries unknown@1.0.0, which is not installed');
  });
});
