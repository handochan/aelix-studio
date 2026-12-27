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
  Studio shows it read-only. Close the session in the terminal, then choose **Check again**. Reopen
  the conversation in Studio to see what was added in the terminal.
- **On Intel Macs and on Windows, Studio only says that a session is "In use elsewhere".** It cannot
  tell whether the terminal or another Studio window has it.
- When Studio has the session, the terminal may say that it is open in another terminal.
- Do not change your sign-ins in Studio and in the terminal at the same time. One change can
  overwrite the other.
- `!command` and `!!command`, which run a shell command in the terminal `aelix`, do nothing special in
  Studio. They go to the agent as a normal message.
- Studio contains its own Aelix 0.1.1. We tested sharing sessions with that version of the terminal
  `aelix`, and not with newer ones.

## Extensions

- **Aelix Analytics is not included.** It is a separate extension.
- A change takes effect in the next new conversation.
- Studio refuses an extension that needs another version of a library that Studio contains, and one
  that runs code whenever Python starts.
- A file must be a Python wheel (`.whl`).
- **Private Git repositories:** turn on **Private Git** in **Install settings** first. Studio then uses the
  SSH keys and Git credential helpers that you already have. It cannot ask you for a password.
- On Windows you cannot install an extension from Git (#190).
- You can undo one change, not several.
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

<!-- PENDING:start. Written on 2026-12-27. Each line names the work it depends on. That work counts only when it is in the release: merged, and with the host and adapter versions it needs. First list: delete a line when its work is in, or move it into a section above if the limit stays. Second list: move a line into a section above when its work is in, or delete it if the work is not. Then delete this block. -->

## Pending: goes away when the named work is merged

- You see what a delegated agent is doing, but you cannot answer its questions or stop it alone (#93).
- Studio lists the extensions of your terminal `aelix` but cannot change them (#165).
- You can branch a conversation only from its latest message (#6).
- Sessions that you started in the terminal do not appear in Studio (#6).
- A very long session does not open. In our test, one with 48,000 messages failed (#6).
- Images that you sent while the agent was working are not shown after a reload (#105).
- You turn an extension on or off for all new conversations, not for one (handochan/aelix-acp#80).
- Set your own password before you open Studio to your network (#26).
- In the terminal's `/resume` list, conversations from Studio have a title that starts with
  `[Assistant Rules]` (#182).
- In some of our automated tests, the second answer did not appear after a restart or a branch (#177).
- Once, a delegated task still showed as running after the agent had restarted (#179).
- We have not tested Aelix Analytics inside Studio (#10).

## Pending: applies when the named work is merged

- Studio refuses an extension that itself needs something from another private Git repository (#173).
- An assistant made from an Aelix profile with a `tools:` list has only those tools. In a Team it can do
  its own work, but it cannot message members, create them or use the task list (#146). If you want that,
  make a separate profile for Teams and add the Team tools to its list, for example
  `aionui-team__team_send_message` and `aionui-team__team_spawn_agent`. A profile that names Team tools
  does not work outside a Team.

<!-- PENDING:end -->

## Tell us

Did you find something else? [Open an issue](https://github.com/handochan/aelix-studio/issues). Do not
put API keys, passwords or private files in it. Report a security problem
[privately](../../../SECURITY.md) instead.
