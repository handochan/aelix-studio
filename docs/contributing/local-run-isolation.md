# Studio local run isolation

Use the repository launchers from the worktree that owns the build. They set
`HOME`, `USERPROFILE`, and `CFFIXED_USER_HOME` to the same scratch home.
Electron's ordinary profile and macOS log directory then resolve under that
home on macOS and Linux. Tests that use `AIONUI_E2E_TEST` also get an explicit
scratch `AIONUI_E2E_USER_DATA_DIR`. Standalone hosts receive scratch data and
log directories. The production-defaults audits do not receive these three
test overrides. Prepared Python processes get a scratch bytecode cache prefix.

## Real-home guard

Local launchers record the account home before execution and compare it after
shutdown, including failed launches. The guard reads the account home from the
user database, independently of the child environment. It watches:

- the six CLI-safe aliases (release, `-dev`, `-dev-2`), compared exactly: type
  and every link target along the whole chain;
- the profile roots `~/Library/Application Support/Aelix Studio*` and
  `~/.config/Aelix Studio*`, compared by existence and type;
- the log trees `~/Library/Logs/Aelix Studio*` and
  `~/.config/Aelix Studio*/logs`, compared by entry type and size.

In a log tree, a removed entry, a type change, a symlink, or a new entry fails
the run. The only new entries allowed are dated rollover files
(`YYYY/MM/DD/YYYY-MM-DD[.aioncore|.aionrs][.old].log`) and their directories,
dated within the run window, so the window can span local midnight. Studio writes
the plain name, its host the other two. The guard reads the bytes that grew or
that a new file holds. It fails when they contain one of the run's scratch roots,
which Studio logs when it starts its host (`--data-dir`). Other growth, such as
the account's own running Studio writing its log, is printed as a report and does
not fail the run.

`bun run dev` and the packaged-app launcher have no E2E profile. If their
isolation stopped working, Studio would log the account's own path instead of the
scratch root. For them, the dated log that Studio leaves in the scratch home is
the proof of isolation. Without one, growth in the real log of the profile they
open also fails the run.

A failure says to stop launching Studio, sticks for the rest of the process and
sets its exit status.
Inspect the evidence before any further launch. Playwright also runs the guard
once for the whole run (`tests/e2e/globalHomeGuard.ts`), because a failure seen
only inside a worker changes no more than that worker's exit code.

The guard is skipped only on disposable GitHub-hosted runners
(`GITHUB_ACTIONS=true` with `RUNNER_ENVIRONMENT=github-hosted`). Setting `CI`
does not skip it.

## Platform limits

- **macOS:** `CFFIXED_USER_HOME` moves Electron's `home`, profile and logs.
  `HOME` alone does not. A packaged app also registers itself for
  `aelix-studio://` links at launch. LaunchServices stores that for the account,
  so treat it as not isolated; the guard does not check it.
- **Linux:** `HOME` and `XDG_CONFIG_HOME` move the profile and its logs. Studio
  creates no aliases there.
- **Windows:** Electron takes `home` and `appData` from `SHGetFolderPath`, which
  ignores `USERPROFILE` and `APPDATA`. Outside GitHub-hosted runners, an
  Electron launch is refused unless it is an E2E-mode launch
  (`AIONUI_E2E_TEST=1`). Studio then moves its profile, logs and host data to
  the scratch `AIONUI_E2E_USER_DATA_DIR`. So `bun run dev` and the packaged-app
  launcher do not run on a local Windows machine; use `bun run dev:account`
  there. The production-defaults audits refuse Windows entirely. The guard does
  not watch `%APPDATA%\Aelix Studio*`.

## Bundled bytecode checks

The permission and subagent smokes set `PYTHONDONTWRITEBYTECODE=0` on purpose.
Their check is that the product's launchers still force it to `1` for every
descendant. With the scratch prefix, a regressed descendant would write its
bytecode outside the bundle. Both smokes therefore also fail when the prefix
holds bytecode for a source inside the installed payload or runtime, including
one imported through a link into it. This also covers the read-only Linux
`/opt` payload.

## Owner workflow

Every repository launcher stays isolated by default, because agents run them
unattended. Two exceptions are for the account owner only:

- `bun run dev:account` runs the development app with this account's real
  Studio-Dev profile, aliases and logs, like `bun run dev` before isolation. It
  prints a banner and refuses to start unless stdin is an interactive terminal.
  It runs without a scratch home or a guard. No environment variable turns
  isolation off.
- `bun run webui` keeps a temporary profile unless you pass `--data-dir` (or
  `AIONUI_DATA_DIR`). That directory may be anywhere except the home root, its
  ancestors and the Studio desktop paths (aliases, profiles and logs), also when
  reached through a link. The data directory also holds the logs, unless
  `AIONUI_LOG_DIR` names another permitted directory. Pass the same directory to
  the offline password reset after stopping the WebUI.

```sh
bun run webui --no-build --no-open --data-dir ~/.aelix-studio-web-dev
bun run resetpass --data-dir ~/.aelix-studio-web-dev
```

An isolated run deletes its scratch home when it ends. Agent logins made in that
run and Provider keys saved in `~/.aelix/agent` go with it, also with
`bun run webui --data-dir`. To keep the keys, set `AELIX_CODING_AGENT_DIR` to a
directory of your own before you start.

Run `bun run package` in the same worktree before using `--no-build` or the
built Electron e2e harness. The released `aelix-studio-web` CLI and installed
desktop app retain their ordinary user profiles when launched directly.

## Launcher inventory

Home means all three home variables. Profile and host data include settings,
SQLite and extension state. An explicit host `--data-dir` also scopes its
default log directory. The table records the pre-fix behavior at
`1a03b6b11`.

