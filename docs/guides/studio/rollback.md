# Go back to an earlier version

[한국어](rollback.ko-KR.md)

Version 0.1.0-beta.1 is the first public version, so there is no earlier public version to go back to.
If it does not work for you, [uninstall it](install.md#uninstall). Your terminal `aelix` keeps working.
If you installed, removed or switched off extensions of it in Studio's settings, those changes stay.

This page matters in two cases:

- you tested an internal build before this Beta, or
- you want to be able to go back after a later update.

## An older version cannot open newer data

A new version may change the database. After that, an older version stops with **A newer version of
Aelix Studio is required** and does not open your conversations. Your data is not damaged. You need the
newer version again, or a copy of your data from before the update.

**Version 0.1.0-beta.1 changes the database.** Most internal builds from before it cannot open the data
afterwards. If you want to keep that option, copy your data folder before you start the Beta for the
first time.

## Where your data is

| System               | Data folder                                                                           |
| -------------------- | ------------------------------------------------------------------------------------- |
| macOS                | `~/Library/Application Support/Aelix Studio`                                          |
| Windows              | `%APPDATA%\Aelix Studio`                                                              |
| Linux                | `~/.config/Aelix Studio`, or `$XDG_CONFIG_HOME/Aelix Studio` if you set that variable |
| Browser-only package | `~/.aelix-studio-web`, or the folder that you gave with `--data-dir`                  |

In the desktop folder, `aionui/aionui-backend.db` is the database with your conversations, `config/`
holds the settings and `aelix-runtime/` holds the extensions that you installed. Always copy the whole
folder. Files next to the database whose names end in `-wal` or `-shm` belong to it.

On macOS, `~/.aelix-studio` and `~/.aelix-studio-config` only point into this folder. A copy of them is
not a backup.

The folder `~/.aelix` (`%USERPROFILE%\.aelix` on Windows) belongs to the Aelix agent. It holds your
sign-ins and sessions, and Studio shares it with the terminal `aelix`. **Do not replace it with an old
copy.** You would lose everything that the terminal added since then.

## Copy your data before an update

1. Quit Studio. If you see its icon in the menu bar or the notification area, quit it there too.
2. Copy the folder with the command below. Every copy gets its own folder with the date and time, so an
   older copy is never mixed with a newer one.

macOS:

```bash
cp -Rp "$HOME/Library/Application Support/Aelix Studio" "$HOME/Aelix Studio backup $(date +%Y-%m-%d-%H%M%S)"
```

Windows PowerShell:

```powershell
Copy-Item "$env:APPDATA\Aelix Studio" "$HOME\Aelix Studio backup $(Get-Date -Format yyyy-MM-dd-HHmmss)" -Recurse
```

Linux:

```bash
cp -a "${XDG_CONFIG_HOME:-$HOME/.config}/Aelix Studio" "$HOME/Aelix Studio backup $(date +%Y-%m-%d-%H%M%S)"
```

Browser-only package: stop it first, then run

```bash
cp -a "$HOME/.aelix-studio-web" "$HOME/aelix-studio-web backup $(date +%Y-%m-%d-%H%M%S)"
```

## Go back

1. Quit Studio.
2. Rename the current data folder, for example to `Aelix Studio newer`. Do not delete it yet.
3. Choose the backup by its date: the last one from before the update. Copy it to the place of the data
   folder, under the name `Aelix Studio`.
4. Install the earlier version. On Linux, use
   `sudo apt install --allow-downgrades ./<earlier file>.deb`.
5. Start Studio and check your conversations.

What you did in Studio after the backup is only in the renamed folder. The sessions themselves are still
in `~/.aelix`, so the terminal `aelix` can open them.
If you added to a conversation after the copy, the agent still knows it, even where the window of the
restored Studio does not show it.
