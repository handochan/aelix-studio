# Development Guide

## Prerequisites

- **Node.js** 22 or higher
- **bun** — Package manager & runtime ([install](https://bun.sh))
- **uv** 0.13.5 or later — Fetches the pinned Python that Studio bundles ([install](https://docs.astral.sh/uv/))
- **Python** 3.11+ on `PATH` (for native module compilation, and for the Studio extension helper's unit tests; see [Testing](#testing))
- **prek** — PR code checker (`npm install -g @j178/prek`)

## Quick Start

```bash
git clone https://github.com/handochan/aelix-studio.git
cd aelix-studio
bun install --frozen-lockfile

# Download the pinned Aelix Studio host, the Aelix agent and Python, and check them.
# Your target: darwin-arm64, darwin-x64, linux-arm64, linux-x64 or win32-x64
export AELIX_STUDIO_HOST_NODE_MIRROR=https://nodejs.org/dist/
python3 -B scripts/studio-preview/prepare.py --target darwin-arm64

bun run start
```

On Windows, set the variable with `$env:AELIX_STUDIO_HOST_NODE_MIRROR = 'https://nodejs.org/dist/'` and start the app
with `bun run dev:account`.

`prepare.py` writes to `.local/studio-preview` and never replaces an existing folder. If it stops halfway, delete that
folder and run it again. After a change of the pinned versions, delete `resources/bundled-aioncore` as well. An older
`uv` stops with `No download found for request: cpython-3.12.15`.

The app starts the host from `resources/bundled-aioncore` and never looks for one on `PATH`. To use your own build of the
[host](https://github.com/handochan/aelix-studio-host), set `AIONUI_BACKEND_BIN` to the path of `aelix-studio-host`.

## Scripts Reference

### Development

| Command                     | Description                                                                                                    |
| --------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `bun start`                 | Start Electron app in development mode (desktop)                                                               |
| `bun run start:multi`       | Start a second Electron instance alongside an existing one (see [Multi-Instance](#multi-instance-development)) |
| `bun run cli`               | Alias for `bun start`                                                                                          |
| `bun run webui`             | Start in WebUI mode (browser-based, no Electron window)                                                        |
| `bun run webui:remote`      | Start in WebUI mode with remote access enabled                                                                 |
| `bun run webui:prod`        | Start WebUI in production mode                                                                                 |
| `bun run webui:prod:remote` | Start WebUI in production mode with remote access                                                              |
| `bun run resetpass`         | Reset user password via CLI                                                                                    |

These commands use a disposable home and profile, so they never touch this account's Studio data. Only
`bun run dev:account` opens the development app with the account's real Studio-Dev profile, and only from an
interactive terminal. On Windows the isolated desktop commands refuse to start, so use `bun run dev:account` there.
`bun run webui` keeps its data only with `--data-dir`, and `bun run resetpass` needs the same directory. Agent logins
and Provider keys from an isolated run are deleted with its home. See [local run isolation](local-run-isolation.md).

### Build & Distribution

| Command                   | Description                                             |
| ------------------------- | ------------------------------------------------------- |
| `bun run package`         | Build all processes (main, preload, renderer) to `out/` |
| `bun run make`            | Alias for `bun run package`                             |
| `bun run dist`            | Build and package distributable for current platform    |
| `bun run dist:mac`        | Build distributable for macOS                           |
| `bun run dist:win`        | Build distributable for Windows                         |
| `bun run dist:linux`      | Build distributable for Linux                           |
| `bun run build-mac`       | Build macOS distributable for both arm64 and x64        |
| `bun run build-mac:arm64` | Build macOS distributable for Apple Silicon only        |
| `bun run build-mac:x64`   | Build macOS distributable for Intel only                |
| `bun run build-win`       | Build Windows distributable                             |
| `bun run build-win:x64`   | Build Windows distributable for x64                     |
| `bun run build-deb`       | Build Linux (.deb) distributable                        |
| `bun run build`           | Alias for `bun run build-mac`                           |

### Studio Beta release builds

`bun run build-win:arm64` is a local development command for an unsupported Studio target.
The qualified Windows recipe uses the x64 NSIS installer with Start menu and desktop shortcuts
and a launch checkbox on the finish page. CI installs those same bytes in silent mode and
launches the installed app explicitly.

Select the branch in **Actions → Manual Build**, set `dry_run` to true, and run the workflow for
internal verification. The five targets are `darwin-arm64`, `darwin-x64`, `linux-arm64`,
`linux-x64`, and `win32-x64`. The installer artifacts contain per-target SHA-256 manifests that
record the source commit, signing status and installed-byte qualification. macOS internal builds
use ad-hoc signing. Windows and Linux internal installers are unsigned. The same run uploads the
five standalone WebUI tarballs and their checksums. These tarballs contain the WebUI and Host.
Standalone WebUI needs a separately supplied native runtime for native sessions.

PR Checks, Manual Build and the tag workflow share the installer recipe and qualification in
`_build-reusable.yml`. Local `dist` and `build-*` commands are developer packaging commands.

Pushing a tag does nothing until the `PUBLISH_RELEASE` repository variable is `true`. Then the tag
workflow stops early if the tag differs from the version in `package.json`, if
`docs/releases/<tag>.md` or the install guide is missing, or if the notes or guides still contain
a `PENDING` section. After the five installers and the standalone WebUI have passed, it creates a
**draft** pre-release with those notes. Only people with write access see a draft. Publishing it is
a separate, manual step under #9.

The artifacts of an Actions run are not private. Before a release is published, any signed-in GitHub
user can already download the installers of a tag build or a rehearsal from its run page.

The draft holds the five installers, their `studio-<target>-sha256.json` manifests, and the
standalone WebUI installer with its macOS and Linux packages. The Windows WebUI package stays an
Actions artifact, because CI packs it without installing or running it. The updater files
(`latest*.yml` and the macOS ZIPs) stay out of the draft unless the version is approved for in-app
updates. The staging job also saves the manifests as workflow evidence for the exact tag commit.

The last job stops if a release or draft for the tag already exists, or if the tag has moved. It
compares every uploaded file with the staged one. If the upload fails, it deletes its own draft, so that
**Re-run failed jobs** starts clean, and leaves everything else alone. Delete an older draft yourself
before you run it again.

#### First Beta: a release without code signing

The owner decided on 2026-12-27 to publish `v0.1.0-beta.1` without code signing
([#9](https://github.com/handochan/aelix-studio/issues/9)). The exception covers that version only.
It is listed in `releaseReceipt.mjs` and in the tag workflow, and any other tag still fails without
platform signatures. The first Beta needs none of the secrets below.

| Platform | What the first Beta ships                                                                   |
| -------- | ------------------------------------------------------------------------------------------- |
| macOS    | Ad-hoc signature with the hardened runtime. No Developer ID, no notarization. Unsigned DMG. |
| Windows  | No Authenticode signature on the app, the installer or the uninstaller.                     |
| Linux    | A `.deb` without a package signature, installed from a file.                                |

To rehearse the release, run **Actions → Manual Build** with `dry_run` and `rehearse_release` on.
It checks the code as the tag build does, builds with the same signing mode, stages the same files, and
lists their SHA-256 values in the run summary. It has read-only access and creates no tag and no release.

The owner publishes in this order:

1. Finish or drop the `PENDING` sections in `docs/releases/v0.1.0-beta.1.md` and
   `docs/guides/studio/`, and merge everything that belongs in the release.
2. Rehearse on that `main` commit and wait until the run is green and its summary has no warnings. A
   rehearsal stays green when the notes or guides would stop a tag build. The summary then says so.
3. In **Settings → General**, scroll down to **Releases** and select **Enable release immutability**. GitHub then locks the tag
   and files when the release is published, and signs a record of them that
   `gh release verify-asset` can check. It covers only releases published after you enable it.
   The price: you cannot replace a file afterwards, and the tag name stays used even if you delete
   the release. A mistake then needs a new version, and only `0.1.0-beta.1` is approved to be
   unsigned.
4. In **Settings → Advanced Security**, enable **Private vulnerability reporting**. `SECURITY.md` and the
   issue forms send people to that form, and GitHub shows it only after this.
5. Set the repository variable `PUBLISH_RELEASE` to `true`.
6. Create the tag on the rehearsed commit and push that single tag. Do not use `git push --tags`:
   a clone also holds the upstream tags, and GitHub starts no workflow when more than three tags
   arrive at once.
7. Wait until the tag run has finished. A draft appears on the Releases page as soon as its upload starts,
   and until it is complete its title begins with **Uploading, do not publish**.
   Then make sure that there is **exactly one draft**, and that its tag is `v0.1.0-beta.1`. Compare
   its SHA-256 values with the table in the summary of the **tag run**. The rehearsal has other
   values, because the tag builds again. Download an installer with a browser and install it on a
   real computer.

   If the tag run fails, use **Re-run failed jobs** within seven days, because the WebUI packages are kept
   for that long. If **Stage release draft** was cancelled or reached its time limit, delete its unfinished
   draft, if there is one, before you run it again. If code or notes must change, delete the draft if there is one, move the
   tag to the new commit and push it again. Both are possible only before you publish.

8. Publish the draft. Leave **Set as a pre-release** on.
9. Set `PUBLISH_RELEASE` back to `false`, then update the homepage. When it is live, set **Website** in the **About**
   box of the repository to `https://handochan.github.io/aelix-ai/studio/`.

#### Withdraw a release

- Do not replace a file of a published version, and do not use its tag again. Publish a new version.
- Put a warning at the top of the release notes. With release immutability on, GitHub locks the files
  and the tag, and you can still edit the notes.
- Remove the download links from the homepage.
- There is no update feed to stop, because in-app updates are closed for the first Beta.
- The approval for a release without code signing covers `0.1.0-beta.1` only. Another unsigned version
  needs the owner's decision, and a change in `releaseReceipt.mjs` and in the tag workflow.
- A later version must leave `~/.aelix` as it is when someone goes back. The terminal client uses it too.

#### Signed releases

The signed tag build needs these secrets. Do not add them as repository secrets. They wait until
[#178](https://github.com/handochan/aelix-studio/issues/178) moves them into a protected
environment bound to the release-mode build (see the owner checklist below):

| Secret                     | Value                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------ |
| `BUILD_CERTIFICATE_BASE64` | Base64-encoded Developer ID Application PKCS#12 containing the certificate and private key |
| `P12_PASSWORD`             | Password protecting the PKCS#12                                                            |
| `APPLE_ID`                 | Apple Developer account authorized to submit for notarization                              |
| `APPLE_ID_PASSWORD`        | App-specific password for that Apple account                                               |
| `AZURE_TENANT_ID`          | Microsoft Entra tenant ID for Artifact Signing                                             |
| `AZURE_CLIENT_ID`          | Entra application client ID with signing permission on the public-trust profile            |
| `AZURE_CLIENT_SECRET`      | Secret value for that Entra application                                                    |

Configure these repository Actions variables:

| Variable                         | Value                                                                         |
| -------------------------------- | ----------------------------------------------------------------------------- |
| `APPLE_TEAM_ID`                  | Ten-character Apple Developer Team ID that owns the signing identity          |
| `WINDOWS_SIGNING_ENDPOINT`       | HTTPS regional Microsoft Artifact Signing endpoint                            |
| `WINDOWS_SIGNING_ACCOUNT`        | Microsoft Artifact Signing account name                                       |
| `WINDOWS_SIGNING_PROFILE`        | Public-trust code-signing certificate profile name                            |
| `WINDOWS_SIGNING_PUBLISHER`      | Publisher common name from that certificate profile                           |
| `PUBLISH_RELEASE`                | Set to `true` when the owner authorizes the tag workflow                      |
| `STUDIO_APPROVED_UPDATE_VERSION` | Exact product version approved for in-app updates and feed promotion under #9 |

The first Beta disables in-app release discovery, downloads and installation by product version.
About links to the standalone desktop installer on Studio Releases. **Help → Check for Updates…**
and the tray entry open that About notice without a network request. After the signed
second-version update and rollback verification is approved in #9, set the repository variable
`STUDIO_APPROVED_UPDATE_VERSION` to the exact approved product version before building its tag.
A different version or an unset value keeps the in-app updater closed.

The S3 mirror requires `PUBLISH_RELEASE=true`, a published eligible tag, and the original
evidence artifact from its successful **Build and Release** tag run. It checks the release’s
complete file set and hashes against that artifact before requesting AWS credentials. Expired
evidence blocks mirroring. The first Beta is excluded from the S3 workflow. Shared updater
metadata requires both the exact approved version variable and approval recorded by the builds.

The S3 job runs in the `studio-release-distribution` environment. Store its AWS values as secrets
of that environment, not as repository secrets:

| Environment secret | Value                                                                   |
| ------------------ | ----------------------------------------------------------------------- |
| `AWS_ROLE_ARN`     | ARN of the IAM role that the S3 job assumes through GitHub OIDC         |
| `AWS_REGION`       | AWS region of the distribution bucket                                   |
| `AWS_S3_BUCKET`    | Name of the bucket that serves the `releases/` prefix to external users |

The role's trust policy accepts only the GitHub OIDC provider
`token.actions.githubusercontent.com` with these conditions:

| Claim | Condition      | Value                                                                 |
| ----- | -------------- | --------------------------------------------------------------------- |
| `aud` | `StringEquals` | `sts.amazonaws.com`                                                   |
| `sub` | `StringEquals` | `repo:handochan/aelix-studio:environment:studio-release-distribution` |

Do not trust branch, tag or wildcard subjects. A job that names an environment receives that
environment's `sub` instead of its ref. Grant the role only `s3:ListBucket` on the bucket with a
`releases/` prefix condition and `s3:PutObject` on `releases/*`. Do not grant `s3:DeleteObject`.

#### Owner checklist before adding any AWS or signing secret

Only the repository owner performs these steps. Agents must not change these settings.

1. Remove or neutralize the `dev` branch. Its upstream `release-distribute.yml` mirrors assets
   without the `PUBLISH_RELEASE` gate. Its `build-and-release.yml` runs on pushes to `dev` and on
   any tag, and passes all secrets to the signing build.
2. Add a tag ruleset for all tags (`~ALL`) that restricts creation, update and deletion to the
   owner. Workflows from before #168 can create source-only drafts for any pushed tag. A
   tag on an old commit runs that commit's workflows.
3. Protect `main` with a ruleset that requires pull requests and blocks force pushes.
4. Create the `studio-release-distribution` environment with the owner as required reviewer.
   Limit its deployment branches and tags to `main` and `v*` tags. Add the three AWS secrets
   there.
5. Configure the AWS role trust policy and permissions above.
6. Do not add the signing secrets as repository secrets. Steps 1–3 do not protect them: a
   push, same-repository pull request or dispatch on any branch runs that branch's workflows
   with every repository secret, and most non-Studio branches carry upstream workflows. Add the
   signing secrets only after
   [#178](https://github.com/handochan/aelix-studio/issues/178) moves them into a protected
   environment bound to the release-mode build, and only when the owner authorizes the signed
   tag build.
7. Set `PUBLISH_RELEASE=true` last.

### Standalone Server (non-Electron)

| Command                            | Description                                                 |
| ---------------------------------- | ----------------------------------------------------------- |
| `bun run build:renderer:web`       | Build renderer for standalone web deployment                |
| `bun run build:server`             | Build standalone server bundle to `dist-server/`            |
| `bun run server:start`             | Run standalone server in development mode                   |
| `bun run server:start:remote`      | Run standalone server with remote access                    |
| `bun run server:start:prod`        | Run standalone server in production mode                    |
| `bun run server:start:prod:remote` | Run standalone server in production mode with remote access |
| `bun run server:resetpass`         | Reset password via standalone server CLI                    |
| `bun run server:resetpass:prod`    | Reset password via standalone server CLI (production)       |

### Code Quality

| Command                | Description                               |
| ---------------------- | ----------------------------------------- |
| `bun run lint`         | Check for lint issues (oxlint, read-only) |
| `bun run lint:fix`     | Auto-fix lint issues                      |
| `bun run format`       | Auto-format code (oxfmt)                  |
| `bun run format:check` | Check formatting without modifying files  |
| `bun run i18n:types`   | Generate TypeScript types for i18n keys   |

### Testing

| Command                      | Description                                       |
| ---------------------------- | ------------------------------------------------- |
| `bun run test`               | Run all unit tests (vitest)                       |
| `bun run test:watch`         | Run tests in watch mode                           |
| `bun run test:coverage`      | Run tests with coverage report                    |
| `bun run test:contract`      | Run contract tests                                |
| `bun run test:integration`   | Run integration tests                             |
| `bun run test:bun`           | Run Bun-specific database driver tests            |
| `bun run test:e2e`           | Run end-to-end tests (Playwright)                 |
| `bun run test:packaged:i18n` | Run i18n integration tests against packaged build |
| `bun run test:packaged:bun`  | Run Bun packaged integration tests                |

The Studio extension helper's unit tests (`packages/web-host/src/studio-extensions/`) run the real `git` and run
Studio's `pyproject.toml` reader with a system Python that has `tomllib` (3.11 or later), as the bundled 3.12 does.
They look for `python3`, then `python3.14` to `python3.11`, on `PATH`. Where only an older `python3` is found
(macOS's `/usr/bin/python3` is 3.9), those tests fail with `these tests need Python 3.11 or later (with tomllib) on
PATH`; install one, for example with `uv python install 3.12`, and put it on `PATH`.

### Debug

| Command                      | Description                                     |
| ---------------------------- | ----------------------------------------------- |
| `bun run debug:perf`         | Start app with performance monitoring enabled   |
| `bun run debug:perf:report`  | Generate performance report from collected data |
| `bun run debug:mcp`          | Debug MCP server connections                    |
| `bun run debug:mcp:list`     | List configured MCP servers                     |
| `bun run debug:mcp:validate` | Validate MCP server configurations              |
| `bun run debug:custom-agent` | Debug custom agent connections                  |

## Multi-Instance Development

When you have two clones of the repository (e.g. `aelix-studio` and `aelix-studio-refactor`) and need to run both simultaneously, the second instance can be started with:

```bash
bun run start:multi
```

This sets `AIONUI_MULTI_INSTANCE=1`, which:

- Skips the Electron single-instance lock
- Uses a separate userData directory (`Aelix Studio-Dev-2`) to avoid database and config conflicts
- Isolates data/config symlink paths (`~/.aelix-studio-dev-2`, `~/.aelix-studio-config-dev-2`)
- Vite renderer, CDP, and WebUI proxy ports auto-increment to avoid collisions

> **Note:** The multi-instance WebUI defaults to port 25984 (instead of 25983). When accessing WebUI in a browser, use an **incognito/private window** for the second instance — both instances share the `localhost` cookie jar, and their JWT secrets differ, causing authentication failures if the same browser session is reused.

## Code Checks (prek)

The project uses [prek](https://github.com/j178/prek) (a Rust implementation of pre-commit) for code checks, configured in `.pre-commit-config.yaml`:

```bash
# Install prek
npm install -g @j178/prek

# Install git hooks (optional, auto-check before commit)
prek install

# Run checks on staged files
prek run

# Run checks on changes vs main (same as CI)
prek run --from-ref origin/main --to-ref HEAD
```

## CI Verification Tiers

Every non-draft pull request runs the always-on checks: Code Quality, Unit Tests, Coverage and I18n.

Full verification is the expensive tier: the five-target Provider Preview installers, Build Test, the io_uring probe and the installed-app outbound audit. It runs for every pull request except one whose changed files are all in the skip set:

- renderer UI code (`packages/desktop/src/renderer/**`), apart from the files in that tree that are more than screens: modules the main process imports, assets the build packages separately, and files the verification harness reads or drives by content;
- unit tests (`tests/unit/**`);
- docs (`docs/**` and root-level Markdown).

The skip set is `SKIP_PATHS` in `.github/actions/full-verify-gate/gate.mjs`, and the renderer exceptions are `FORCED_PATHS` beside it. Smoke-tested translation files include all `settings.json` files and the en-US `conversation.json`. The main-process bundle includes the remaining translation JSON, which stays skippable under `ACCEPTED_MAIN_BUNDLE_DATA`. `tests/unit/build-scripts/fullVerifyClosure.test.ts` derives what the non-renderer code and the build configuration import from the renderer tree and which renderer paths the build configuration names, and fails until a new one is forced or accepted.

What that test does not guarantee: it catches a dependency that ordinary development adds, such as a new import from non-renderer code or the build configuration, a new copy target, or a new literal path in a config or harness script. It does not try to defeat deliberate circumvention, and it cannot see a dynamic import whose argument is not a literal or a path computed at runtime. The daily run on `main` and release-candidate verification cover what it cannot see. The test is skipped on Windows; the ubuntu and macOS unit-test jobs run it.

Anything outside the skip set runs, including a new directory and a pull request whose changed files cannot be listed. Full verification also runs:

- when the pull request carries the `full-verify` label (adding the label starts a run);
- when the workflow is started manually (`workflow_dispatch`);
- daily on `main`.

The label forces full verification in the workflows that start for the pull request. PR Checks does not start for a pull request that changes only Markdown, `docs/`, `.vscode/` or issue templates (its `paths-ignore`). For such a pull request the label runs the outbound audit only; for the Provider Preview installers, Build Test and the io_uring probe, start PR Checks manually with `pr_number`.

When a pull request skips full verification, the `Full verification decision` job says so in its summary and the jobs show as skipped. Skipped is not passed: a release candidate must be fully verified.

A scheduled run tests the commit that started it. When one of its jobs fails, or ends cancelled while the run itself is not cancelled, the run adds a comment to one tracking Issue, opening it when none is open. GitHub documents that it cancels a job which exceeds its time limit, so a timeout should count as the second case; no job here has timed out yet to confirm it. A scheduled run that is cancelled as a whole, by a person or by a newer run, is not recorded.

## Build System

Studio uses **electron-vite** for fast bundling:

- **Main process**: bundled with Vite (ESM)
- **Renderer process**: bundled with Vite (React + TypeScript)
- **Preload scripts**: bundled with Vite

The build output goes to `out/` directory:

- `out/main/` - Main process code
- `out/renderer/` - Renderer process code
- `out/preload/` - Preload scripts

## Tech Stack

- **Electron** - Cross-platform desktop framework
- **React 19** - UI framework
- **TypeScript** - Type safety
- **Vite** - Fast bundler (via electron-vite)
- **UnoCSS** - Atomic CSS engine
- **better-sqlite3** - Local database
- **vitest** - Testing framework
