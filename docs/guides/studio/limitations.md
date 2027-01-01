# Known limitations

These are the limits of version 0.1.0-beta.1, the first public Beta. [한국어](limitations.ko-KR.md)

## Installing and updating

- **The app is not code-signed.** macOS and Windows warn you for every new version. On a Windows
  computer with Smart App Control on, or on a computer that your organization manages, you may not
  be able to run it at all. See the [install guide](install.md#4-install).
- **There are no automatic updates.** Studio does not look for new versions. Check the
  [releases page](https://github.com/handochan/aelix-studio/releases).
- **We tested on few systems:** macOS 15, macOS 26 on Apple silicon, Windows Server 2022 and Ubuntu 24.04, with
  test accounts and a simulated model provider. We used the app by hand only on a Mac with Apple silicon. On
  the other systems, automatic tests installed it, got an answer and allowed a tool. Real accounts were tested
  only with an earlier internal build on a Mac with Apple silicon: OpenRouter with an API key and OpenAI Codex
  with a sign-in.
- **On Windows, the Aelix agent itself is still experimental.**
- The web pages and previews inside the app use a browser engine (Chromium 138) that no longer gets
  security updates. Do not open pages or HTML files there that you do not trust.

## Working with the terminal `aelix`

- **Only one program can write to a session at a time.** While the terminal has a session open,
  Studio shows it read-only. Close the session in the terminal, then choose **Check again**. What you
  added in the terminal then appears in the conversation. A Team is an exception: what you add to one of
  its sessions in the terminal does not appear in the Team.
- **On Intel Macs and on Windows, Studio only says that a session is "In use elsewhere".** It cannot
  tell whether the terminal or another Studio window has it. The same is true on Linux if your group
  can write to the folders you create, which is the default on Ubuntu (umask 0002).
- When Studio has the session, the terminal may say that it is open in another terminal.
- Do not change your sign-ins in Studio and in the terminal at the same moment. Studio usually refuses
  its own change then. Try it again.
- `!command` and `!!command`, which run a shell command in the terminal `aelix`, do nothing special in
  Studio. They go to the agent as a normal message.
- Studio contains its own Aelix 0.1.1. We tested sharing sessions with the terminal `aelix` 0.1.1 and
  0.1.3. If you archive a session in the terminal, Studio cannot open it until you restore it there.

## Conversations and agents

- **A very long session opens with its newest part only**, about 1,000 messages. Scroll up to load older
  ones. The agent has to run for that, so it does not work while the terminal has the session.
- **Text that you send while the agent works is shown above the message box, not in the conversation.** The
  agent gets it right away. To see it in its place, open the conversation again after the agent has
  finished. If you stop the agent before it has read the text, the text is not kept. Copy it from above
  the message box and send it again.
- An image that you sent while the agent was working is shown only while the agent of that conversation
  runs. Otherwise you see its dimensions and file size.
- **If you stop an answer before it is finished, the agent forgets your message, unless it has already used
  a tool.** Studio puts the message back into the message box if the box is empty. Send it again if you
  still need it. Studio does not do this in a Team, or if you quit the app or reload the window during
  the answer. If you quit the app before an answer is finished, your message is also gone from the
  conversation after the next start. It stays if the agent has already used a tool, and in a Team. But a
  Team does not go on with it, so send it again.
- An HTML file of your project shows its own styles, pictures and scripts, whether you open it from the
  file list or from a link in the chat. A link or a form that leads to another page of the project does
  nothing there, and video, sound, and files that a script loads while it runs do not work. What the page
  stores is kept only while it is open. For links, video and sound, open the page in your browser: choose
  **Open in system app** (the icon with the arrow) above the page. Files that a script loads need a web
  server. The desktop app shows an HTML file from outside your project's folders as text.
- In the preview of a Markdown file, a link to another file opens it only if the link has the full path.
- A page in a preview or in the in-app browser cannot use the microphone, the camera, your location or
  notifications, and a mail link does nothing there. Open such a site in your own browser.
- The in-app browser opens web addresses only, for you and for the agent. Open an HTML file from the file
  list. If the page needs a web server, start a small one in its folder, or ask the agent to do so, and open
  its address, for example `localhost:8000`.
- **An approval request waits five minutes.** Without an answer it is refused, and the agent goes on
  without that tool. If the conversation or the Team is not open, Studio marks it in the list within
  about ten seconds. You get a notification only while you use another app. In a browser, you also have
  to connect over HTTPS or on the same computer, and allow notifications. A phone gets no notifications.
- **One answer can take one hour at most.** Then Studio stops the agent and shows **Turn failed after
  dispatch**. The hour includes the commands that the agent runs and the time that a question waits for
  you. What the agent changed until then stays. It may have forgotten your message, so say again what is
  left to do. Split very long work into several messages. `/agents run` and the commands of extensions end
  after ten minutes.
- **One message that is too long for the model blocks its conversation.** Later messages are refused too, and
  `/compact` does not help. The error names other causes, such as the key or the model. Start a new
  conversation and send the text in parts.
- After messages have failed, for example because of a wrong key, you see **Request failed.** at the end of the
  conversation when you open it again, once for each of them. It does not belong to the answers you got later.
- **Delegated agents keep working when you open another conversation.** They end when you quit Studio or
  reconnect the agent of their conversation. Until they end, the terminal cannot open that session.
- **Chat once before you schedule a task or connect a chat service.** With Aelix or an assistant on Aelix, a
  scheduled task and a channel such as Telegram use the model that you last used with it. So first have one
  conversation in the app with that same assistant. An assistant with an Aelix profile (explained below)
  needs a `model:` line in the profile instead.
- **Scheduled tasks and chat services ask before they run a command.** Studio marks the conversation that
  waits in the list. Answer there. Without an answer the command does not run, and a task starts again at
  its next time. To let an assistant run commands without asking, open it in the settings and choose
  **YOLO** under **Permission**. A task that keeps building in one conversation follows the permission of
  that conversation. All this is about Aelix, Aion CLI and assistants on them. Other agents follow their own
  rules. We tried it with scheduled tasks, but not with a real chat service.
- **A Team asks, too.** It has its own permission. If all members are on Aelix or Aion CLI, what you choose
  under **Permission** in the leader's message box applies to all of them. A member that is working follows when
  its work is done. Until then, a notice above the leader's message box names it. You can open other pages
  meanwhile, but keep the window open. If you close or reload it before (in a browser, the tab) or sign out, the
  member may go on running commands without asking. Then open the Team again and press **Apply the leader's
  permission** in the notice. With other agents in the Team, check the permission in each member's message box.
  For Aelix and Aion CLI, the permission in the settings of an assistant does not count in a Team.
- **A scheduled task runs only while Studio is running and the computer is awake.** If Studio was closed at
  that time, the task runs once at the next start, even if it missed several times. If the computer was
  asleep, Studio skips that run, and the list of tasks shows an error for it.
- **In a Team, a member whose request ran out seems to go on waiting.** Answer the request, and the member
  goes on. If you stop the member instead, it goes on with your next message. The tool does not run any more,
  even if you allow it then.
- **In a Team, and in a conversation with an MCP server, Aelix cannot delegate to other agents.** An MCP
  server is a separate program or service that gives the agent more tools. The limit is about the ones that
  you choose for a conversation. Studio remembers your choice, so check it when you start the next one. In a
  Team, the leader gives work to the members instead.
- Aelix can delegate in every other new conversation. That includes a terminal session that you open in
  Studio for the first time, even if delegation is off in the terminal. What delegated agents do adds to
  your model costs. To switch delegation off for a conversation, clear `agent` under **Tools** in the
  message box and save.
- **Aelix cannot use the built-in MCP server `aionui-browser` yet.** The lists show it, but you cannot choose
  it for Aelix or for an assistant on Aelix.
- An [Aelix profile](https://github.com/handochan/aelix-ai/blob/main/docs/guides/agent-profiles.md) is a
  text file with instructions and a list of tools for an agent. A profile with `agent` in its `tools:` list
  does not work in a Team or in a conversation with an MCP server. The conversation does not start.
- An assistant made from an Aelix profile with a `tools:` list has only those tools. In a Team it can do
  its own work, but it cannot message members, create them or use the task list. If you want that, make
  a separate profile for Teams and add the Team tools to its list: `acp_aionui-team__team_send_message`,
  `acp_aionui-team__team_read_messages`, `acp_aionui-team__team_list_assistants`,
  `acp_aionui-team__team_members`, `acp_aionui-team__team_task_list`, `acp_aionui-team__team_task_create`
  and `acp_aionui-team__team_task_update`. Only the leader can create members: add
  `acp_aionui-team__team_spawn_agent` to the leader's profile and to no other. A member whose profile
  names it does not start. A profile that names Team tools does not work outside a Team. A profile without
  a `tools:` list keeps all Team tools.

## Model providers

- **Amazon Bedrock, Azure OpenAI and Mistral are not available yet.** Cloudflare and Google Vertex AI are
  listed, but they need extra settings that Studio cannot enter.

## Extensions

- **Aelix Analytics is not included.** Download the file `aelix_analytics-0.32.1-py3-none-any.whl` from its
  [release page](https://github.com/handochan/aelix-analytics/releases/tag/v0.32.1) and install it under
  **Settings → Agent Extensions**. We tested this version on a Mac with Apple silicon: creating a project,
  importing data, queries, runs and reports work in a conversation, and reports open from the file list.
  Your computer also needs [uv](https://docs.astral.sh/uv/), which downloads the analysis packages for your
  first project. The `/analytics` panel does not open in Studio. Type `/analytics help` for the commands that work.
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
- On Windows you cannot install an extension from Git
  ([#190](https://github.com/handochan/aelix-studio/issues/190)).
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
- We tried the phone view only in a browser window of phone size, not on a real phone. We have not tried a
  VPN.
- If you also use AionUi on the same device, use a separate browser profile for each. Both can receive
  the same sign-in cookies.
- Aelix Analytics reports are not complete in a browser. Open them in the desktop app.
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
