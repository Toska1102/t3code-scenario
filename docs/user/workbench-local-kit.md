# Agent 团队工作台本机安装包

## 在另一台 Mac 上安装

在 Apple Silicon Mac 上解压安装包，双击 `Install Workbench.command`。安装完成后会启动本机工作台并打开浏览器。目标电脑只需自行安装并登录想使用的 Pi、Codex 或 Claude Code，再在工作台的 Agent 连接里选择对应实例。

工作台的数据和设置保存在 `~/.t3-workbench/userdata`。以后在 Finder 中按 `⌘⇧G` 前往 `~/.t3-workbench`，双击 `Agent Workbench.app`。工作台在后台运行，关闭浏览器后仍可继续执行任务。

## macOS 拦截原生组件时

安装包尚未做 Apple 公证。macOS 可能拦截 `ffi-rs.darwin-arm64.node` 等随包附带的原生组件。请从同一个 [GitHub Release](https://github.com/Toska1102/agent-workbench/releases/latest) 下载 ZIP 和 `SHA256SUMS.txt` 到 `~/Downloads`。下面的命令读取该发布的 ZIP 文件名与 SHA-256，校验后只清除临时解压目录上的下载隔离属性。

```sh
(
  set -eu
  cd "$HOME/Downloads"
  IFS=' ' read -r checksum archive < SHA256SUMS.txt
  case "$archive" in workbench-*-darwin-arm64.zip) ;; *) exit 1 ;; esac
  printf '%s  %s\n' "$checksum" "$archive" | shasum -a 256 -c
  stage=$(mktemp -d)
  trap 'rm -rf "$stage"' EXIT
  ditto -x -k "$archive" "$stage"
  xattr -dr com.apple.quarantine "$stage/Agent Workbench Installer"
  sh "$stage/Agent Workbench Installer/Install Workbench.command"
)
```

如果文件保存在其他位置，将 `cd` 指向实际下载目录。已安装 GitHub CLI 的用户也可用 `gh release download` 下载 ZIP 和 `SHA256SUMS.txt`，校验后在终端解压安装。

## 升级与回退

升级前先退出旧工作台。在相同目录安装新版时，安装程序会先把现有数据复制到 `~/.t3-workbench/runtime/backups/<旧版本>.<随机后缀>/home`，完成备份后才切换启动入口。屏幕会显示备份路径。若旧服务仍在运行或备份失败，安装程序会保留当前版本。备份包含数据库、设置、访问凭据和工作台管理的材料与交付文件，请留在本机的私有目录。

如需手动制作一份副本，先停止后台服务，再运行备份命令。选择位于 `userdata` 之外、尚未创建的目标目录，并确保它的上级目录已存在。

```sh
"$HOME/.t3-workbench/Open Workbench.command" --stop-background
"$HOME/.t3-workbench/Open Workbench.command" --backup-to "$HOME/workbench-before-upgrade"
```

若新版迁移失败，退出新版，使用安装程序保留的旧版运行时启动备份目录。将下面的 `old` 和 `backup` 改为备份对应的旧版运行时目录和安装时显示的备份路径。

```sh
old="$HOME/.t3-workbench/runtime/versions/<旧版本>"
backup="$HOME/.t3-workbench/runtime/backups/<旧版本>.<随机后缀>/home"
cd "$backup"
"$old/node/bin/node" "$old/dist/bin.mjs" --base-dir "$backup" --no-browser
```

如果旧版使用通用 T3 入口，在命令中加上 `--mode web --host 127.0.0.1`。通过终端输出的配对链接打开工作台。回退会回到备份时的进度，失败的升级目录可留作排查。项目原有的绝对工作目录仍由项目引用，需另行备份其中的文件。

## 生成安装包

本机开发可用以下命令构建、启动和测试独立工作台。默认监听 `127.0.0.1:3773`，使用 `~/.t3-workbench/userdata`。如需指定端口或使用隔离目录，可在启动时传入 `--port` 和 `--base-dir`。

```sh
vp run workbench:build
vp run workbench:start
vp run workbench:test
```

在 Apple Silicon Mac 上运行 `vp run workbench:package` 可生成安装包，也可以用以下命令指定输出目录。

```sh
sh scripts/build-workbench-local-bundle.sh /absolute/output/directory
```

默认输出目录为 `release/workbench-local/`。ZIP 可直接在同架构 Mac 上离线安装，附带 Node.js、工作台前后端和运行依赖。`dependencies.json` 列出源码版本、目标平台、Node.js 版本和归档中的 npm 依赖。`darwin-arm64.txt` 提供归档版本和 SHA-256。

## 维护下载地址

可以用现有 HTTPS 静态站点或对象存储做下载源。把安装脚本、版本清单和归档放在同一个版本目录，验证整套文件可下载后再分享该目录的 URL。每个目录保留该版安装脚本对应的归档和清单。给用户 ZIP 链接，或给下面的终端命令。把示例 URL 换成实际版本目录。

```sh
base=https://downloads.example.com/workbench
curl --proto '=https' --proto-redir '=https' -fsSL "$base/install-workbench.sh" |
  WORKBENCH_DOWNLOAD_BASE="$base" sh
```

安装脚本读取版本清单，校验 SHA-256，解压并验证后才切换本机启动入口。静态下载源只提供这些文件。运行、任务数据和 Agent 凭据留在电脑本机。
