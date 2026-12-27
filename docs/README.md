# Aelix Studio docs

Documentation is organized by reader intent, not by document type.

| Directory                       | For whom                 | What lives here                                                                                                               |
| ------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| [`guides/`](guides)             | Users & operators        | How to deploy, test, and run the product. Server deployment, WebUI, Hub testing, CDP debugging.                               |
| [`contributing/`](contributing) | Contributors             | Dev environment setup, file-structure conventions, PR automation workflow.                                                    |
| [`architecture/`](architecture) | Engineers & architects   | System architecture overview, subsystem deep-dives (ACP, queue, team mode), and supporting research notes.                    |
| [`specs/`](specs)               | Engineering-driven specs | Feature design docs, requirements, implementation plans (ACP rewrite, extension market, remote agent, wake prompt, PR notes). |
| [`prds/`](prds)                 | Product team             | Formal Product Requirement Documents maintained by the product team. **Do not reorganize without their consent.**             |
| [`readme/`](readme)             | Global users             | Translated copies of the root `readme.md` (Chinese, Japanese, Korean, Spanish, etc.).                                         |
| [`releases/`](releases)         | Users                    | Release notes, one file per tag. The tag workflow publishes them with the release.                                            |

## Quick pointers

- Installing or using Aelix Studio? Start with [`guides/studio/install.md`](guides/studio/install.md) ([한국어](guides/studio/install.ko-KR.md)), then read the [known limitations](guides/studio/limitations.md).
- Studio Preview/Beta development: [`studio-release-train/README.md`](studio-release-train/README.md), with [execution Issues and baselines](studio-release-train/readiness.md).
- New to the project? Start with [`architecture/overview.md`](architecture/overview.md).
- Setting up a dev environment? See [`contributing/development.md`](contributing/development.md).
- Writing code? The entry point for code-style, linting, formatting, and commit rules is [`AGENTS.md`](../AGENTS.md) at the repo root.
- Running Studio in a browser or on a server without a desktop? See [Standalone WebUI installation](studio-preview/identity.md#standalone-webui-installation).

## Where to put new docs

| Content type                                                | Destination                 |
| ----------------------------------------------------------- | --------------------------- |
| User/ops-facing how-to                                      | `guides/`                   |
| Contributor convention, workflow, or tooling rule           | `contributing/`             |
| System or subsystem design, technical analysis              | `architecture/`             |
| Exploratory research, analysis reports                      | `architecture/research/`    |
| Feature requirements / design drafts driven by engineering  | `specs/<feature-name>/`     |
| Formal PRD owned by product team                            | `prds/` (coordinate first)  |
| README translation                                          | `readme/readme_<locale>.md` |
| Release notes, one file per tag, published with the release | `releases/<tag>.md`         |
