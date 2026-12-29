# Use Studio in a browser or on your phone

For version 0.1.0-beta.1. [한국어](webui.ko-KR.md)

You can open your Studio conversations in a browser: on this computer, or on your own devices in the same
network. The agent still works on this computer, so keep Studio running.

## Turn it on

1. In Studio, open **Settings → Remote** and turn on **Enable WebUI**.
2. Note the password under **Login Info**. Studio makes it the first time and shows it only until you
   change it or quit Studio. The username is `admin`.
3. Click the address next to **Access URL** and sign in. It is normally `http://[::1]:25982`.

The first time, the sign-in page uses the language of your browser. After you sign in, you see the language
of Studio. If you pick a language on the sign-in page, it stays, and Studio itself uses it too from its next
start.

At first, only this computer can open the address. The WebUI stays on: it opens again when you start
Studio.

## Use it from another device

1. Turn on **Allow LAN/VPN Access**. **Access URL** then shows an address in your network.
2. Open that address on the other device and sign in with the same username and password.

Over a VPN, type this computer's VPN address yourself, with the same port: `http://<VPN address>:25982`.

Do this only in a network you trust, and never open the port to the internet. There is one account:
everyone who signs in can use the agents on your computer as you do.

## Sign in with your phone

While **Allow LAN/VPN Access** is on, the same page shows a QR code. Scan it with a phone in the same
network. It opens Studio in the phone's browser and signs you in without the password. Each code works once
and only for a few minutes. The page replaces it in time.

On a phone:

- The model, permission, tools and files are behind the **+** next to the message field.
- **You get no notifications.** Open the conversation to see whether the agent waits for your approval.
- If Studio still seems to wait for an answer after the connection was weak, reload the page. The agent may have
  answered already, or it waits for your approval. Copy the text in the message box first, because a reload
  clears it.
- The WebUI, its password and the network access can only be changed in Studio on the computer.

## Change the password

In **Settings → Remote**, click the pencil next to the password and enter a new one with at least 8
characters. You do not need the old one. Every browser has to sign in again. If a page that is still open does
not show the sign-in page, reload it.

## Turn it off

Turn off **Enable WebUI**. The address closes at once and stays closed when you start Studio again. To keep
out only your other devices, turn off **Allow LAN/VPN Access**.

## If it does not open

If Studio says that port 25982 is not available, another program is using it. Quit that program and click
**Retry**. If you cannot quit it, start the WebUI [from the terminal](#start-it-from-the-terminal) with
another port.

If the address does not open on your other device, check that both devices are in the same network. Then
look up this computer's address in its system settings and open that one with the same port, for example
`http://192.168.0.12:25982`.
If it still does not open, allow Aelix Studio in the firewall of this computer.

If you also use AionUi on the same device, use a separate browser profile for each.

## Start it from the terminal

Studio can run without its window. Quit Studio first, then on a Mac run:

```bash
"/Applications/Aelix Studio.app/Contents/MacOS/Aelix Studio" --webui
```

Then open `http://[::1]:25982`. The first time, the terminal shows the password, once. Press Ctrl+C to stop.
We tried this on a Mac only.

| Option          | What it does                                                                        |
| --------------- | ----------------------------------------------------------------------------------- |
| `--remote`      | Add it to let devices in your network or VPN connect                                |
| `--port=<port>` | Add it to use another port, for example `--port=25990`                              |
| `--resetpass`   | Use it instead of `--webui`: it shows a new password, and the old one stops working |

For a computer without the desktop app, there is a
[package with only the browser version](install.md#only-the-browser-version). Read the
[known limitations](limitations.md) too.
