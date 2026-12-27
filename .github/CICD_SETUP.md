# Studio CI/CD

## 内部验证

在 Actions 的 **Manual Build** 中选择要验证的分支并打开 `dry_run`。工作流在五个 runner 上
构建并验证安装包，同时打包独立 WebUI。下载 `studio-build-<target>` 获取已验证的安装包和
SHA-256 清单，下载 `provider-preview-<target>` 获取安装验证记录。WebUI 的 tarball 和校验值在
`web-cli-<os>-<arch>` artifacts 中。

| 目标           | 桌面安装包            |
| -------------- | --------------------- |
| `darwin-arm64` | DMG（另附更新用 ZIP） |
| `darwin-x64`   | DMG（另附更新用 ZIP） |
| `linux-arm64`  | DEB                   |
| `linux-x64`    | DEB                   |
| `win32-x64`    | NSIS EXE              |

## 正式发布

[发布构建说明](../docs/contributing/development.md#studio-beta-release-builds)列出了发布开关、步骤和签名所需的
Secrets 与 Variables。经过批准后，推送与 `package.json` 版本匹配的产品 tag 会触发
`build-and-release.yml`。安装验证、清单校验和 WebUI 打包均成功后，`release` 环境中的
工作流会创建待审核的 Draft Release。发布人按 #9 的验收条件审核并手动发布。

首个 Beta `v0.1.0-beta.1` 不做代码签名（#9，2026-12-27）。其他版本缺少平台签名时构建会失败。
发布前在 **Manual Build** 中同时打开 `dry_run` 和 `rehearse_release`，可以在没有 tag 的情况下
演练同一套构建和文件整理步骤。演练只有读取权限，不会创建 tag 或 Release。