| Entry points                                                                                                                    | Home before                                                                                             | Profile/data before                                                         | Logs before                                                                                     | Isolation applied                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json` `dev`, `start`, `start:multi`, `cli`, `debug:perf` and their Just recipes, including `scripts/dev-bootstrap.mjs` | Account                                                                                                 | Account                                                                     | Account                                                                                         | Guarded Electron Vite wrapper. Extension recipes delegate to the same launchers. `dev-bootstrap` no longer kills processes or port listeners.                                                                          |
| `scripts/packaged-launch.mjs`, `just packaged-ext`, `packaged-ext-build`                                                        | Account                                                                                                 | Account                                                                     | Account                                                                                         | Guarded scratch environment around the packaged executable.                                                                                                                                                            |
| `tests/e2e/fixtures.ts`, dev and packaged, and standalone specs `ext-no-extensions` and `installation-integrity`                | Account                                                                                                 | Shared fixture had scratch userData. Standalone specs used default profile. | macOS account logs                                                                              | Scratch per worker or standalone app. Worker teardown checks after close.                                                                                                                                              |
| `tests/e2e` assistant migration, assistant user data, builtin skill migration, running input, backend auth and preview privacy  | Account, partial home override or miniature app override                                                | Scratch test data, some miniature Electron sessions used default profile    | Scratch host defaults or miniature app override. Other Electron defaults followed account home. | Shared Node environment and guards around each fixture's Electron or host lifecycle.                                                                                                                                   |
| `scripts/studio-preview/host-release/smoke.py`, `probes/smoke.mjs` and `tests/manual/recoveredProfile.mjs`                      | HOME/USERPROFILE only in the driver. Recovered profile changed HOME.                                    | Scratch userData                                                            | macOS account logs                                                                              | Python driver plus per-Electron scratch setup and guard. The bundle bytecode check also reads the scratch prefix.                                                                                                      |
| `scripts/studio-preview/smoke.py`, `hostSmoke.mjs`, `host-release/probes/subagentSmoke.mjs`, `providerRealSmoke.mjs`            | HOME/USERPROFILE or HOME only                                                                           | Scratch userData                                                            | macOS account logs                                                                              | Shared environment and per-Electron guard.                                                                                                                                                                             |
| `scripts/studio-preview/providerSmoke.py` → `providerHostSmoke.mjs` and helper                                                  | All three already set                                                                                   | Scratch userData and provider state                                         | Scratch home on macOS, scratch profile on other platforms                                       | Shared Python environment and driver guard. The provider driver supplies the environment to the separately owned probe, which refuses to launch unless its three home variables name one directory inside its sandbox. |
| `scripts/studio-preview/packaging/acceptance.py` and `auditedSessions.py`                                                       | Host/version probes inherited account home. UI phases delegated to the provider and permission drivers. | Driver-dependent                                                            | Driver-dependent                                                                                | Scratch installer workspace and guarded host/driver execution. Version probes inherit the same scratch environment. The macOS install moved from `~/Applications` into this workspace.                                 |
| `scripts/outbound-audit/startup.mjs`, `startupUpdates.mjs`, `bundles/monacoSmoke.mjs`                                           | All three already set                                                                                   | Scratch production defaults or mini-app userData                            | Scratch defaults                                                                                | Shared Node environment and guard. Production checks keep the ordinary profile resolution without the test overrides and refuse Windows.                                                                               |
| `scripts/benchmark-startup.ts`, `benchmark-acp-startup.ts`                                                                      | Account                                                                                                 | Default profile                                                             | Account. Driver also looked under the account's logs.                                           | Scratch Electron. Benchmarks read the launched app's dated log. Cold startup builds in the current worktree.                                                                                                           |
| `tests/fixtures/running-input-images/{probe.mjs,realHost.ts,packaged/run.mjs,packaged/webui.mjs}`                               | Account or partial                                                                                      | Scratch profile or explicit host data                                       | Account for packaged macOS. Direct host logs followed scratch data.                             | Scratch launcher environment for Electron, packaged WebUI and host.                                                                                                                                                    |
| `scripts/webui.ts`, `resetpass.ts`, package/Just WebUI commands                                                                 | Account                                                                                                 | Account default or explicit directory                                       | Data-relative or explicit override                                                              | Scratch by default. An explicit data or log directory may be persistent, but never the home root or a Studio desktop path.                                                                                             |
| `scripts/smoke-test-web-cli.sh`, `smoke-test-install-web.sh`                                                                    | HOME only                                                                                               | Scratch default or explicit CLI data                                        | Scratch CLI default                                                                             | All three home roots and guarded CLI start/stop cycles.                                                                                                                                                                |
| `scripts/studio-preview/fixtures/hostOutboundControl.py`, `tests/manual/aelixCompactBeforeRules.py`                             | HOME and USERPROFILE                                                                                    | Explicit scratch host data                                                  | Scratch host defaults                                                                           | Shared environment and guard for each direct host run.                                                                                                                                                                 |
| `tests/integration/migrateAssistants.realFixture.test.ts`                                                                       | Account                                                                                                 | Scratch database and staged legacy config                                   | Scratch host default                                                                            | Shared scratch environment and guard.                                                                                                                                                                                  |
| `tests/manual/configPersist.mjs`                                                                                                | Account                                                                                                 | Scratch fixture config, default Electron profile                            | Account defaults                                                                                | Scratch environment and guard around each miniature Electron run.                                                                                                                                                      |

Repository workflow-only installer probes run on temporary runners. Packaging,
signing and release scripts, browser-only fixtures, and Python/ACP helper-only
tests start no Studio app or host server. Packaging runs one host subcommand,
`prepare-managed-resources`, which writes only to its own `--data-dir` and output
directory.
