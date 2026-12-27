import {
  fetchStudioBackend,
  resolveStandaloneStudioUserDataPath,
  startWebHost,
  startStaticServer,
} from '@aionui/web-host';
import type { WebHostHandle, StaticServerHandle } from '@aionui/web-host';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowserUrl, shouldAutoOpenBrowser } from './browser.js';
import { ensureAdminPassword } from './ensureAdminPassword.js';
import { startStandaloneExtensions, stopStandaloneExtensions } from './studioExtensions.js';
import { getStudioWebUIDefaultPort } from '@aionui/web-host/webui-defaults';
import { getStandaloneWebDataFolder } from '../../desktop/src/common/config/appIdentity.js';

// tarball layout:
//   aelix-studio-web/
//   ├── aelix-studio-web              ← bun-compiled standalone binary (process.execPath)
//   ├── package.json             ← for runtime version lookup
//   ├── bundled-aioncore/<plat-arch>/aelix-studio-host[.exe]
//   └── static/                  ← SPA assets
//
// Under `bun build --compile`, import.meta.url resolves to a virtual /$bunfs/
// path, NOT the real tarball location — we MUST use process.execPath to find
// sibling files. In dev (tsx/node), process.execPath is the node/bun binary,
// so fall back to import.meta.url there.
const executable = fs.realpathSync(process.execPath);
const executableName = path.basename(executable).toLowerCase();
const isPackaged = executableName === 'aelix-studio-web' || executableName === 'aelix-studio-web.exe';
const cliRoot = isPackaged
  ? path.dirname(executable)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Note on macOS quarantine: we tried stripping `com.apple.quarantine` from
// cliRoot at process start, but Gatekeeper refuses exec _before_ our code
// runs, so the first launch still fails. Users must either run
// `xattr -dr com.apple.quarantine <path>` manually or use `install-aelix-studio-web.sh`,
// which does it for them. Until we sign + notarize, there is nothing the
// binary itself can do about first-launch quarantine.
const BACKEND_BINARY = process.platform === 'win32' ? 'aelix-studio-host.exe' : 'aelix-studio-host';
const DEFAULT_PORT = getStudioWebUIDefaultPort(true);
const RESET_COMMAND = isPackaged ? 'aelix-studio-web resetpass' : 'bun run resetpass';

let currentHandle: WebHostHandle | StaticServerHandle | null = null;

function parseArgs(argv: string[]): { command: string; flags: Map<string, string | true> } {
  const [command = 'start', ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) continue;
    const name = token.slice(2);
    const next = rest[i + 1];
    if (next && !next.startsWith('--')) {
      flags.set(name, next);
      i++;
    } else {
      flags.set(name, true);
    }
  }
  return { command, flags };
}

function resolveBackendBinary(flags: Map<string, string | true>): string {
  const override = flags.get('backend-bin');
  if (typeof override === 'string') return path.resolve(override);
  const envOverride = process.env.AIONUI_BACKEND_BIN;
  if (envOverride) return path.resolve(envOverride);
  const platArch = `${process.platform}-${process.arch}`;
  const bundled = path.join(cliRoot, 'bundled-aioncore', platArch, BACKEND_BINARY);
  return bundled;
}

function resolveStaticDir(flags: Map<string, string | true>): string {
  const override = flags.get('static-dir');
  if (typeof override === 'string') return path.resolve(override);
  return path.join(cliRoot, 'static');
}

function resolveDataDir(flags: Map<string, string | true>): string {
  const override = flags.get('data-dir');
  if (typeof override === 'string') return path.resolve(override);
  const envOverride = process.env.AIONUI_DATA_DIR;
  if (envOverride) return path.resolve(envOverride);
  return path.join(os.homedir(), getStandaloneWebDataFolder(true));
}

function resolveLogDir(flags: Map<string, string | true>, dataDir: string): string {
  const override = flags.get('log-dir');
  if (typeof override === 'string') return path.resolve(override);
  const envOverride = process.env.AIONUI_LOG_DIR;
  if (envOverride) return path.resolve(envOverride);
  return path.join(dataDir, 'logs');
}

