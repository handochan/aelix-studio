#!/usr/bin/env node
/**
 * Build builtin MCP server scripts as fully self-contained CJS bundles.
 *
 * electron-vite's externalizeDepsPlugin leaves all npm packages as require()
 * calls, which works for Electron's main process (ASAR virtual FS patches
 * require()) but fails when an external `node` process runs the script from
 * app.asar.unpacked — there is no ASAR support there.
 *
 * This script uses esbuild's programmatic API (instead of CLI flags) to avoid
 * shell-quoting issues with special characters in --define values.
 */

const esbuild = require('esbuild');
const path = require('path');
const fs = require('node:fs/promises');
const { bundledFiles, recordPackages } = require('../packages/shared-scripts/src/third-party-notices.js');

const ROOT = path.resolve(__dirname, '..');

const SHARED_OPTIONS = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
  tsconfig: path.join(ROOT, 'tsconfig.json'),
  loader: { '.wasm': 'empty' },
  metafile: true,
};

async function main() {
  await require('./outbound-audit/bundles/spellcheck.cjs').prepare();
  const chromePackage = require.resolve('chrome-devtools-mcp/package.json');
  if (require(chromePackage).version !== '0.16.0') throw new Error('Unexpected browser MCP version');
  await fs.cp(path.dirname(chromePackage), path.join(ROOT, 'out/main/chrome-devtools-mcp'), { recursive: true });
  const builds = await Promise.all([
    esbuild.build({
      ...SHARED_OPTIONS,
      entryPoints: [path.join(ROOT, 'packages/desktop/src/process/resources/builtinMcp/imageGenServer.ts')],
      outfile: path.join(ROOT, 'out/main/builtin-mcp-image-gen.js'),
    }),
    esbuild.build({
      ...SHARED_OPTIONS,
      entryPoints: [path.join(ROOT, 'packages/desktop/src/process/resources/builtinMcp/browserServer.ts')],
      outfile: path.join(ROOT, 'out/main/builtin-mcp-browser.js'),
    }),
  ]);
  recordPackages('mcp-servers', [chromePackage, ...builds.flatMap(({ metafile }) => bundledFiles(metafile))]);
}

main().catch((err) => {
  console.error('MCP server build failed:', err);
  process.exit(1);
});
