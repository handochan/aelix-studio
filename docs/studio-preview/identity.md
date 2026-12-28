# Aelix Studio app identity

Studio uses the display name **Aelix Studio**, application ID `ai.aelix.studio`,
and URL scheme `aelix-studio://`. The desktop installer filenames begin with
`aelix-studio-`. The Linux package and executable are `aelix-studio`. macOS
and Windows use `Aelix Studio.app` and `Aelix Studio.exe`.

| Profile or resource            | Default location                                                                                |
| ------------------------------ | ----------------------------------------------------------------------------------------------- |
| macOS desktop profile          | `~/Library/Application Support/Aelix Studio`                                                    |
| Windows desktop profile        | `%APPDATA%\Aelix Studio`                                                                        |
| Linux desktop profile          | `$XDG_CONFIG_HOME/Aelix Studio` or `~/.config/Aelix Studio`                                     |
| Desktop settings and host data | `config/` and `aionui/` within the profile                                                      |
| Desktop app logs               | `~/Library/Logs/Aelix Studio` on macOS, `logs/` within the desktop profile on Windows and Linux |
| Standalone WebUI data and logs | `~/.aelix-studio-web` and its `logs/` subdirectory                                              |

Desktop and bundled WebUI use the Studio profile, which Electron also uses for
its single-instance lock. Development uses `Aelix Studio-Dev` or
`Aelix Studio-Dev-2`. On macOS the CLI-safe symlinks are `~/.aelix-studio`
and `~/.aelix-studio-config`, with corresponding development suffixes.
The private `aionui/` database subdirectory lets the extension runtime discover
the same profile from a direct Desktop database path or the macOS CLI-safe
symlink. The extension state remains at `<Studio profile>/aelix-runtime`.
Standalone WebUI source commands use a temporary profile. An explicit
`--data-dir` or `AIONUI_DATA_DIR` selects a persistent directory, which must not
be the home root or a Studio desktop path. See
[local run isolation](../contributing/local-run-isolation.md).
A first launch starts with a fresh profile and leaves the upstream app's
profiles, temporary data, and URL registration independent.

## WebUI defaults

The preferred browser address is `http://[::1]:25982`. Development uses
port `25983`, and a second development instance uses `25984`. The IPv6
listener binds only to loopback and requires no DNS resolution in Safari.
The existing IPv4 listener binds to loopback unless LAN/VPN access is enabled.
If the IPv6 endpoint is unavailable, Studio advertises `127.0.0.1` instead.
Explicit ports and saved preferences take priority. Desktop settings display,
copy, and open the address returned by the running listener. A proxy configured
through `AELIX_STUDIO_ORIGIN` retains its scheme, hostname, and public port.

The WebUI is for one operator, on this computer or on the operator's own devices
in the same LAN or VPN. Other devices can connect only after the operator turns
on **Allow LAN/VPN Access** in the desktop settings, or starts the standalone
WebUI or `--webui` with `--remote`. Studio then listens on every IPv4 interface.
Use it on a LAN you trust or over a VPN, and keep the port off the internet: on
a machine with a public address, block it with a firewall. Over a VPN, open the
computer's VPN address with the same port.

The operator account always gets its password before that listener opens. If it
has none, Studio generates one first. The desktop settings show it, and the
standalone WebUI and `--webui` print it once in the terminal. If the host cannot
confirm a password, the WebUI stays closed to other devices. The same rule
applies to a reverse proxy configured through `AELIX_STUDIO_ORIGIN`.

When the desktop WebUI cannot open, for example because its port is in use, the
settings say why and keep the saved choice, so the next launch tries again.
`--webui` prints the reason in the terminal. Turning the WebUI or network access
off closes it at once and lasts, even if the WebUI cannot reopen at that moment.
If the host does not save that choice, the settings say so and the switch goes
back on, because the next launch would open it again. Turn it off once more.