function resolvePort(flags: Map<string, string | true>): number {
  const cli = flags.get('port');
  if (typeof cli === 'string' && /^\d+$/.test(cli)) return Number(cli);
  const env = process.env.AIONUI_PORT ?? process.env.PORT;
  if (env && /^\d+$/.test(env)) return Number(env);
  return DEFAULT_PORT;
}

function resolveAllowRemote(flags: Map<string, string | true>): boolean {
  if (flags.has('remote')) return true;
  const env = process.env.AIONUI_ALLOW_REMOTE ?? process.env.AIONUI_REMOTE;
  if (!env) return false;
  return ['1', 'true', 'yes', 'on'].includes(env.trim().toLowerCase());
}

function readPackageVersion(): string {
  try {
    const pkgPath = path.join(cliRoot, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

async function runStart(flags: Map<string, string | true>): Promise<void> {
  const backendBin = resolveBackendBinary(flags);
  const staticDir = resolveStaticDir(flags);
  const dataDir = resolveDataDir(flags);
  fs.mkdirSync(dataDir, { recursive: true });
  const logDir = resolveLogDir(flags, dataDir);
  fs.mkdirSync(logDir, { recursive: true });
  const port = resolvePort(flags);
  const allowRemote = resolveAllowRemote(flags);
  const version = readPackageVersion();
  const autoOpenBrowser = shouldAutoOpenBrowser({
    allowRemote,
    env: process.env,
    openFlag: flags.has('open'),
    noOpenFlag: flags.has('no-open'),
  });

  if (!fs.existsSync(staticDir)) {
    console.error(`[aelix-studio-web] static dir not found: ${staticDir}`);
    console.error(`  hint: pass --static-dir <path> pointing to the SPA build output`);
    process.exit(1);
  }

  console.log(`[aelix-studio-web] version    : ${version}`);
  console.log(`[aelix-studio-web] data dir   : ${dataDir}`);
  console.log(`[aelix-studio-web] log dir    : ${logDir}`);
  console.log(`[aelix-studio-web] static dir : ${staticDir}`);
  console.log(`[aelix-studio-web] backend bin: ${backendBin}`);
  console.log(`[aelix-studio-web] launching  : port=${port} allowRemote=${allowRemote}`);

  const backendAvailable = fs.existsSync(backendBin);

  if (!backendAvailable && allowRemote) {
    // Without a backend there is no operator account to protect the WebUI with.
    throw new Error(
      `network access needs the backend and its operator password, but there is no backend at ${backendBin}. ` +
        'Start without --remote, or provide aelix-studio-host and set AIONUI_BACKEND_BIN.'
    );
  }

  if (!backendAvailable) {
    // Graceful degradation: serve the SPA shell without spawning backend.
    // API calls from the browser will 502 — frontend is expected
    // to surface this to the user (e.g. "backend missing" banner).
    console.warn('');
    console.warn('⚠️  Backend binary not found — starting in FRONTEND-ONLY mode.');
    console.warn(`   Missing: ${backendBin}`);
    console.warn('   The web UI will load but API calls will fail until a backend is available.');
    console.warn('   To enable backend: provide aelix-studio-host and set AIONUI_BACKEND_BIN.');
    console.warn('');

    const handle = await startStaticServer({
      staticDir,
      backendPort: 0, // no backend: the listener answers its routes with 502
      port,
    });
    currentHandle = handle;

    console.log('');
    console.log('Aelix Studio WebUI (frontend only) is ready');
    console.log(`  Local  : ${handle.localUrl}`);
    if (autoOpenBrowser) {
      const openResult = openBrowserUrl(handle.localUrl);
      if (openResult.ok) {
        console.log(`[aelix-studio-web] opened ${handle.localUrl} in your browser.`);
      } else {
        console.warn(`[aelix-studio-web] could not open the browser automatically: ${openResult.reason}`);
      }
    }
    console.log('');
    console.log('Press Ctrl+C to stop.');
  } else {
    const userDataPath = await resolveStandaloneStudioUserDataPath(dataDir);
    // Memory-only: no keychain in the standalone WebUI (Studio #32).
    startStandaloneExtensions(userDataPath);
    const handle = await startWebHost({
      app: {
        version,
        isPackaged: true,
        resourcesPath: cliRoot,
        userDataPath,
      },
      staticDir,
      port,
      allowRemote,
      dataDir,
      logDir,
      dirs: {
        cacheDir: dataDir,
        workDir: dataDir,
        logDir,
      },
      // First-launch bootstrap: if SQLite has no admin password yet, seed one via backend and
      // print plaintext credentials before anything can connect. A failure leaves network
      // access refused; on this computer the user can still run resetpass and start again.
      beforeListen: (backendPort) =>
        ensureAdminPassword(
          { backendPort, resetCommand: RESET_COMMAND },
          {
            fetch: fetchStudioBackend,
            log: (msg) => console.log(msg),
            warn: (msg) => console.warn(msg),
            sleep: (ms) => delay(ms),
            now: () => Date.now(),
          }
        ),
      backend: {
        kind: 'ownBackend',
        resolveBackend: () => backendBin,
      },
    });

    currentHandle = handle;

    console.log('');
    console.log('Aelix Studio WebUI is ready');
    console.log(`  Local  : ${handle.localUrl}`);
    if (handle.networkUrl) console.log(`  Network: ${handle.networkUrl}`);

    if (autoOpenBrowser) {
      const openResult = openBrowserUrl(handle.localUrl);
      if (openResult.ok) {
        console.log(`[aelix-studio-web] opened ${handle.localUrl} in your browser.`);
      } else {
        console.warn(`[aelix-studio-web] could not open the browser automatically: ${openResult.reason}`);
      }
    }

    console.log('');
    console.log('Press Ctrl+C to stop.');
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[aelix-studio-web] received ${signal}, stopping...`);
    try {
      if (currentHandle) await currentHandle.stop();
      await stopStandaloneExtensions();
    } catch (err) {
      console.error('[aelix-studio-web] stop failed:', err);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

/** Change the standalone operator's password with the host stopped. */
function runResetPassword(flags: Map<string, string | true>): void {
  const backendBin = resolveBackendBinary(flags);
  const args = ['--data-dir', resolveDataDir(flags), 'user', 'set-password', '--require-stopped'];
  if (flags.has('password-stdin')) args.push('--password-stdin');
  const result = spawnSync(backendBin, args, { stdio: 'inherit' });
  if (result.error) console.error(`[aelix-studio-web] could not run the host account manager: ${result.error.message}`);
  process.exitCode = result.status ?? 1;
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (command === '--version' || command === 'version' || command === '-v') {
    console.log(readPackageVersion());
    return;
  }

  if (command === '--help' || command === 'help' || command === '-h') {
    console.log(`Usage: aelix-studio-web <command> [options]

Commands:
  start              Start the WebUI (default)
  resetpass          Reset the admin password after stopping WebUI
  version            Print version
  help               Show this help

Options for start:
  --port <n>              Listen port (default: ${DEFAULT_PORT})
  --remote                Allow access from the same LAN or VPN (default: this computer only)
  --open                  Force opening the local URL in a browser
  --no-open               Disable automatic browser opening
  --data-dir <path>       Override data dir (default: ~/.aelix-studio-web)
  --log-dir <path>        Override log dir (default: <data-dir>/logs)
  --static-dir <path>     Override static assets dir
  --backend-bin <path>    Override backend binary path

Options for resetpass:
  --data-dir <path>       Which data dir to reset (default: ~/.aelix-studio-web)
  --password-stdin        Read the new password from stdin
  --backend-bin <path>    Override backend binary path

Environment variables:
  AIONUI_PORT, AIONUI_ALLOW_REMOTE, AIONUI_DATA_DIR, AIONUI_LOG_DIR,
  AIONUI_BACKEND_BIN, AIONUI_OPEN_BROWSER
`);
    return;
  }

  if (command === 'resetpass') {
    runResetPassword(flags);
    return;
  }

  if (command !== 'start') {
    console.error(`Unknown command: ${command}`);
    console.error('Usage: aelix-studio-web [start|resetpass|version|help]');
    process.exit(1);
  }

  await runStart(flags);
}

main().catch((err: Error) => {
  console.error('[aelix-studio-web] fatal:', err.message);
  if (currentHandle) void currentHandle.stop().catch(() => undefined);
  process.exit(1);
});
