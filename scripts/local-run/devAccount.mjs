/**
 * Owner-only: `bun run dev:account` runs the development app with this account's real Studio
 * profile, aliases and logs, like `bun run dev` did before launchers were isolated. It has no
 * environment-variable form and refuses a non-interactive stdin, so unattended shells cannot use it.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const vite = fileURLToPath(new URL('../../node_modules/electron-vite/bin/electron-vite.js', import.meta.url));

export const ACCOUNT_BANNER = [
  '================================================================',
  ' Aelix Studio development app with YOUR REAL ACCOUNT PROFILE',
  ' It reads and writes the Studio-Dev profile, aliases and logs of',
  ' this account, with no scratch home and no real-home guard.',
  ' Use `bun run dev` for isolated runs.',
  '================================================================',
].join('\n');

export const NOT_INTERACTIVE =
  '[studio-dev:account] Refused: stdin is not a terminal. This command is for the account owner at an ' +
  'interactive terminal; scripts and agents use `bun run dev`.';

/** Start the unisolated development app, or refuse and return null when stdin is not a terminal. */
export function runAccountDev({ stdin = process.stdin, spawnProcess = spawn, args = [], log = console } = {}) {
  if (!stdin.isTTY) {
    log.error(NOT_INTERACTIVE);
    return null;
  }
  log.warn(ACCOUNT_BANNER);
  return spawnProcess(
    process.execPath,
    [vite, 'dev', '--config', 'packages/desktop/electron.vite.config.ts', ...args],
    {
      stdio: 'inherit',
    }
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const child = runAccountDev({ args: process.argv.slice(2) });
  if (!child) process.exitCode = 1;
  else child.on('exit', (code) => (process.exitCode = code ?? 1));
}
