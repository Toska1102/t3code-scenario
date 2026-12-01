# Agent 工作台

Agent 工作台在 Apple Silicon Mac 上运行。它为团队和项目配置 Agent 岗位，从项目助手发起任务，记录执行尝试、人工评审与正式交付。服务默认监听 `127.0.0.1:3773`。任务数据和 Provider 登录凭据保留在本机。

本项目是基于 T3 Code 源码的非官方衍生项目，与 T3 Tools, Inc. 无隶属、支持或维护关系。

## 在 Mac 上安装

1. 登录有权访问本仓库的 GitHub 账户，从 [Releases](https://github.com/Toska1102/agent-workbench/releases) 下载 `workbench-…-darwin-arm64.zip`。
2. 解压，运行 `Install Workbench.command`。安装器校验归档的 SHA-256，启动临时实例检查运行时，然后打开工作台配对页面。安装包包含 Node 和 Web 界面。
3. 按需安装并登录 Pi、Codex 或 Claude Code 的本机 CLI。在工作台的 Agent 连接页检查可用模型，再给组织岗位绑定模型。

此版本未做 Apple 公证。如果 macOS 拦截 `ffi-rs.darwin-arm64.node` 或其他捆绑的原生组件，请使用[终端下载并安装](docs/user/workbench-local-kit.md#macos-拦截原生组件时)。后续可打开 `~/.t3-workbench/Open Workbench.command`。

升级前先退出正在运行的工作台，再运行新版安装器。安装器在切换版本前备份既有数据。备份位置、回退步骤和独立数据目录参数见 [本机安装与回退](docs/user/workbench-local-kit.md)。

## 从源码构建

安装 Git 和 [Vite+](https://viteplus.dev/)，然后从本仓库根目录运行。

```sh
vp install --frozen-lockfile
vp run workbench:test
vp run workbench:build
vp run workbench:start
```

在 Apple Silicon Mac 上运行 `vp run workbench:package` 可生成离线安装 ZIP、归档、依赖清单及校验值。仓库保留 T3 Code 的工作区布局和共享 Provider 模块，工作台入口独立构建和启动。源码沿用上游 MIT 许可，品牌与商标说明见 [TRADEMARK.md](TRADEMARK.md)。
