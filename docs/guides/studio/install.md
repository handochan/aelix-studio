# Install Aelix Studio

This guide is for version 0.1.0-beta.1, the first public Beta. [한국어](install.ko-KR.md)

Aelix Studio is a desktop app for the [Aelix](https://github.com/handochan/aelix-ai) agent. The
agent is built in, so you do not need to install Python, Node.js or the terminal version of Aelix. You
need an account or an API key at a model provider, such as OpenAI, Anthropic or OpenRouter.

- [1. Check your computer](#1-check-your-computer)
- [2. Download](#2-download)
- [3. Check the file](#3-check-the-file)
- [4. Install](#4-install): [macOS](#macos), [Windows](#windows), [Linux](#linux)
- [5. Start your first conversation](#5-start-your-first-conversation)
- [What leaves your computer](#what-leaves-your-computer)
- [Update](#update)
- [Uninstall](#uninstall)

## 1. Check your computer

|         | You need                                                   | We tested on                            |
| ------- | ---------------------------------------------------------- | --------------------------------------- |
| macOS   | macOS 13.5 or later, Apple silicon or Intel                | macOS 15, and macOS 26 on Apple silicon |
| Windows | Windows 10 or later, 64-bit Intel or AMD                   | Windows Server 2022                     |
| Linux   | Ubuntu 20.04, Debian 11 or later, 64-bit Intel, AMD or Arm | Ubuntu 24.04                            |

The minimum versions come from the parts inside the app. We have not tried the oldest ones. There
is no package for Windows on Arm, and no `.rpm` or AppImage for Linux.

Keep 3 GB of disk space free. The installed app takes about 1.4 GB.

On Windows 11, first look at **Windows Security → App & browser control → Smart App Control**. If it is
**On**, Windows blocks apps that are not signed and offers no way to allow a single one. This Beta does
not run on that computer. Please wait for a signed version. We do not recommend turning the protection
off for a Beta. If you do not see this entry, it does not concern you.

## 2. Download

Download the file for your computer from the
[release page](https://github.com/handochan/aelix-studio/releases/tag/v0.1.0-beta.1), and from
nowhere else.

| Your computer                         | File name ends in  |
| ------------------------------------- | ------------------ |
| Mac with Apple silicon (M1 or later)  | `-mac-arm64.dmg`   |
| Mac with an Intel processor           | `-mac-x64.dmg`     |
| Windows                               | `-win-x64.exe`     |
| Ubuntu or Debian, 64-bit Intel or AMD | `-linux-amd64.deb` |
| Ubuntu or Debian, 64-bit Arm          | `-linux-arm64.deb` |

On a Mac, **Apple menu → About This Mac** shows which processor you have.

Your browser may hold back the file because few people have downloaded it. In Microsoft Edge, open
the **…** menu next to the download and choose **Keep**.

## 3. Check the file

This Beta is **not code-signed**. Your computer therefore cannot tell you who made the file, and
this check is the way to know that you have the right one.

Compare the SHA-256 value of your file with the value that GitHub shows next to the same file on the
release page.

| System             | Command                                           |
| ------------------ | ------------------------------------------------- |
| macOS              | `shasum -a 256 ~/Downloads/aelix-studio-*.dmg`    |
| Windows PowerShell | `Get-FileHash $HOME\Downloads\aelix-studio-*.exe` |
| Linux              | `sha256sum ~/Downloads/aelix-studio-*.deb`        |

Upper and lower case do not matter: PowerShell prints capital letters, and GitHub shows small ones after
`sha256:`. If anything else differs, delete the file and download it again. Do not install it.

## 4. Install

### macOS

Apple checks apps from outside the App Store for a developer signature and for its own malware
scan, called notarization. This Beta has neither, so macOS blocks it the first time.

1. Open the `.dmg` file and drag **Aelix Studio** onto **Applications**. Then eject the disk image.
2. Open **Aelix Studio** from Applications. macOS warns that it cannot check the app for malicious
   software. Choose **Done**, not **Move to Trash**.
3. Open **System Settings → Privacy & Security** and scroll down to **Security**. Click
   **Open Anyway** next to the message about Aelix Studio. The button stays for about an hour after
   you tried to open the app. If it is gone, do step 2 again.
4. Enter your login password if macOS asks for it, and confirm once more.

After that, the app opens like any other. Since macOS 15, Control-clicking the app no longer skips
these steps. Do not turn off Gatekeeper for this app.

<!-- PENDING:start. #187 must be merged first: the message quoted here exists only there. Before the release, follow the steps above on a real Mac with a DMG downloaded by a browser, and send one message. If the agent answers, delete this block. If macOS blocks the programs inside the app, Studio needs a fix or this section stays; then remove only the PENDING comments. -->

**If Studio says that macOS may have blocked part of it, nothing loads, or the agent does not start:** macOS marks
every program inside the app as downloaded, and may still block those after step 4. You can remove the mark from this
one app:

1. Make sure that the [SHA-256 value](#3-check-the-file) matched.
2. Quit Studio, and run this command in Terminal:

   ```bash
   xattr -dr com.apple.quarantine "/Applications/Aelix Studio.app"
   ```

3. Open Studio again.

**This is your own decision to trust the app.** macOS then opens it without Gatekeeper's check of who made
it and whether Apple scanned it. Apple's guides for users describe only **Open Anyway**. Apple's
[developer support](https://developer.apple.com/forums/thread/706442) uses this kind of command to test
apps, not as a step for users. Use it for this one app and never for a whole folder. Do not do it on a
computer that your organization manages.

<!-- PENDING:end -->

If macOS says that the app **is damaged**, something is wrong with your copy. Delete it, download it
again and [check the file](#3-check-the-file). If the values match and the message comes back,
[tell us](https://github.com/handochan/aelix-studio/issues).

Apple describes these steps in
[Open a Mac app from an unknown developer](https://support.apple.com/guide/mac-help/mh40616/mac) and
[Safely open apps on your Mac](https://support.apple.com/102445).

### Windows

1. Run the `.exe` file. Windows shows **Windows protected your PC**. Click **More info**, check that
   the file name is right, and click **Run anyway**. The publisher is shown as unknown.
2. Choose **Only for me** in the installer. That is the option we tested. Installing takes a few
   minutes.
3. Leave **Run Aelix Studio** ticked on the last page and click **Finish**.

If there is no **Run anyway** button, your organization has turned it off. Ask your administrator.

Microsoft describes these warnings in
[SmartScreen reputation](https://learn.microsoft.com/windows/apps/package-and-deploy/smartscreen-reputation)
and
[What is Smart App Control?](https://support.microsoft.com/topic/what-is-smart-app-control-285ea03d-fa88-4d56-882e-6698afdb7003)

### Linux

Open a terminal in the folder with the file. For an Intel or AMD computer:

```bash
sudo apt install ./aelix-studio-0.1.0-beta.1-linux-amd64.deb
```

For an Arm computer, use the name that ends in `-linux-arm64.deb`. Keep the `./` at the front, so
that `apt` takes the file and not a package of that name.

`apt` does not check who made a file that you install this way. That is why step 3 matters.

Start **Aelix Studio** from the application menu, or type `aelix-studio`.

## 5. Start your first conversation

1. In Studio, open **Settings → Model**. Under **Aelix native providers**, choose your provider.
2. Confirm that no other Aelix program is changing the same settings. Then paste your API key and
   choose **Save native API key**. Some providers also offer **Sign in with OAuth**.
3. Choose **Start a new Aelix conversation** and send a message.

Already using `aelix` in the terminal? Studio reads the same sign-ins, so your providers are already
there.

By default the agent asks before every tool it uses, for example before it runs a command or changes
a file. Read the question, then allow it once or refuse it. You can switch a conversation to
**YOLO**, where it does not ask. Use that only in a folder you can afford to lose. Studio remembers
the choice: your next conversation with the same assistant starts in **YOLO**, too. The start page shows the
permission, and you can change it there.

Next steps:

- **Settings → Agent Extensions** adds Python extensions.
- **Settings → Remote** opens Studio to [a browser or a phone](webui.md) on your own network. Do not
  open it to the internet.
- **Settings → About → Offline mode** stops the app's own requests to the internet.
- [Known limitations](limitations.md) lists what does not work yet.

## What leaves your computer

- **Your model provider** gets your messages, and what the agent reads for them, such as files and the
  output of commands.
- **MCP servers, extensions and websites** get what you or the agent send them when you use them. An MCP
  server is a separate program or service that gives the agent more tools.
- **Chat services such as Telegram or Slack** get the messages of the conversations that you connect to
  them under **Settings → Remote → Channels**.
- **We get nothing.** Studio sends no usage data and no crash reports. A report that you make under
  **Settings → About → Report Issue** is only saved on your computer.

On your computer, your conversations are in the [data folder](rollback.md#where-your-data-is). The
sessions, API keys and sign-ins of the Aelix agent are in `~/.aelix`.

## Update

Studio does not update itself, and it does not look for new versions. Check the
[releases page](https://github.com/handochan/aelix-studio/releases) from time to time. The button in
**Settings → About** opens it.

To update, quit Studio, copy your [data folder](rollback.md#where-your-data-is) to a safe place, and
install the newer file in the same way. macOS and Windows warn you again for every unsigned version.
Your conversations and settings stay.

## Uninstall

| System  | How                                                                  |
| ------- | -------------------------------------------------------------------- |
| macOS   | Quit Studio and move **Aelix Studio** from Applications to the Trash |
| Windows | **Settings → Apps → Installed apps → Aelix Studio → Uninstall**      |
| Linux   | `sudo apt remove aelix-studio`                                       |

Uninstalling keeps your conversations and settings. To remove them too, delete the
[data folder](rollback.md#where-your-data-is) yourself. On a Mac, also delete the logs in
`~/Library/Logs/Aelix Studio` and the links `~/.aelix-studio` and `~/.aelix-studio-config`.

The folder `~/.aelix` belongs to the Aelix agent and to the terminal `aelix`. Delete it only if you want
to lose your sign-ins and sessions there as well.

## Only the browser version

There is a package without the desktop app, for a server or another computer that you reach with a
browser. It runs on macOS and Linux. It does not contain the Aelix agent. You also need the desktop app of
the same version on that computer, and you tell the package where the agent is. See
[Standalone WebUI installation](../../studio-preview/identity.md#standalone-webui-installation).