Studio publishes host-only `aelix-studio-session`, `aelix-studio-refresh`, and
`aelix-studio-csrf-token` cookies. Session and refresh cookies use `HttpOnly`.
The session and CSRF cookies use `Path=/`, and the refresh cookie uses
`Path=/api/auth/refresh`. Local HTTP uses `SameSite=Lax`. HTTPS uses
`SameSite=Strict` and `Secure` when the host enables HTTPS cookies or Studio
serves the configured HTTPS origin. The WebUI proxy maps only Studio
credentials to the pinned host. Existing browser sessions require a new login.

Use distinct hostnames when serving Studio and AionUi remotely. On one device,
use separate browser profiles or distinct hostnames. Cookies are scoped by
host, so applications on the same hostname can receive the same cookies even
if their ports differ. This also applies if Studio falls back to IPv4.
[RFC 6265, Weak Confidentiality](https://www.rfc-editor.org/rfc/rfc6265#section-8.5).

## Standalone WebUI installation

The release asset is `install-aelix-studio-web.sh`. Download it from
`https://github.com/handochan/aelix-studio/releases/download/v<VERSION>/install-aelix-studio-web.sh`.
Use the complete version from the tag, including any prerelease suffix. The
installer reads the matching `aelix-studio-web-<VERSION>-<OS>-<ARCH>.tar.gz`
and `.tar.gz.sha256` from the same release. An offline mirror may use
`--mirror file:///path/to/releases`, with the tarball and checksum in a
`v<VERSION>/` subdirectory. Use HTTPS for online mirrors. GitHub and other
mirrors that redirect require `curl`. GNU Wget can use direct HTTPS mirrors.

```bash
bash install-aelix-studio-web.sh --no-path
```

The package does not contain the Aelix agent. Take it from the desktop app of the
same version, for the same system and processor: install that app on this computer
as the [install guide](../guides/studio/install.md) says. On Linux you do not have to
start it. On macOS, start it once first. Then tell the WebUI where the agent is, and
start it in the same terminal. On Linux:

```bash
export AELIX_STUDIO_RUNTIME="/opt/Aelix Studio/resources/studio-preview"
~/.local/bin/aelix-studio-web start --no-open
```

On macOS:

```bash
export AELIX_STUDIO_RUNTIME="/Applications/Aelix Studio.app/Contents/Resources/studio-preview"
~/.local/bin/aelix-studio-web start --no-open
```

The first start prints the operator password once, among other lines. We tried the
WebUI with the agent only on a Mac with Apple silicon, with an app that was built
there and not downloaded: sign-in, a provider key, conversations, approvals and Agent
Extensions work there. An extension file must be on the computer that runs the WebUI.

Without the variable, or with a wrong path, the terminal does not warn you. The
browser then shows Aelix as **Unavailable**, and provider sign-in and Agent
Extensions say that the runtime is not available.

The installer defaults to `~/.local/share/aelix-studio-web` and links the
command at `~/.local/bin/aelix-studio-web`. The data and logs default to
`~/.aelix-studio-web` and `~/.aelix-studio-web/logs`. Use
`aelix-studio-web resetpass` while the server is stopped. When starting or
resetting with an alternate data directory, use the same `--data-dir` or
`AIONUI_DATA_DIR` both times. The flag takes priority over the environment.

For developers: native Provider sign-in also accepts a prepared runtime
([Providers](providers.md#runtime-and-usage)). Agent Extensions need the
distributable runtime bundle for the same OS and architecture: a directory with
`manifest.json` and `native-site`, like the one in the desktop app. You can build
one from a prepared runtime:

```bash
/path/to/prepared/studio-preview/native/bin/python -B \
  scripts/studio-preview/packaging/bundle.py \
  --runtime /path/to/prepared/studio-preview --output /path/to/studio-runtime-bundle
export AELIX_STUDIO_RUNTIME=/path/to/studio-runtime-bundle
```

On Windows, the prepared runtime's Python is `native\Scripts\python.exe`:

```powershell
C:\path\to\prepared\studio-preview\native\Scripts\python.exe -B `
  scripts\studio-preview\packaging\bundle.py `
  --runtime C:\path\to\prepared\studio-preview --output C:\path\to\studio-runtime-bundle
$env:AELIX_STUDIO_RUNTIME = 'C:\path\to\studio-runtime-bundle'
```

The bundle serves native Provider sign-in too. With only a prepared runtime, Agent
Extensions report that it is not available here and name the bundle they need.
Agent Extensions in the standalone WebUI never keep proxy credentials: they are
asked at each install.

On Linux with a systemd user manager, start the WebUI in a terminal first to
read the generated operator password. After stopping that instance with
Ctrl+C, you can run the packaged unit in the background. The unit does not see the
variables of your terminal, so the second file tells it where the agent is. We
have not tried the unit with the agent yet.

```bash
mkdir -p ~/.config/systemd/user/aelix-studio-web.service.d
cp ~/.local/share/aelix-studio-web/aelix-studio-web.service ~/.config/systemd/user/
cat > ~/.config/systemd/user/aelix-studio-web.service.d/agent.conf <<'END'
[Service]
Environment="AELIX_STUDIO_RUNTIME=/opt/Aelix Studio/resources/studio-preview"
END
systemctl --user daemon-reload
systemctl --user enable --now aelix-studio-web.service
```

The user manager normally follows the login session. To keep the service
running after logout, enable lingering for the account with
`loginctl enable-linger "$USER"` if your system permits it.

If you installed to a custom directory, adjust the installed unit's
`ExecStart`. Before upgrading, stop the running WebUI or its systemd unit.
Run the new installer. Install the desktop app of the same version too, because the
agent comes from it. Then start the WebUI again.

To uninstall, stop the foreground process or disable the user
unit with `systemctl --user disable --now aelix-studio-web.service`. If you
copied the unit, remove `~/.config/systemd/user/aelix-studio-web.service` and the
folder `~/.config/systemd/user/aelix-studio-web.service.d`, and run
`systemctl --user daemon-reload`. Then remove the Studio link and install
root. Any previous Studio version is kept beside the install root in an
`.backup.*` directory. Keep the Studio data directory if you plan to reinstall.

## Upstream and compatibility names

- The source package and workspaces (`AionUi`, `@aionui/*`) retain their
  internal names. Product metadata is applied during packaging.
- Existing `AIONUI_*` environment variables, `x-aionui-*` headers,
  `AIONCORE_*` process messages, `bundled-aioncore` resources, and
  `aionui-backend.db` are host and runtime interfaces.
- Internal CSS selectors, renderer storage keys, config filenames inside the
  Studio profile, diagnostic prefixes, and installer macros remain compatible
  with existing code and downstream tools.
- Upstream-only assets, the discontinued upstream release letter, and upstream
  and historical documentation retain their original attribution. Studio is
  derived from [AionUi](https://github.com/iOfficeAI/AionUi) under
  [Apache-2.0](../../LICENSE).
- The Studio mark, wordmarks and lockups are copied byte-for-byte from the
  [Aelix brand sources](https://github.com/handochan/aelix-ai/tree/1c2a4a7c70c0bcb1bb103e6fbabd8967fd65e21c/docs/assets/brand).
  The sidebar and WebUI login show the lockup that matches the active
  appearance; the collapsed sidebar shows the mark alone. An Aelix agent
  started from the native Provider settings stores the mark as its icon, so its
  conversations, assistant and agent settings show it; the `aelix` agent
  backend also resolves to the mark.

## Brand appearance

- App, installer, PWA and notification icons are rendered from the unmodified
  `mark.svg` on the brand ground `#0B0F14` at the proportions of the official
  `avatar.png` (mark ink width 344/512 of the plate). macOS and Linux use the
  1024 px macOS grid (824 px plate, 22.5% corner radius); Windows ICO
  (16–256 px), PWA and notification icons use a rounded full plate; the
  apple-touch icon uses a square plate for the iOS mask.
- The default theme follows the operating system's light or dark appearance
  until a theme is chosen in Settings. While it does, the first paint and the
  desktop window background use the current OS appearance, also after the OS
  changed while Studio was closed. A chosen theme keeps its appearance from the
  first frame.
- The default color scheme uses the Aelix cyan ramp from `BRAND.md` (glow
  `#22D3EE`, current `#06B6D4`, deep `#0E7490`) for brand and Arco primary
  colors and for the composer focus ring and glow. Light mode buttons use the
  deep tone for white text contrast.
