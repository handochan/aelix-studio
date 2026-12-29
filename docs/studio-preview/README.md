# Studio #28 Beta candidate baseline — phase two

> **Looking for how to install or use Aelix Studio?** Read the [install guide](../guides/studio/install.md)
> ([한국어](../guides/studio/install.ko-KR.md)). This page records the build inputs for developers.

Current executable pins are in [baseline.json](../../scripts/studio-preview/baseline.json).
The historical Preview evidence below describes older commits and public beta.2 wheels.
It does not establish acceptance for this candidate or for the public joint Beta.

| Component              | Exact source / archive SHA-256                                      |
| ---------------------- | ------------------------------------------------------------------- |
| Original baseline base | `ce98f677a41e7f34c5f7f1609508b7e96289f5f2`                          |
| Host                   | See generated `baseline.json` → `aioncore.tag` / `commit`           |
| Host provenance        | See generated `baseline.json` → `aioncore.provenanceSha256`         |
| Native public release  | See `baseline.json` → `native.sourceTag`, `sha256sums` and `wheels` |
| ACP                    | See `baseline.json` → `acp.commit` / `archiveSha256`                |

Studio downloads the four public v0.1.1 wheels from the native GitHub release. Preparation
checks the published `SHA256SUMS` file and verifies each wheel against both that file and
the baseline. The pinned ACP runtime reference must agree with the native tag, commit,
version and wheel hashes. Preparation builds ACP from its pinned source with declared
build constraints and records the release wheels, Python provenance, dependency lock
and host release identity in `.local/studio-preview/receipt.json`. The relocatable
payload retains these pins and validates original wheel members after install.

Host archives for all five targets and their release smoke results are pinned in
[host policy](../../scripts/studio-preview/host-release/default.json) and the byte-preserved
[release provenance](../../scripts/studio-preview/host-release/provenance.json). Studio
verifies archive SHA-256 before extraction/execution, retains `LICENSE` and `NOTICE`, and
checks installer-stable code identity. Managed Node is prepared at build time by the released
host. No upstream source download, Rust build, permission patch or forwarding patch runs.
The host retains `AIONCORE_LISTENING`, `AIONCORE_READY`, `.aioncore.log`, exit 3 /
`BOOTSTRAP_PEER_ALREADY_RUNNING`, `AIONCORE_BOOTSTRAP_SECRET`, `x-aioncore-bootstrap-secret`,
`AIONUI_*`, existing data directories and `aionui-backend.db`.

### Aelix conversation fork

The existing Fork action can branch a Studio-bound Aelix conversation at its
latest message or at any earlier reply of the agent, when the parent remains idle
throughout the operation. The Host resolves an earlier reply to its native entry, and
the child gets the session up to there. Opening an existing conversation with the
new adapter refreshes its fork capability.
The child has a new native session UUID and a separate ACP ID. Native owns the
child's context and parent link. Studio keeps display messages and conversation
metadata in the host database.

