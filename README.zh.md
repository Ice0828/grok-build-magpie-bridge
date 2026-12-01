# Grok Build · Magpie Bridge

<p align="center">
  <a href="README.md">English</a> | <b>中文</b>
</p>

一个 Magpie Agent 插件：把 Magpie 的模型目录接进 **Cursor** 的 Chat、Composer，以及在 Linux 上把新版 **Grok Build / Molten** 独立 Agent 窗口也接进来。不修改 Cursor 本体，不替换原生登录，Tab 补全照常工作。

链路都在本地回环上：插件拉起后台守护进程，守护进程再拉起 Rust 引擎，由引擎解析 Cursor 协议并把推理请求转发给 Magpie 网关。Magpie 里的模型会像内置模型一样出现在 Cursor 的模型菜单里。

---

## 一、它做了什么

- **把 Magpie 模型放进 Cursor 菜单。** 菜单内容由 Magpie 配置生成的目录提供（同步到 `effective.json`），冗长的模型名会被压缩（`Opus · routing group · group/opus` → `Opus`）；因为列表来自 Magpie，Cursor 自带的 Auto / `default` 入口自然不再出现。
- **不改动 Cursor 的其他行为。** 原生登录、Tab 补全、索引、扩展都不受影响；插件只管理 `settings.json` 里的 `http.proxy` / `http.proxySupport`，并保留 journal，卸载时还原成你原来的值。
- **常驻服务，不是前台脚本。** Linux 用 `systemd --user`，macOS 用 LaunchAgent，Windows 用启动项。崩溃自动重启、锁竞争防止双守护进程、日志集中一处。
- **Linux 上的 Grok Build / Molten 窗口。** 新版独立 Agent 窗口是另一棵进程树，不读 `http.proxy`。插件会生成用户级 `.desktop` 启动器和 `daemon-proxy-preload.cjs` 预载脚本，让那个窗口继承代理、CA 与 preload；卸载时还原原始启动项。
- **子代理唤醒。** 引擎对齐 Statsig 的 `djb2` 哈希，监听 `BackgroundTaskCompletionAction`，回写结果并唤醒父 Agent，解决并发子代理完成后卡在 “Stopped” 的问题。
- **默认内存数据库。** `sqlite::memory:` 共享缓存把会话、工具调用、checkpoint 放在内存里，进程退出即释放，不再出现 `bridge.db` 涨到几个 GB 的情况。
- **仓库不提交二进制。** 各平台引擎由同一个固定上游提交加 `source.patch` 构建，作为 Release 资产发布，并用 `SHA256SUMS` 校验。

## 二、平台支持

| 平台 | Chat / Composer | Grok Build / Molten 窗口 | 状态 |
| :--- | :--- | :--- | :--- |
| Linux x64 / arm64 | 支持 | 支持 —— `.desktop` 启动器 + preload | 主要目标，日常实测 |
| macOS arm64 / x64 | 预期可用 | 实验性 `~/Applications/Grok Build (Magpie Bridge).app` | **未实机验证** |
| Windows x64 | 预期可用 | 实验性 `cursor-launch.vbs` + 快捷方式接管 | **未实机验证** |
| Windows arm64 | 预期可用 | 同 Windows x64 | 原生包为可选产物；未构建时用 x64 模拟运行 |

macOS 与 Windows 的构建、打包、启动器代码都在，但还没有人在真机上跑过。请当作待验证的起点，而不是已支持的发行版；带上日志提 issue 很欢迎。

引擎是按平台从 GitHub Releases 下载的 Rust 二进制；状态机、启动器与诊断在所有平台上是同一份 Node 代码。

## 三、前置要求

- 已安装并登录 Cursor。
- 已安装并启动 Magpie，且至少启用一个模型或智能路由组。
- Node 18+（CI 使用 Node 24）。没有 Node 时 `setup.sh` 会退回使用 Magpie 自带的 bun。

