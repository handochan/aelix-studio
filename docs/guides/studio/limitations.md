# Known limitations

These are the limits of version 0.1.0-beta.1, the first public Beta. [한국어](limitations.ko-KR.md)

## Installing and updating

- **The app is not code-signed.** macOS and Windows warn you for every new version. On a Windows
  computer with Smart App Control on, or on a computer that your organization manages, you may not
  be able to run it at all. See the [install guide](install.md#4-install).
- **There are no automatic updates.** Studio does not look for new versions. Check the
  [releases page](https://github.com/handochan/aelix-studio/releases).
- **We tested on few systems:** macOS 15, Windows Server 2022 and Ubuntu 24.04, with test accounts
  and a simulated model provider. Real provider accounts were tested on a Mac with Apple silicon.
- **On Windows, the Aelix agent itself is still experimental.**
- The web pages and previews inside the app use a browser engine (Chromium 138) that no longer gets
  security updates. Do not open pages or HTML files there that you do not trust.

## Working with the terminal `aelix`

- **Only one program can write to a session at a time.** While the terminal has a session open,
  Studio shows it read-only. Close the session in the terminal, then choose **Check again**. What you
  added in the terminal then appears in the conversation.
- **On Intel Macs and on Windows, Studio only says that a session is "In use elsewhere".** It cannot
  tell whether the terminal or another Studio window has it. The same is true on Linux if your group
  can write to the folders you create, which is the default on Ubuntu (umask 0002).
- When Studio has the session, the terminal may say that it is open in another terminal.
- Do not change your sign-ins in Studio and in the terminal at the same time. One change can
  overwrite the other.
- `!command` and `!!command`, which run a shell command in the terminal `aelix`, do nothing special in
  Studio. They go to the agent as a normal message.
- Studio contains its own Aelix 0.1.1. We tested sharing sessions with that version of the terminal
  `aelix`, and not with newer ones.

## Conversations and agents

- **A very long session opens with its newest part only**, about 1,000 messages. Scroll up to load older
  ones. The agent has to run for that, so it does not work while the terminal has the session.
- An image that you sent while the agent was working is shown only while the agent of that conversation
  runs. Otherwise you see its dimensions and file size.
- **An approval request waits five minutes.** Without an answer it is refused, and the agent goes on
  without that tool. If the conversation is not open, Studio marks it in the list within about ten
  seconds. It does not mark a Team, so keep a Team open while it works. You get a notification only
  while you use another app. In a browser, you also have to connect over HTTPS or on the same computer,
  and allow notifications.
- **Delegated agents keep working when you open another conversation.** They end when you quit Studio or
  reconnect the agent of their conversation. Until they end, the terminal cannot open that session.
- **In a Team, a delegated agent cannot ask you for approval.** In Ask mode it can only read and search
  files. If the member lets it work in the background instead of waiting for it, the member sees the
  result only with the next message that it gets.
- Aelix can delegate in every new conversation. That includes a terminal session that you open in Studio
  for the first time, even if delegation is off in the terminal. What delegated agents do adds
  to your model costs. To switch delegation off for a conversation, clear `agent` under **Tools** in the
  message box and save.
- An assistant made from an Aelix profile with a `tools:` list has only those tools. In a Team it can do
  its own work, but it cannot message members, create them or use the task list. If you want that, make
  a separate profile for Teams and add the Team tools to its list: `aionui-team__team_send_message`,
  `aionui-team__team_read_messages`, `aionui-team__team_list_assistants`,
  `aionui-team__team_spawn_agent`, `aionui-team__team_members`, `aionui-team__team_task_list`,
  `aionui-team__team_task_create` and `aionui-team__team_task_update`. A profile that names Team tools
  does not work outside a Team. A profile without a `tools:` list keeps all Team tools.

## Extensions

- **Aelix Analytics is not included.** It is a separate extension, and we have not tested it inside
  Studio.
- A change in Settings takes effect in the next new conversation. In a conversation that is already
  open, choose **Reconnect agent**.
- You can also turn an extension on or off for one conversation, in its **Extensions** panel. If you
  leave the conversation while Studio applies that, it does not tell you how it ended. Open the panel
  again to see the current setting.
- Studio refuses an extension that needs another version of a library that Studio contains, and one
  that runs code whenever Python starts.
- A file must be a Python wheel (`.whl`).
- **Private Git repositories:** turn on **Private Git** in **Install settings** first. Studio then uses the
  SSH keys and Git credential helpers that you already have. It cannot ask you for a password. An
  extension that itself needs something from another private Git repository is refused.
- On Windows you cannot install an extension from Git (#190).
- You can undo one change, not several.
- **Extensions of your terminal `aelix`:** Studio can change them only if that `aelix` has its own virtual
  environment, for example from `uv tool install`. It cannot undo these changes.
- After you update Studio, extensions that you installed by name or from Git may have to be
  downloaded again.
- If your company network replaces certificates, an online install can fail, because you cannot
  choose a certificate in Studio yet. Install from a file instead.

## Browser and phone

- There is one account. Everyone who signs in has full control of the agent on your computer.
- Use it on your own network or VPN only. Do not open it to the internet.
- If you also use AionUi on the same device, use a separate browser profile for each. Both can receive
  the same sign-in cookies.
- The browser-only package does not contain the Aelix agent. To reset its password you have to stop it
  first.

## Offline mode

- It stops the requests that the app makes on its own. Your model provider, MCP servers and the tools
  that the agent runs still connect.
- We have not tested installing the browser-only package without a network.

## Functions from AionUi

Studio is based on [AionUi](https://github.com/iOfficeAI/AionUi) and keeps many of its functions, such
as scheduled tasks, chat channels and other agents. We have not tested all of them again for this Beta.
Some help links still open AionUi pages.

## Tell us

Did you find something else? [Open an issue](https://github.com/handochan/aelix-studio/issues). Do not
put API keys, passwords or private files in it. Report a security problem
[privately](../../../SECURITY.md) instead.
