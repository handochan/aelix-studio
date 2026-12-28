<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./packages/desktop/src/renderer/assets/logos/brand/lockup-dark.svg">
    <img src="./packages/desktop/src/renderer/assets/logos/brand/lockup-light.svg" alt="Aelix" width="320">
  </picture>
</p>

# Aelix Studio

**English** | [한국어](docs/readme/readme_ko.md)

Aelix Studio is a desktop app for the [Aelix](https://github.com/handochan/aelix-ai) agent. You chat
with the agent, see what it wants to do on your computer, and allow or refuse it. It runs on macOS,
Windows and Linux, and you can reach it from a browser on your own network.

The agent is built in. You bring your own model provider, with an API key or a sign-in.

## Install

The first public Beta is **0.1.0-beta.1**. Installers are on the
[releases page](https://github.com/handochan/aelix-studio/releases). If that page is empty, the Beta is
not out yet.

| Your computer                         | File name ends in  |
| ------------------------------------- | ------------------ |
| Mac with Apple silicon (M1 or later)  | `-mac-arm64.dmg`   |
| Mac with an Intel processor           | `-mac-x64.dmg`     |
| Windows 10 or 11, 64-bit Intel or AMD | `-win-x64.exe`     |
| Ubuntu or Debian, 64-bit Intel or AMD | `-linux-amd64.deb` |
| Ubuntu or Debian, 64-bit Arm          | `-linux-arm64.deb` |

The Beta is **not code-signed**, so macOS and Windows block it until you allow it. The
**[install guide](docs/guides/studio/install.md)** shows how, and how to check your download first.

## What you can do

- Chat with the built-in Aelix agent, and choose the model and how much it reasons.
- Allow or refuse each tool the agent wants to use, or let it run without asking.
- Send the agent a message or an image while it works.
- Continue a Studio conversation in the terminal `aelix`, and come back to it.
- Add extensions, which are Python packages that give the agent more tools, from a package index, Git or a
  file.
- Follow the agents that your agent delegates to, or let several agents work as a team.
- Open Studio from a browser or a phone on your own network.
- Stop the app's own requests to the internet with Offline mode.

Read the [known limitations](docs/guides/studio/limitations.md) before you rely on the Beta.

## How the parts fit together

| Part                                                            | What it is                                                       |
| --------------------------------------------------------------- | ---------------------------------------------------------------- |
| [Aelix](https://github.com/handochan/aelix-ai)                  | The agent, and its terminal command `aelix`                      |
| **Aelix Studio**                                                | This app. It contains its own copy of the agent                  |
| [Aelix Analytics](https://github.com/handochan/aelix-analytics) | An extension for working with data. It is not included in Studio |

Studio and the terminal `aelix` share your provider sign-ins and sessions.

## Help

- [Install, update and uninstall](docs/guides/studio/install.md)
- [Use Studio in a browser or on a phone](docs/guides/studio/webui.md)
- [Known limitations](docs/guides/studio/limitations.md)
- [Go back to an earlier version](docs/guides/studio/rollback.md)
- [Report a problem](https://github.com/handochan/aelix-studio/issues)
- [Report a security problem privately](SECURITY.md)

## Development

See the [development guide](docs/contributing/development.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## Origin and license

Aelix Studio is a modified version of [AionUi](https://github.com/iOfficeAI/AionUi) by iOfficeAI. Some
documents in this repository still describe AionUi. Both are licensed under the
[Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for the attribution.