## 四、安装

### A. 通过 Magpie 安装（推荐）

1. 在 Magpie 的 **Plugins** 中添加，或直接执行：

   ```bash
   magpie plugin add github:Ice0828/grok-build-magpie-bridge
   ```

2. 打开 **Agents**，把 **Grok Build (Cursor) · Magpie Bridge** 打开，并选择一个模型。
3. 如果 Cursor 当时已经在运行，重启一次，让它重新加载代理和模型列表。

打开开关之后剩下的都是自动的：下载并校验当前平台的引擎、生成并信任本地 CA、注册后台服务、写入 Cursor 代理设置、安装 Linux 下的 Grok Build 启动器。不需要重启系统，也不需要 `sudo`。

### B. 从仓库安装（开发 / 离线）

```bash
git clone https://github.com/Ice0828/grok-build-magpie-bridge.git
cd grok-build-magpie-bridge
./setup.sh setup        # Linux / macOS
.\setup.ps1 setup       # Windows（或 setup.cmd setup）
```

`./setup.sh dev` 会优先使用本地构建的 `bin/grok-build-magpie-bridge`，不下载 Release 二进制，适合改 `source.patch` 时调试。

## 五、验证

```bash
./setup.sh doctor
```

健康的安装会逐项输出：

```text
[OK] Bridge: state=connected, supervisor=alive, port=listening (http://127.0.0.1:52407)
[OK] CA cert: present, argv.json=ok
[OK] Cursor settings.json: http.proxy=http://127.0.0.1:52407, disableHttp2=true
[OK] Injection: preload=ok, launcher=ok, desktop=managed
[OK] grok-agents: not running (will inherit bridge env on next Grok Build launch)
```

加 `--json` 可给脚本消费。Linux 上再确认服务本身：

```bash
systemctl --user status local.magpie.grok-build-bridge.service
journalctl --user -u local.magpie.grok-build-bridge.service -f
```

## 六、升级、改名与卸载

**升级。** `magpie plugin update`，或重新执行 `./setup.sh setup`。旧 release 会被清理，只保留当前使用的那一份。

**0.4.0 起运行时路径已改名。** 在旧名字下装过的机器，重跑 `setup` 会自动迁移：先停掉并删除旧单元 `local.magpie.cursor-bridge`，把 `~/.config/magpie-cursor-bridge` 与 `~/.local/share/magpie-cursor-bridge` 移到新名字，然后重写 Cursor `argv.json` 里的 CA 路径和桌面项。CA 与 settings journal 一起搬走，所以 Cursor 的证书信任不会失效，`uninstall` 仍能还原你原来的 `settings.json`。

**从 `magpie-agent-cursor-bridge-linux` 改名升级。** 两个包注册的是同一个 agent id（`cursor-bridge`），Magpie 只会加载先看到的那个。旧插件还在时，日志会报 `agent id "cursor-bridge" is magpie-agent-cursor-bridge-linux's too`，新插件根本不会被加载——它的 setup 不会跑，迁移也就不会发生。必须先删掉旧插件：

```bash
magpie plugin rm magpie-agent-cursor-bridge-linux
```

然后重新打开 Agent 开关（或重启 Magpie），`setup` 才会执行：暂存新 release、停掉旧 supervisor，并清掉残留的旧目录与 `plugins/package.json` 条目。另外，GitHub 会把旧仓库地址重定向到新名字，所以对旧条目执行 `magpie plugin update` 可能把 0.4.0 的代码装进**旧目录名**下——两份同版本插件，依然会在 agent id 上冲突。

**卸载。**

```bash
./setup.sh uninstall
```

会停止服务、还原 `settings.json` 原始值、移除生成的启动器/桌面项、删除已暂存的 release。本地 CA 和 `~/.config/grok-build-magpie-bridge` 会刻意保留；想要彻底清干净请手动删除。

## 七、命令