The pinned host forwards the displayed native HEAD to ACP `session/fork`.
If the parent advances, ACP refuses before writing the native child and Studio
stays in the parent. The conversation list omits a rejected display copy.
Legacy messages and a child with only inherited history can be forked once the
agent has returned their history, when the conversation is opened again, or
after a completed turn. The installed Provider smoke checks the Fork button,
the same stored ACP and native child identity, and model context after a full
app and host restart.
[Host #43](https://github.com/handochan/aelix-studio-host/issues/43) · [Studio #6](https://github.com/handochan/aelix-studio/issues/6)

For an internal database that has migration **044** from #25: stop Studio and its host,
back up the entire owned internal test data directory (including SQLite sidecars), then
start this candidate with a **fresh data directory**. Do not reuse or automatically downgrade
that database. Also use a fresh internal browser profile: old #25 queue/localStorage operation
bindings are retired. Preserve native CLI auth and session files; this reset concerns Studio's
internal test state only. This is not a public upgrade/migration path.

With a 044 internal database, the aelix.2 host (migrations through 043) reports sqlx
`VersionMissing(44)` as `database.newer_than_app`. The inherited screen says
“A newer version of AionUi is required … no reinstall or data reset is needed”.
For this internal #25 rollback, **that message requires a fresh Studio data directory,
not an update**: stop the app/host, back up the owned test state, and follow the reset
instructions above. No screen branch or public upgrade policy is added.

Reproduce on a supported native runner (Node 22+, Bun, Python, uv **0.13.5**):

```sh
export AELIX_STUDIO_HOST_NODE_MIRROR=https://nodejs.org/dist/
python -B scripts/studio-preview/prepare.py --target darwin-arm64
.local/studio-preview/native/bin/python -B scripts/studio-preview/host-release/probes/childQuestion.py
node scripts/studio-preview/packaging/build.mjs --runtime .local/studio-preview
.local/studio-preview/native/bin/python -B scripts/studio-preview/packaging/acceptance.py --runtime .local/studio-preview
```

`childQuestion.py` lets a delegated child ask for approval with the bundled packages and a
loopback model. Native loads its optional `tui` packages there, so a lock without one of them
fails here. Use `Scripts/python.exe` on Windows and `xvfb-run -a` for Linux acceptance. PR Checks runs
this path on darwin arm64/x64, Linux arm64/x64 and Windows x64. The actual installed app
checks first response, Ask/Yolo recovery and full process restart without a backend override.
The Provider smoke also opens authenticated LAN HTTP WebUI in an ordinary sandboxed
Chromium window without preload, verifies insecure-context Web Locks absence, and sends
through the existing UI. This LAN evidence covers the **source web-host library serving
the built renderer on a LAN address with the installed backend**. The installed app’s
own WebUI listener was not started or qualified. All model/credential inputs are
synthetic loopback fixtures.
Independent review belongs to the separate Claude coordination session.

The initial [ownership map](../studio-release-train/README.md#모듈-소유권-map-초판--studio-28-aelix2)
records native/ACP/host/Studio authority and the retired #25 path.

PR #34 (aelix.2) was merged at `dac2408`. Phase two implements the host PR #12/#15
integration below in PR #35 on the same Issue. Initial aelix.3 qualification is
historical; final qualification uses aelix.4 and the user-approved host/native
process-tree audit boundary. No main push, tag, release or merge is authorized here.

---

# Studio #4 public beta.2 baseline

This is the reproducible qualification path for [Studio #4](https://github.com/handochan/aelix-studio/issues/4),
based on the accepted [ACP #6 handoff](https://github.com/handochan/aelix-acp/issues/6#issuecomment-6390054201).
It prepares disposable installed wheels and runs the actual built Studio Electron
renderer and AionCore against a synthetic loopback model. It does not produce a
release bundle or enable these agents in an operator's existing Studio database.

## Fixed pairing

The executable source of truth is [baseline.json](../../scripts/studio-preview/baseline.json).
It contains the full native wheel filenames, public URLs, sizes and SHA256s copied
without changes from ACP #6. Preparation checks that the accepted ACP manifest
and this native manifest agree.

| Component                            | Selected identity                                                          |
| ------------------------------------ | -------------------------------------------------------------------------- |
| Studio base                          | `c47a346db8d0303bc64a1a0bf93b4b94cceb99df`                                 |
| AionUi source ancestor               | `v2.2.2`, `6744099b279b991c17e31c243f0920477bd31cb6`                       |
| Native                               | Four public `0.1.0b2` wheels; no native patches                            |
| Native public source reference       | `v0.1.0-beta.2`, `1093cc2578e70500c91fe0a8d340b7db2528c8de`                |
| ACP installed wheel                  | `0.1.0`, built from `c573b2cacc26b1b76e1377ceeaa1bd1bf6b3431e`             |
| ACP source archive SHA256            | `dd7dc00f54b264c238d2468ebd5cba0a99424f99376622f38de2d41e27db66ff`         |
| AionCore                             | Public `v0.2.2`, release target `47e66d0d151123e973b3fd1e77afcb5671b3f8c5` |
| AionCore darwin-arm64 archive SHA256 | `70c50b84be9e17ba574a2c74370e6d57a267f44bdd6ecf641740cf220737d5cb`         |
| Extracted AionCore executable SHA256 | `04404864ca622159ffcc79ef9cb468e82fc820b91f16d565c5a5efdb0b0c4cb1`         |

The native tag is a public source reference; this does not independently attest
that the registry wheels were built from that tag. The AionCore release archive
digest is checked against its published GitHub release identity. The existing
Studio `package.json` AionCore pin must match the selected pairing. ACP's version
alone does not identify its source: the exact archive and installed package-file
hashes do. Building the ACP wheel again can change wheel container metadata;
each local wheel digest is recorded separately.

## Reproduce on macOS arm64

Use Node.js 22+, the repository's Bun dependencies, Python and `uv`. Network is
needed during preparation and public registry audits. From a clean Issue worktree:

```sh
python3 scripts/studio-preview/prepare.py
bun run package
.local/studio-preview/native/bin/python -B scripts/studio-preview/smoke.py
python3 -B -m unittest discover -s tests/studio-preview -v
```

Preparation refuses an existing `.local/studio-preview` directory. Preserve an
older run under another ignored path before preparing a fresh one. The venvs are
qualification environments with absolute entrypoint paths, not relocatable
installer payloads; do not execute an archived/moved venv. Preparation installs
native and ACP wheels in separate new venvs, hashes the downloaded source and
AionCore archives, and runs the unchanged ACP qualifier (native 6 / adapter 4).
Resolved Python/dependency versions are in `qualification.json`; transitive
dependencies and Python downloads are not a reproducible release lock.

`smoke.py` strips inherited provider credentials, Python paths and user config
roots through ACP's qualified isolation fixture. It uses temporary native
auth/settings/session roots and Electron userData. The existing custom-agent API
registers the installed ACP through a Node launcher that forwards argument arrays
without a shell. No production database, native wheel, ACP source or operator
profile is modified. Only synthetic prompts/responses are used.

The actual renderer's existing model menu, send button and Stop button drive the
checks. The Stop probe waits until the loopback provider holds an active request.
AionCore translates legacy ACP selectors to `mode` and `model` config options.
Selecting the launch model is a no-op; requesting another model must fail, and
the following provider request must still use `one`. Reasoning/context bindings
are not inferred from native symbols or from the existence of Studio UI.

## Evidence and boundaries

The local result is summarized in [acceptance.json](acceptance.json). Generated
details live under `.local/studio-preview/`: `receipt.json`, `qualification.json`,
`runtime-observed.json`, `host-smoke.json` and `studio-session.png`.
The final host receipt is passed only after actual UI checks, process cleanup,
provider observations and pre/post native/ACP member checks. A failed rerun writes
failed instead of retaining a previous success. Harness and built main/preload
hashes bind the receipt to the tested local bytes.

Native auditing compares 309 original members, including metadata, with the
public wheels. Installer-rewritten RECORD is excluded; this is not a transitive
dependency, bytecode or full environment security attestation. Installed ACP
package hashes must match both the accepted source and the preparation receipt.
Prepared launcher, entrypoint, qualification and AionCore drift is refused before
starting the host.

This qualification covers macOS arm64. Windows/Linux/other macOS architecture,
real-provider/OAuth, packaged app/installer lifecycle, mobile, authenticated WebUI,
offline installation, Analytics and actual Team turns were not accepted here.
The Preview product still requires its planned five build targets; limiting this
test harness does not remove those release requirements. Current ACP main is
POSIX-only, and packaging must not silently select this pin for Windows.

## Candidate decisions and next owner

| Existing candidate                                         | Decision for this baseline                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bootstrap `3a8763cfd56acd52024b4a0634acaca7cedb48e4`       | Adapt the argument-array Node launcher and existing custom-agent/assistant API pattern. Keep branding, automatic registration, Analytics caches, offline packaging and installer changes out of this qualification diff; their old CI is not evidence for this pairing.                                                                 |
| Existing dirty runtime-controls on that branch             | Preserve in its original checkout. Exclude wholesale import, private native source installation, compatibility patching and control-v1-dependent settings UI. Existing upstream model/send/Stop UI is sufficient for the baseline. Production reasoning/context/model switching needs subsequent ACP/host work.                         |
| ACP PR #1 `8deb482bcd53261762979cf0e6ce1302dcc821c1`       | Exclude from this baseline: public beta.2 default startup rejects the control-v1 requirement. Do not enable `--allow-legacy-runtime`. Reuse of extension/restore paths first requires [ACP #9](https://github.com/handochan/aelix-acp/issues/9) and [#10](https://github.com/handochan/aelix-acp/issues/10) fixes and fresh validation. |
| Upstream policy `36920e76467a4b8751e557b995fa2f63a7833f92` | Retain Apache-2.0 notices and the existing source history. Record the upstream ancestor and AionCore pairing here. Defer importing the policy workflow/manifests as a separate reviewed W10 adoption; it references the older bundle and cannot be copied unchanged.                                                                    |

The original `codex/studio-runtime-controls` checkout and other worktrees were
preserved. This Issue uses `codex/studio-4-beta2-baseline` in a separate managed
worktree. No reset, stash or wholesale merge is part of the integration.

[ACP #7](https://github.com/handochan/aelix-acp/issues/7) consumes the pairing and
actual host selector translation, then defines sessionless management versus live
session responsibilities, authorization/cancellation and unsupported responses.
Ask/Yolo, provider onboarding, richer selectors, sessions/resources/Team remain
their existing follow-up Issues. There is no new `/clear` implementation. The
known 16 MiB frame and aggregate-history limits remain. Studio #4 remains open
until review and authorized repository delivery are accepted; local host success
is not a merge, CI, installer or product-release claim.

## Studio #28 phase two — final pin and audit boundary

Phase two pins immutable `host-v0.2.2-aelix.4`, source
`c516fa946ef48adc0119dbf37367e02216b22e70`, after host #7 / PR #19. This includes
calamine 0.38 (RUSTSEC-2026-0436) and the other host security updates; the approved
RUSTSEC-2024-0449 exception remains. This is not public joint-Beta acceptance.

Use the [host release generator and environment contract](../../scripts/studio-preview/host-release/README.md)
to update all four pin files together. Runtime npm/image settings are inherited
from the operator's launch environment; unset retains host defaults. Build Node
downloads require the explicit mirror. Old owned runtime/payload/resources are
archived before fresh preparation and installer builds.

Tests cover remote-image failure without direct URL fallback, the four ACP
application errors and structured HTTP 502 payloads, MCP warning/replacement,
and environment forwarding. Installed-host checks also exercise default image
rejection, unavailable-MCP reason and replacement, Ask/Yolo and full restarts.

The user decision on 2026-11-03 separates the Linux syscall audit by process tree:

- **Gate:** the actual installed host and installed-native Python roots plus all
  descendant processes/threads. Any external attempt, scoped unparsed record,
  missing required root or ambiguous process attribution fails. Installed-native
  direct/child TCP/UDP controls must each detect two attempts with unparsed 0.
- **Report only:** the entire app/driver tree, including Electron/Chromium. Counts,
  PID/parent/comm and unparsed records are retained in `outbound-app.json` for
  Studio #15, which owns the eventual whole-app zero-attempt policy.

The [audit options and attribution rules](../../scripts/studio-preview/fixtures/README.md)
retain whole-command blocking as the default for other callers. This change adds
no address exceptions or Chromium policy flags. Windows/macOS functional results
are separate from Linux OS-level auditing. Actual head/CI counts are recorded in
PR #35 and Issue #28; historical aelix.3 whole-app failures are preserved there.

## Studio #146 assistants from Aelix profiles

An assistant can follow a bundled or user profile. The Host stores only the reference (name, scope
and revision) as `aelix_profile` on the assistant and sends it with every new session. ACP applies
exactly that version before it answers, or refuses to open the session. The profile file remains
the only source of the prompt, tools and model.
[ACP #85](https://github.com/handochan/aelix-acp/issues/85) · [Host #92](https://github.com/handochan/aelix-studio-host/issues/92)

- Studio shows none of this until the Host returns `aelix_profile` on its assistants. With an older
  Host, an assistant named after a restricted profile would run as plain Aelix.
- After the profile file changed, new chats and Team members wait until the user has seen the
  settings of the new version in the assistant editor and uses it. The editor shows everything that
  can widen what the agent may do, and the whole prompt. A profile that was renamed, deleted or no
  longer parses has to be restored, or replaced by another one. Chats that already started are not
  affected by the assistant: they ask through the approval card described in the next section.
- Studio's helper and ACP each compute the revision that they compare, so both must follow the same
  rule. `tests/fixtures/studio-146-session-profile-v1.json` is the same file in both repositories and
  holds a vector for it. For a bundled profile the revision leaves out where the app is installed. An
  update of Studio can still change such a profile, and its assistants then ask for the check above.
- The profile decides the model and thinking level unless the assistant fixes them or the user picks
  a model for the chat. The last used ones do not apply. Ask or Yolo stays a choice of the chat: a
  profile's `approval_mode` is native's policy for the agents it delegates to.
- Project profiles are not offered, because an assistant is not bound to a project. A project's own
  profile of the same name is never used instead: the chat is refused and says so.
- Native does not load every profile in a session. The editor warns about one that declares
  `extensions:`. Others, such as one that names an unknown tool, are explained when a chat is refused.
- A `tools:` list leaves out the Team tools. An assistant with such a profile can join or lead a Team,
  but it cannot message or add members. Studio says so and does not block it. A profile that names
  these tools (`acp_aionui-team__team_send_message` and others) does not start outside a Team, in Studio
  or in the terminal, so a Team needs its own profile. Studio explains that refusal too.
- Scheduled tasks and channels have no check before they start. Aelix refuses the session.

## Studio #7 resource controls

The conversation tool panel reads the session selections catalog. Conversation overrides use
the displayed rows’ opaque keys. An explicit empty tool list disables all editable tools for the
conversation. Applying or clearing the profile returns the override to inheritance. Project-level
changes use `selections/set` and affect other conversations and the CLI in the same workspace.
D16 v1 project and global writes store explicit values. Restoring a value that was inherited
stores that value explicitly and the recovery UI identifies it as such.

The extension panel sets one conversation's extensions to the app default, on or off (D04 A5).
It appears when the conversation's agent was started with an installed set of extensions and its
adapter advertises `extensions/overrides/list` and `set`. Each change needs one approval card and
restarts the agent of that conversation, so it applies from the next message and ends background
commands. The row keeps its current setting until the change is in force. The app default choice
shows the default that Settings holds now. A running agent keeps the set and the defaults it was
started with, so the panel offers to reconnect it when they differ.

A result is shown in the panel, or over the conversation if the panel is closed. When the agent did
not start again, a notice above the composer stays until it does, and nothing is sent meanwhile. If
the request ends before the change does, Studio reads the receipt for up to two more minutes and
never sends the change again. Only the view that started a change follows it. After the user leaves the
conversation, or in another window, the Host still finishes the change, but Studio neither reports its
result nor holds the composer. The approval card is translated only when every line that ACP wrote is
known. Otherwise the card shows ACP's own text. The contract is in
[ACP’s override document](https://github.com/handochan/aelix-acp/blob/main/docs/studio-extension-overrides.md#session-relay).
Studio’s copy of its vectors, `ExtensionOverrides/studio-7-extension-overrides-v1.json`, is
byte-identical, and a test checks its SHA-256.

The owner accepted these Beta limits:

- When native lacks an atomic profile revision guard, ACP checks the revision before and after
  applying by name. An A→B→A edit during apply can escape those checks.
  [Native #925](https://github.com/handochan/aelix-ai/issues/925)
- A project path retargeted after ACP’s final check can send a write outside the intended project.
  A batch can save some values before a missing row is reported. Studio shows a partial-save
  warning and rereads the selections. An unknown outcome is kept separate from a settled refusal
  and the mutation is never replayed automatically.
  [Native #927](https://github.com/handochan/aelix-ai/issues/927) · [Native #928](https://github.com/handochan/aelix-ai/issues/928)
- Native settings I/O can occupy the same event loop that handles Stop. The Studio selection
  UI cannot interrupt that I/O.
  [Native #929](https://github.com/handochan/aelix-ai/issues/929)

The pinned Host and ACP negotiate manual approval v1 only on the standalone `builtin-aelix`
connection. Picking a changed version of the recorded profile, or opening a session whose
recorded profile changed, shows a one-shot card in the existing permission panel. The card
carries only lines that ACP writes and two choices; Studio offers no Always allow.
[Host #87](https://github.com/handochan/aelix-studio-host/pull/87) · [ACP #78](https://github.com/handochan/aelix-acp/pull/78)

A card can wait while no turn runs. The composer then counts as busy and offers Stop, which
the Host takes with an empty turn ID: it withdraws the card and cancels the write behind it.
The Draft box holds its queue meanwhile, also after the user leaves the conversation.

- If the Host cannot confirm the cancellation, it answers 409 and refuses prompts and writes
  until the agent restarts or a late confirmation arrives. Studio reads the runtime state
  again and shows a notice with the restart action. The Host gives the reason in
  `send_blocked_reason`: Studio offers the restart for `stop_unconfirmed` only, and any other
  value just blocks sending. A Host before aelix.15 gives no reason and refuses for this one only.
- The Host pushes no update when a card, a refusal or a restart from another window ends.
  Studio reads such a state again after 2 seconds, then less often, up to every 30 seconds.
- A `profiles/use`, `tools/set-active` or `selections/set` that ends in 409 `EXT_UNAVAILABLE`
  or 429 `EXT_RATE_LIMITED` never reached ACP. Studio says that nothing was sent and does not
  send it again.
  `EXT_STALE_BINDING` still means that the conversation reconnected.
- When a card could not show the whole change, ACP sends none and refuses with
  `detail:"undisplayable-change"`. Studio names that reason.

Studio’s D16 and manual approval vectors are byte-identical to the fixtures of the pinned
[ACP commit `8184db5751d31594a454b459e135a9ce9a0158e2`](https://github.com/handochan/aelix-acp/tree/8184db5751d31594a454b459e135a9ce9a0158e2/tests/fixtures):
`studio-7-d16-v1.json` for decisions and refusals, and `acp-manual-approval-v1.json` for the
card, reply and no-card refusals.

## Studio #182 assistant rules and the terminal CLI

The rules and skills of a Studio assistant apply in Studio. They do not apply when a new Studio
session is continued in the terminal: the CLI then runs with its own configuration only. Studio
applies them again when it opens the session.

The Host sends them beside the conversation with every session open, when the ACP adapter takes
them there. Native stores only what the user typed, so the CLI’s `/resume` list shows the first
prompt as the title.

Sessions from before this change have the rules in front of their stored first prompt. Studio shows
only the user’s part of that prompt. The stored text does not change, so the CLI still shows the
rules as the title of such a session and still reads them as part of its history. In Studio the model
gets the rules twice there: in the old prompt and in the system prompt. Studio still shows the old
rules in three places:

- the prompt that woke a team member before this change;
- a fork that an earlier build made after a replay;
- search results, until the session has been opened once. In a session longer than about 1,000 messages they stay
  for the older part until that part is loaded.

[Host behavior and evidence rule](https://github.com/handochan/aelix-studio-host/blob/main/docs/acp-transcript.md) · [ACP #87](https://github.com/handochan/aelix-acp/pull/87)
