# Studio local run isolation

Use the repository launchers from the worktree that owns the build. They set
`HOME`, `USERPROFILE`, and `CFFIXED_USER_HOME` to the same scratch home.
Electron's ordinary profile and macOS log directory then resolve under that
home. Tests that use `AIONUI_E2E_TEST` also get an explicit scratch
`AIONUI_E2E_USER_DATA_DIR`. Standalone hosts receive scratch data and log
directories. Prepared Python processes get a scratch bytecode cache prefix.

Local launchers record the Studio aliases and the names, sizes and mtimes of
the Studio log trees before execution and compare them after shutdown. Any
difference fails the run, including a write by a concurrently running Studio
instance. A reported change requires stopping further launches and inspecting
the evidence. The guard reads the account home independently of the child
environment. CI skips the comparison and still gets scratch paths.

For reusable repository WebUI scratch data on macOS, use a fresh directory
under the system temporary directory. Pass the same directory to the offline
password reset after stopping the WebUI.

```sh
studio_test_data="$(mktemp -d)"
bun run webui --no-build --no-open --data-dir "$studio_test_data"
bun run resetpass --data-dir "$studio_test_data"
```

Run `bun run package` in the same worktree before using `--no-build` or the
built Electron e2e harness. The released `aelix-studio-web` CLI and installed
desktop app retain their ordinary user profiles when launched directly.

## Launcher inventory

Home means all three home variables. Profile and host data include settings,
SQLite and extension state. An explicit host `--data-dir` also scopes its
default log directory. The table records the pre-fix behavior at
`1a03b6b11`.

| Entry points                                                                                                                    | Home before                                                                                             | Profile/data before                                                         | Logs before                                                                                     | Isolation applied                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `package.json` `dev`, `start`, `start:multi`, `cli`, `debug:perf` and their Just recipes, including `scripts/dev-bootstrap.mjs` | Account                                                                                                 | Account                                                                     | Account                                                                                         | Guarded Electron Vite wrapper. Extension recipes delegate to the same launchers.                                        |
| `scripts/packaged-launch.mjs`, `just packaged-ext`, `packaged-ext-build`                                                        | Account                                                                                                 | Account                                                                     | Account                                                                                         | Guarded scratch environment around the packaged executable.                                                             |
| `tests/e2e/fixtures.ts`, dev and packaged, and standalone specs `ext-no-extensions` and `installation-integrity`                | Account                                                                                                 | Shared fixture had scratch userData. Standalone specs used default profile. | macOS account logs                                                                              | Scratch per worker or standalone app. Worker teardown checks after close.                                               |
| `tests/e2e` assistant migration, assistant user data, builtin skill migration, running input, backend auth and preview privacy  | Account, partial home override or miniature app override                                                | Scratch test data, some miniature Electron sessions used default profile    | Scratch host defaults or miniature app override. Other Electron defaults followed account home. | Shared Node environment and guards around each fixture's Electron or host lifecycle.                                    |
| `scripts/studio-preview/host-release/smoke.py`, `probes/smoke.mjs` and `tests/manual/recoveredProfile.mjs`                      | HOME/USERPROFILE only in the driver. Recovered profile changed HOME.                                    | Scratch userData                                                            | macOS account logs                                                                              | Python driver plus per-Electron scratch setup and guard.                                                                |
| `scripts/studio-preview/smoke.py`, `hostSmoke.mjs`, `host-release/probes/subagentSmoke.mjs`, `providerRealSmoke.mjs`            | HOME/USERPROFILE or HOME only                                                                           | Scratch userData                                                            | macOS account logs                                                                              | Shared environment and per-Electron guard.                                                                              |
| `scripts/studio-preview/providerSmoke.py` → `providerHostSmoke.mjs` and helper                                                  | All three already set                                                                                   | Scratch userData and provider state                                         | Scratch home on macOS, scratch profile on other platforms                                       | Shared Python environment and driver guard. The provider driver supplies the environment to the separately owned probe. |
| `scripts/studio-preview/packaging/acceptance.py` and `auditedSessions.py`                                                       | Host/version probes inherited account home. UI phases delegated to the provider and permission drivers. | Driver-dependent                                                            | Driver-dependent                                                                                | Scratch installer workspace and guarded host/driver execution. Version probes inherit the same scratch environment.     |
| `scripts/outbound-audit/startup.mjs`, `startupUpdates.mjs`, `bundles/monacoSmoke.mjs`                                           | All three already set                                                                                   | Scratch production defaults or mini-app userData                            | Scratch defaults                                                                                | Shared Node environment and guard. Production checks keep the ordinary profile resolution.                              |
| `scripts/benchmark-startup.ts`, `benchmark-acp-startup.ts`                                                                      | Account                                                                                                 | Default profile                                                             | Account. Driver also looked under the account's logs.                                           | Scratch Electron. Benchmarks read the launched app's dated log. Cold startup builds in the current worktree.            |
| `tests/fixtures/running-input-images/{probe.mjs,realHost.ts,packaged/run.mjs,packaged/webui.mjs}`                               | Account or partial                                                                                      | Scratch profile or explicit host data                                       | Account for packaged macOS. Direct host logs followed scratch data.                             | Scratch launcher environment for Electron, packaged WebUI and host.                                                     |
| `scripts/webui.ts`, `resetpass.ts`, package/Just WebUI commands                                                                 | Account                                                                                                 | Account default or explicit directory                                       | Data-relative or explicit override                                                              | Scratch by default. Explicit data and log overrides must resolve inside a temporary directory.                          |
| `scripts/smoke-test-web-cli.sh`, `smoke-test-install-web.sh`                                                                    | HOME only                                                                                               | Scratch default or explicit CLI data                                        | Scratch CLI default                                                                             | All three home roots and guarded CLI start/stop cycles.                                                                 |
| `scripts/studio-preview/fixtures/hostOutboundControl.py`, `tests/manual/aelixCompactBeforeRules.py`                             | HOME and USERPROFILE                                                                                    | Explicit scratch host data                                                  | Scratch host defaults                                                                           | Shared environment and guard for each direct host run.                                                                  |
| `tests/integration/migrateAssistants.realFixture.test.ts`                                                                       | Account                                                                                                 | Scratch database and staged legacy config                                   | Scratch host default                                                                            | Shared scratch environment and guard.                                                                                   |
| `tests/manual/configPersist.mjs`                                                                                                | Account                                                                                                 | Scratch fixture config, default Electron profile                            | Account defaults                                                                                | Scratch environment and guard around each miniature Electron run.                                                       |

Repository workflow-only installer probes run on temporary runners. Packaging
build steps, browser-only fixtures, and Python/ACP helper-only tests launch no
Studio app or Studio host.