Linux/macOS 用 `./setup.sh`，Windows 用 `setup.ps1` / `setup.cmd`。

| 命令 | 说明 |
| :--- | :--- |
| `setup` | 安装或修复：引擎、CA、服务、Cursor 设置、启动器 |
| `dev` | 同 `setup`，但优先使用本地构建的二进制 |
| `status` | 打印 `status.json`（状态、模型、代理端口） |
| `doctor` | 只读诊断：桥接、CA、设置、注入、grok-agents（支持 `--json`） |
| `start` / `stop` / `restart` / `logs` | `systemctl --user` 包装 —— **仅 Linux**；macOS 请用 `launchctl kickstart` 或重跑 `setup` |
| `uninstall` | 停服务、还原设置与启动器、清理暂存 release |

## 八、文件位置

| 路径 | 用途 |
| :--- | :--- |
| `~/.config/grok-build-magpie-bridge/` | `status.json`、`connection.json`、CA、`settings-journal.json`、日志、`effective.json` |
| `~/.local/share/grok-build-magpie-bridge/releases/<version>/` | 服务实际运行的暂存 release |
| `~/.config/systemd/user/local.magpie.grok-build-bridge.service` | Linux 单元文件（每次 `setup` 重新生成） |
| `~/.local/share/applications/` | 插件管理的 Linux 桌面项 |
| `~/Library/LaunchAgents/local.magpie.grok-build-bridge.plist` | macOS LaunchAgent |
| `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\local.magpie.grok-build-bridge.vbs` | Windows 启动项 |

## 九、配置

