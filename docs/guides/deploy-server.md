# Aelix Studio on a Headless Server

Run the Aelix Studio WebUI on a Linux server without a screen. The WebUI is for one operator, on the operator's own LAN or VPN, never on the internet.

**Translations**: [中文版](#中文版--chinese-version) below.

## Install

Studio has a standalone WebUI package for servers. It needs no desktop and no virtual display. Follow [Only the browser version](studio/install.md#only-the-browser-version) in the install guide. [Standalone WebUI installation](../studio-preview/identity.md#standalone-webui-installation) explains the agent files it needs, its data directory, updates and removal.

## Start

The package does not contain the Aelix agent. Install the desktop `.deb` of the same version on the server too. You do not have to start it. Then start the WebUI in a terminal and tell it where the agent is. The first time, it prints the generated operator password once:

```bash
export AELIX_STUDIO_RUNTIME="/opt/Aelix Studio/resources/studio-preview"
~/.local/bin/aelix-studio-web start --remote --no-open
```

`--remote` lets other devices on the same LAN or VPN connect. Leave it out if you only use an SSH tunnel.

Note the password and stop the WebUI with Ctrl+C. Then run it in the background with the [packaged systemd unit](../studio-preview/identity.md#standalone-webui-installation). The unit has to know where the agent is, too. It opens the WebUI on the server only. For LAN or VPN access, add `--remote` to its `ExecStart`.

## LAN and VPN Access

The WebUI listens on port **25982**. Keep that port off the internet: do not open it in a public security group, forward it on a router or publish it through a tunnel service. Reach it in one of these ways:

### Option A: Same LAN

Let the firewall admit only your LAN, then open `http://SERVER_LAN_ADDRESS:25982`.

### Option B: VPN

Connect the server and your device to the same VPN, such as WireGuard or Tailscale. Let the firewall admit only the VPN, then open `http://SERVER_VPN_ADDRESS:25982`.

### Option C: SSH Tunnel (From Your Local Machine)

```bash
ssh -L 25982:127.0.0.1:25982 user@YOUR_SERVER_IP
# Then access: http://localhost:25982
```

## Troubleshooting

| Issue                                | Solution                                                                               |
| ------------------------------------ | -------------------------------------------------------------------------------------- |
| WebUI not accessible from LAN or VPN | Check that it runs with `--remote`, check the firewall, or use an SSH tunnel           |
| Aelix is shown as **Unavailable**    | Set `AELIX_STUDIO_RUNTIME` as above, or in the systemd unit, and start the WebUI again |
| Port 25982 already in use            | Start it with another port: `--port <number>`                                          |
| Forgot the password                  | Stop the WebUI, run `~/.local/bin/aelix-studio-web resetpass`, then start it again     |
| WebUI closed after you logged out    | Use the systemd unit, and `loginctl enable-linger "$USER"` if your system permits it   |

---

# 中文版 / Chinese Version

# 在无头服务器上运行 Aelix Studio

在没有屏幕的 Linux 服务器上运行 Aelix Studio WebUI。WebUI 仅供一位操作者在自己的局域网或 VPN 内使用，不面向公网。

## 安装

Studio 提供面向服务器的独立 WebUI 软件包，无需桌面环境，也无需虚拟显示。请按照安装指南中的 [Only the browser version](studio/install.md#only-the-browser-version) 操作。所需的 agent 文件、数据目录、更新和卸载方法参见 [Standalone WebUI installation](../studio-preview/identity.md#standalone-webui-installation)。

## 启动

软件包不包含 Aelix agent。请在服务器上同时安装同版本的桌面 `.deb`，无需启动它。然后在终端中设置 agent 的位置并启动 WebUI。首次启动时，生成的操作者密码只会显示一次：

```bash
export AELIX_STUDIO_RUNTIME="/opt/Aelix Studio/resources/studio-preview"
~/.local/bin/aelix-studio-web start --remote --no-open
```

`--remote` 允许同一局域网或 VPN 内的其他设备连接。如果只使用 SSH 隧道，请去掉该参数。

记下密码后按 Ctrl+C 停止，再用[软件包自带的 systemd 单元](../studio-preview/identity.md#standalone-webui-installation)在后台运行。该单元也需要设置 agent 的位置。它默认仅在服务器本机打开 WebUI。如需局域网或 VPN 访问，请在其 `ExecStart` 中添加 `--remote`。

## 局域网与 VPN 访问

WebUI 监听端口 **25982**。请勿将该端口暴露到公网：不要在公网安全组中开放，不要做路由器端口转发，也不要通过穿透服务发布。请使用以下方式访问：

| 方式     | 适用场景                    | 做法                                                     |
| -------- | --------------------------- | -------------------------------------------------------- |
| 局域网   | 设备与服务器在同一局域网    | 防火墙仅允许局域网，访问 `http://服务器局域网地址:25982` |
| VPN      | WireGuard、Tailscale 等 VPN | 防火墙仅允许 VPN，访问 `http://服务器 VPN 地址:25982`    |
| SSH 隧道 | 仅个人使用                  | `ssh -L 25982:127.0.0.1:25982 user@server`               |

## 常见问题

| 问题                         | 解决方案                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------ |
| 局域网/VPN 无法访问          | 确认启动时带有 `--remote`，检查防火墙，或使用 SSH 隧道                         |
| Aelix 显示为 **Unavailable** | 按上文设置 `AELIX_STUDIO_RUNTIME`（或在 systemd 单元中设置），再重新启动 WebUI |
| 端口 25982 被占用            | 换用其他端口启动：`--port <端口号>`                                            |
| 忘记密码                     | 停止 WebUI，运行 `~/.local/bin/aelix-studio-web resetpass`，再重新启动         |
| 退出登录后 WebUI 被关闭      | 使用 systemd 单元；系统允许时运行 `loginctl enable-linger "$USER"`             |
