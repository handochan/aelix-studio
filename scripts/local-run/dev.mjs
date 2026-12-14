import { fileURLToPath } from 'node:url';
import { runIsolated } from './isolation.mjs';

const vite = fileURLToPath(new URL('../../node_modules/electron-vite/bin/electron-vite.js', import.meta.url));
try {
  process.exitCode = await runIsolated(
    process.execPath,
    [vite, 'dev', '--config', 'packages/desktop/electron.vite.config.ts', ...process.argv.slice(2)],
    { env: { ...process.env, AIONUI_DISABLE_AUTO_UPDATE: '1' } }
  );
} catch (error) {
  console.error('[studio-dev]', error);
  process.exitCode = 1;
}