服务从环境变量读取以下配置：

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CURSOR_BRIDGE_RUN_MODE` | `lite` | `lite` 为内存 SQLite，不落盘；设为 `default` 会在 `data/bridge.db` 持久化。 |
| `CURSOR_BRIDGE_SUBAGENT_MODE` | `async` | `async` 启用子代理唤醒状态机；`sync` 强制顺序执行。 |
| `CURSOR_BRIDGE_RELAY_PORT` | `52407` | Cursor 指向的端口；被占用时退回随机空闲端口，想保持地址稳定就固定它。 |
| `CURSOR_BRIDGE_DEBUG` | 未设置 | 设为 `1` 会把脱敏的生命周期事件写入 `bridge-debug.log`，并开启 preload 诊断。 |
| `CURSOR_BRIDGE_RESTART_CURSOR` | 未设置 | 设为 `1` 时代理地址变化后自动重启 Cursor。 |
| `CURSOR_BRIDGE_LOCAL_BIN` | 未设置 | 设为 `1` 时使用仓库里的 `bin/grok-build-magpie-bridge`，不下载 Release 二进制。 |
| `CURSOR_BRIDGE_DOWNLOAD_URL` | 未设置 | 覆盖引擎下载地址（镜像或内部构建）。 |
| `CURSOR_BRIDGE_SETTINGS` | 自动探测 | 指向非默认位置的 Cursor `settings.json`。 |

请通过 systemd 用户管理器设置，而不是直接改单元文件（单元文件每次 `setup` 都会被重写）：

```bash
systemctl --user set-environment CURSOR_BRIDGE_RUN_MODE=default
systemctl --user restart local.magpie.grok-build-bridge.service
```

需要长期且不怕版本升级的写法，用 drop-in，它不会随单元文件重新生成而丢失：

```bash
systemctl --user edit local.magpie.grok-build-bridge.service
# 生成 ~/.config/systemd/user/local.magpie.grok-build-bridge.service.d/override.conf
```

## 十、排障

- **Cursor 里看不到模型。** 打开插件后要重启一次 Cursor，模型列表在启动时加载。然后用 `doctor` 确认 `state=connected` 与 `http.proxy` 是否符合预期。
- **Grok Build / Molten 窗口没走代理。** 必须从生成的启动器启动（Linux 的菜单项、macOS 的 `.app`、Windows 改写后的快捷方式）。`doctor` 的 `Injection: preload=…, launcher=…` 任一项为 `missing` 就重跑 `setup`；同时关掉已经在跑的 `grok-agents`，否则它仍用旧环境。
- **Cursor 里出现证书错误。** `doctor` 应显示 `CA cert: present, argv.json=ok`。重跑 `setup` 会重新签发并信任 CA；`uninstall` 不会删除 CA，旧的残留证书可以在 `~/.config/grok-build-magpie-bridge` 手动清理。
- **端口被占用。** 中继会退回空闲端口并改写 Cursor 设置。如果你固定了 `CURSOR_BRIDGE_RELAY_PORT`，要么释放端口，要么换一个。
- **看日志。** `journalctl --user -u local.magpie.grok-build-bridge.service`，以及 `~/.config/grok-build-magpie-bridge/` 下的 `supervisor.log`、`supervisor-error.log` 和（设置 `CURSOR_BRIDGE_DEBUG=1` 时的）`bridge-debug.log`。

## 十一、构建与发布

所有 Rust 改动都在 [source.patch](source.patch) 里，针对固定的 `cursor-byok` 提交，保证可复现：

```bash
./scripts/build-native.sh     # Linux / macOS
.\scripts\build-native.ps1    # Windows
npm test
```

构建产物写到 `bin/grok-build-magpie-bridge`（Windows 为 `.exe`），并把引擎 `--version` 与分平台 SHA-256 写回 [integrity.json](integrity.json)（`engine_linux_x64`、`engine_darwin_arm64` 等）。引擎版本与固定的 `engine_version` 不一致时构建会失败。

发布由 tag 驱动。`sh scripts/release.sh 0.4.0` 会同步 `package.json`、`npm-shrinkwrap.json`、`integrity.json` 和 `CHANGELOG.md`，跑测试，提交并打 tag。推送 tag 后 CI 矩阵（Linux x64/arm64、macOS arm64/x64、Windows x64/arm64）开始构建；`release` 任务先创建**草稿** Release，把全部资产下载回来逐个比对 `SHA256SUMS`、对 Linux x64 二进制执行 `--version`，全部通过后才转为正式发布。

手动下载后可以这样校验：

```bash
sha256sum -c SHA256SUMS
```

## 十二、限制

桥接本质上是给 Cursor 进程树用的本地 MITM 代理，Grok Build 窗口只能通过生成的启动器接入。原因在上游：Cursor 的 `agent-host-daemon` 用 `new http.Agent(...)` 创建后端传输，拿不到 `NODE_USE_ENV_PROXY=1` 写在 Node 全局 agent 上的 `proxyEnv`，所以单靠环境变量接不住那个窗口。

想去掉启动器，需要让 Rust 引擎用 HTTP/2 承载 `AgentService/Run` 并去掉 `cursor.general.disableHttp2`，改走 daemon 自带、支持代理路由的 HTTP/2 传输。这就是计划中的 Phase 2，目前尚未实现，在此之前启动器会保留。

## 十三、致谢

1. **原生协议核心**：[leookun/cursor-byok](https://github.com/leookun/cursor-byok)（v1.0.1）—— TLS 拦截与 Cursor 协议解析。
2. **插件架构**：[nodlles/magpie-agent-cursor-bridge](https://github.com/nodlles/magpie-agent-cursor-bridge)（v0.2.2）—— 最初的 Magpie Agent 插件与同步通道。
3. **特性思路**：[kingchen95272025/magpie-agent-cursor-bridge-enhanced](https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced) —— 子代理完成状态机与内存 SQLite 设计。

## 十四、许可与免责声明

MIT，详见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

本项目仅用于个人研究本地回环协议转译，不修改 Cursor 二进制，也不绕过任何认证或授权。请自行遵守 Cursor 以及 Magpie 网关背后各模型供应商的服务条款与计费规则。
