/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * On first tarball launch, the aioncore's SQLite `users` table holds the
 * seeded `system_default_user` row with an empty password_hash. We probe
 * /api/auth/status; if `needs_setup === true`, ask the backend to generate and
 * persist a random password via POST /api/webui/reset-password and print it to
 * stdout so the user can log in.
 *
 * Runs before the WebUI listener opens (see beforeListen in @aionui/web-host).
 * scripts/webui.ts uses it too. Mirrors Electron's ensureOperatorPassword in
 * packages/desktop/src/process/utils/webuiConfig.ts — when it changes, keep this in sync.
 *
 * The printed format is load-bearing: scripts/smoke-test-web-cli.sh greps for
 * "Generated initial admin password: <pw>". Do not change it without updating
 * that script.
 */

export type EnsureAdminPasswordDeps = {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  log: (msg: string) => void;
  warn: (msg: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

export type EnsureAdminPasswordOptions = {
  /** 127.0.0.1 port where aioncore listens (from WebHostHandle.backendPort). */
  backendPort: number;
  /** Total wait budget for /api/auth/status coming up. Default: 15s. */
  statusTimeoutMs?: number;
  /** Poll interval between /api/auth/status attempts. Default: 500ms. */
  statusPollIntervalMs?: number;
  /**
   * Command to show in fallback hints ("Forgot the password? Stop WebUI, then run ..."). Varies
   * by launch context — packaged tarball = `aelix-studio-web resetpass`, in-repo dev
   * = `bun run resetpass --data-dir <directory>`. Defaults to the packaged form.
   */
  resetCommand?: string;
};

type AuthStatus = {
  needs_setup?: boolean;
  data?: { needs_setup?: boolean };
};

type ResetPasswordResponse = {
  data?: { new_password?: string };
  new_password?: string;
};

type SystemUserResponse = {
  data?: { username?: string } | null;
};

/** The WebUI opens only after these requests, so none of them may wait for a silent backend forever. */
const REQUEST_TIMEOUT_MS = 15_000;

async function waitForStatus(
  deps: EnsureAdminPasswordDeps,
  url: string,
  budgetMs: number,
  intervalMs: number
): Promise<AuthStatus> {
  const deadline = deps.now() + budgetMs;
  let lastErr: unknown = undefined;
  for (let left = budgetMs; left > 0; left = deadline - deps.now()) {
    try {
      const res = await deps.fetch(url, { signal: AbortSignal.timeout(left) });
      if (res.ok) {
        return (await res.json()) as AuthStatus;
      }
      lastErr = new Error(`/api/auth/status returned ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await deps.sleep(intervalMs);
  }
  throw lastErr instanceof Error ? lastErr : new Error('/api/auth/status did not come up in time');
}

async function fetchAdminUsername(deps: EnsureAdminPasswordDeps, backendPort: number): Promise<string> {
  try {
    const res = await deps.fetch(`http://127.0.0.1:${backendPort}/api/auth/internal/users/system`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return 'admin';
    const json = (await res.json()) as SystemUserResponse;
    return json.data?.username || 'admin';
  } catch {
    return 'admin';
  }
}

/**
 * Probe backend auth state. On fresh install, POST reset-password and print the
 * generated credentials. Never throws — any failure is warned and the caller
 * continues. On this computer the server still starts (user can still see the
 * login page, they just need to run resetpass manually); network access stays
 * refused until the account has a password.
 */
export async function ensureAdminPassword(
  opts: EnsureAdminPasswordOptions,
  deps: EnsureAdminPasswordDeps
): Promise<void> {
  const timeoutMs = opts.statusTimeoutMs ?? 15_000;
  const intervalMs = opts.statusPollIntervalMs ?? 500;
  const resetCmd = opts.resetCommand ?? 'aelix-studio-web resetpass';
  const base = `http://127.0.0.1:${opts.backendPort}`;

  let status: AuthStatus;
  try {
    status = await waitForStatus(deps, `${base}/api/auth/status`, timeoutMs, intervalMs);
  } catch (err) {
    deps.warn(
      `[aelix-studio-web] could not verify admin credentials: ${err instanceof Error ? err.message : String(err)}`
    );
    return;
  }

  const needsSetup = status.needs_setup ?? status.data?.needs_setup ?? false;

  if (!needsSetup) {
    const username = await fetchAdminUsername(deps, opts.backendPort);
    deps.log(
      `[aelix-studio-web] Log in with username "${username}". Forgot the password? Stop WebUI, then run \`${resetCmd}\`.`
    );
    return;
  }

  try {
    const resetRes = await deps.fetch(`${base}/api/webui/reset-password`, {
      method: 'POST',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resetRes.ok) {
      deps.warn(
        `[aelix-studio-web] /api/webui/reset-password returned ${resetRes.status} — stop WebUI, then run \`${resetCmd}\``
      );
      return;
    }
    const payload = (await resetRes.json()) as ResetPasswordResponse;
    const newPassword = payload.data?.new_password ?? payload.new_password;
    if (!newPassword) {
      deps.warn(
        `[aelix-studio-web] /api/webui/reset-password returned no new_password — stop WebUI, then run \`${resetCmd}\``
      );
      return;
    }
    const username = await fetchAdminUsername(deps, opts.backendPort);
    deps.log(`[aelix-studio-web] Generated initial admin password: ${newPassword}`);
    deps.log(
      `[aelix-studio-web] Log in with username "${username}" with the generated password. To change it, stop WebUI and run \`${resetCmd}\`.`
    );
  } catch (err) {
    deps.warn(
      `[aelix-studio-web] failed to seed initial admin password: ${err instanceof Error ? err.message : String(err)}. Stop WebUI, then run \`${resetCmd}\`.`
    );
  }
}
