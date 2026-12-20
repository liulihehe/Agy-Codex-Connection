<p align="center">
  <img src="./assets/logo.svg" alt="Agy-Codex-Connection Logo" width="112" height="112" />
</p>

<h1 align="center">Agy-Codex-Connection (<code>agy-codex-bridge</code>)</h1>

<p align="center">
  <strong>在 Google Antigravity 的普通对话与 <code>/swarm</code> 中自由召唤本地 OpenAI Codex CLI</strong><br/>
  内置 <code>farion1231/cc-switch</code> 预检硬门禁：支持 <code>auto</code> / <code>proxy</code> / <code>direct</code> 三种模式，自动探活、自动拉起 CC Switch、确认路由与连通性后再执行 Codex
</p>

<p align="center">
  <img alt="Node.js >= 20" src="https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white" />
  <img alt="Zero Dependencies" src="https://img.shields.io/badge/dependencies-zero-0ea5e9" />
  <img alt="Antigravity Plugin" src="https://img.shields.io/badge/Antigravity-Plugin%20%2B%20MCP-8b5cf6" />
  <img alt="License MIT" src="https://img.shields.io/badge/License-MIT-f59e0b" />
</p>

---

## 项目简介

Google Antigravity 的模型选择器仅支持其内置模型，无法直接把 `/swarm` worker 的底层大脑替换成 Codex。本项目将你本地的 **OpenAI Codex CLI** 封装为一个零依赖的 **Antigravity 全局插件**（MCP Server + `/codex` Skill + 全局 Rules + `codex-delegate` 子代理），实现：

- **普通对话 & `/swarm` 全场景通用**：安装为全局插件后，所有工作区、普通会话、子代理以及 `/swarm` 协调者与每个 worker 都能直接调用 Codex。
- **CC Switch 三模式硬门禁（代码级强制，默认 `auto`）**：每次执行 `codex_run` / `codex_resume` / `codex_review` 之前，都会按模式对 [`farion1231/cc-switch`](https://github.com/farion1231/cc-switch) 做严格预检：
  - **`auto`（默认，推荐）**：自动读取 `~/.codex/config.toml` 判断当前路由模式：
    - 若指向本地回环（如 `http://127.0.0.1:15721`）→ 自动走 **`proxy`** 校验；
    - 若指向第三方 HTTP(S) 中转（如 `https://your-relay.example.com`）→ 自动走 **`direct`** 校验（**不再强依赖 `15721` 端口**）；
    - 若仍为官方 OpenAI 默认配置 → 尝试自动拉起 CC Switch（若未运行）并等待配置稳定，仍未配置则清晰阻断并提示。
  - **`proxy`（本地代理接管模式）**：探测本地代理端口（默认 `127.0.0.1:15721`）；不可达时单飞自动拉起 CC Switch 并轮询等待端口就绪；校验 `~/.codex/config.toml` 本地代理接管生效。
  - **`direct`（第三方直连模式）**：校验 CC Switch 桌面进程存活（未运行则单飞自动拉起并等待进程就绪）；确认 `~/.codex/config.toml` 已配置非官方 OpenAI 的第三方 `base_url`；对目标地址做无凭证 HTTP(S) 连通性探测（不发送任何 Key/Token）。
  - 无论哪种模式，多个 `/swarm` worker 同时触发时均通过**单飞防抖（Single-Flight）**保证只拉起一个 CC Switch 实例。
- **专为 `/swarm` 多代理并发优化**：
  - 强制显式传递 `cwd`，每个开启隔离工作区（`share` / `branch`）的 Swarm worker 只让 Codex 修改自己的独立目录，杜绝并发文件冲突；
  - 内置并发信号量队列（默认最大并发 `2`），防止多个 worker 同时召唤 Codex 导致 SQLite 锁竞争或上游 API `429` 限流；
  - 返回并支持复用 `sessionId`（`codex_resume`），方便 `/swarm` 的 `@verifier` 打回修改时让 Codex 带着上下文继续修复；
  - 提供独立 `codex_review` 工具，可在 `/swarm` 中做跨模型 Code Review。
- **Windows / macOS / Linux 零配置开箱即用**：
  - 零外部 npm 依赖，克隆即用，无需 `npm install`；
  - 自动动态查找 `codex` 可执行文件（支持 `PATH`、Windows Store MSIX `OpenAI.Codex` 自动更新路径、npm 全局安装 `codex.cmd`、VS Code 扩展内置二进制等）；
  - 通过 `stdin` 传递 prompt，彻底规避 Windows 命令行长度限制与中文/引号转义问题；
  - 自动注入 `NO_PROXY=127.0.0.1,localhost,::1`，防止 v2rayN / Clash 等系统代理劫持本地回环导致 `502 Bad Gateway`。

---

## 工作原理架构

```mermaid
flowchart TD
    A["Antigravity 普通对话 / /codex"] --> M["agy-codex-bridge MCP Server (stdio)"]
    B["Antigravity /swarm Workers (各自隔离 cwd)"] --> M
    C["codex-delegate 后台子代理"] --> M

    M --> R{"读取 ccs.mode (默认 auto)<br/>解析 ~/.codex/config.toml"}
    R -- "proxy / 回环地址" --> P1["探测本地代理 (如 127.0.0.1:15721)<br/>不可达则单飞拉起 CC Switch<br/>并校验本地代理接管生效"]
    R -- "direct / 第三方地址" --> D1["检查 CC Switch 进程存活<br/>未运行则单飞拉起 CC Switch<br/>校验第三方 provider 并探测连通性"]
    R -- "官方默认且无代理" --> U1["尝试拉起 CC Switch 等待配置稳定<br/>仍未配置则清晰阻断"]

    P1 -- "失败 / 未接管" --> E["阻断并返回明确诊断信息<br/>绝不误调官方接口"]
    D1 -- "未配置 / 不可达" --> E
    U1 --> E

    P1 -- "就绪" --> Q["并发信号量队列 (默认 max=2)<br/>注入 NO_PROXY=127.0.0.1,localhost,::1"]
    D1 -- "就绪" --> Q
    Q --> X["动态定位 codex.exe<br/>执行 codex exec / resume / review (--json)"]
    X --> UP["CC Switch 本地代理 或 第三方 API"]
```

---

## 环境要求

1. **Google Antigravity**（App / CLI / IDE 均可）
2. **Node.js `>= 20`**（无需安装任何 npm 依赖）
3. **OpenAI Codex CLI** 或 **Codex Desktop App**（Windows Store MSIX、VS Code 插件或 `npm i -g @openai/codex` 均可自动识别）
4. **[CC Switch (`farion1231/cc-switch`)](https://github.com/farion1231/cc-switch)** 桌面端：
   - **本地代理接管模式（`proxy`）**：开启本地代理服务（默认 `127.0.0.1:15721`）与 Codex 接管；
   - **直连第三方模式（`direct`）**：在 CC Switch 中启用任意第三方中转 provider（写入 `~/.codex/config.toml`）；
   - **默认 `auto` 模式**：以上两种用法均可自动识别，切换无需改插件配置。

---

## 快速开始

### 1. 克隆项目

```bash
git clone https://github.com/liulihehe/Agy-Codex-Connection.git
cd Agy-Codex-Connection
```

### 2. 安装为 Antigravity 全局插件

使用内置跨平台安装脚本（将插件复制到 `~/.gemini/config/plugins/agy-codex-bridge/`）：

```bash
# 默认安装（mode=auto，自动探测 CC Switch、路由模式和 Codex）
node scripts/install.mjs
```

也可按需写入固定模式或便携版路径（保存到 `~/.gemini/config/codex-bridge.json`）：

```bash
# 强制直连模式（检查 CC Switch 进程 + 第三方 provider + 连通性，不检查 15721）
node scripts/install.mjs --mode direct

# 强制本地代理模式并指定端口
node scripts/install.mjs --mode proxy --port 15721

# 便携版 CC Switch 手动指定路径
node scripts/install.mjs --ccs-exe "D:\Tools\CC-Switch\cc-switch.exe"
```

> 也可以使用 Antigravity CLI 安装：
> ```bash
> agy plugin validate ./
> agy plugin install ./
> ```

### 3. 运行本地诊断（Doctor）

```bash
# 仅检查当前状态（不自动启动 CC Switch）
node scripts/doctor.mjs

# 测试自动启动 CC Switch + 等待就绪
node scripts/doctor.mjs --auto-start
```

看到 `All checks passed!` 即表示 CC Switch、当前模式路由与本地 `codex` 二进制全部就绪。

### 4. 在 Antigravity 中确认启用

1. 打开 Antigravity App → 左侧 **Plugins > Installed**，确认 **Codex Bridge (CC Switch)** 已开启（本地全局插件默认自动启用；若升级了插件文件且 MCP 进程已在运行，在 **MCP Servers** 中点击重启 `agy-codex-bridge_codex` 或重启 Antigravity 即可加载新版本）。
2. 如希望减少工具调用确认弹窗，可在权限设置中放行 `mcp(agy-codex-bridge_codex/*)`（或首次调用时选择 Always Allow）。

---

## 使用方式

### 在普通对话中使用

- **直接自然语言召唤**：
  > “先用 `codex_health` 看看状态，然后让 Codex 在只读模式下分析这个项目的模块依赖关系。”
  > “把 `src/auth/` 的重构任务交给 Codex 来完成，完成后跑单测。”
- **使用 `/codex` 斜杠技能**：
  > `/codex 排查 tests/parser.test.ts 失败的根本原因并修复`
- **后台异步委派（不阻塞当前主对话）**：
  > “用 `codex-delegate` 子代理在后台开一个独立 worktree 让 Codex 实现导出功能，我们这边继续讨论文档。”

### 在 `/swarm` 中使用

得益于全局插件机制，`/swarm` 的协调者与所有 worker 都能原生调用 `codex_*` 工具：

- **多 worker 并行 + Codex 写代码 + 跨模型审查（省 Antigravity 旗舰配额玩法）**：
  ```text
  /swarm 请把任务拆给两个使用 Gemini Hydrogen 模型的 worker（各自开启独立工作副本 share）：
  - @api-worker 调用 codex_run 实现 src/api/ 的校验逻辑；
  - @ui-worker 调用 codex_run 实现 src/ui/ 的表单提示；
  再安排一个 @verifier 调用 codex_review 审查两边改动并运行测试，有问题直接在看板 @ 对应 worker，让它们用 codex_resume 接着修。
  ```
- **核心防冲突保障**：插件内置规则（`rules/AGENTS.md`）要求每个 Swarm worker 始终传入自己当前所在目录作为 `cwd`，配合 MCP Server 内部的单飞拉起与并发队列，多 worker 并行调用 Codex 不会互相踩文件。

---

## 提供的 MCP 工具一览

| 工具名 | 作用 | 主要参数 |
| :--- | :--- | :--- |
| `codex_health` | 检查 CC Switch 模式/进程、代理或第三方 endpoint 连通性、`codex` 路径与并发队列 | `autoStart?`（默认 `false`） |
| `codex_run` | 经 CCS 预检后运行 `codex exec` 完成编码/排错/分析 | `prompt`, `cwd`, `sandbox?`, `model?`, `addDirs?`, `images?`, `ephemeral?`, `timeoutSeconds?` |
| `codex_resume` | 基于 `sessionId` 续接已有 Codex 会话（`codex exec resume`） | `sessionId`, `prompt`, `cwd`, `model?`, `timeoutSeconds?` |
| `codex_review` | 经 CCS 预检后运行 `codex exec review` 做独立代码审查 | `cwd`, `mode?` (`uncommitted`/`base`/`commit`), `baseBranch?`, `commitSha?`, `prompt?`, `model?` |

---

## 配置说明

插件开箱即用，如需自定义配置，可在 **`~/.gemini/config/codex-bridge.json`** 覆盖（参考模板 [codex-bridge.example.json](./codex-bridge.example.json)），修改后无需重启 MCP Server，下一次工具调用会自动热加载：

```json
{
  "ccs": {
    "mode": "auto",
    "host": "127.0.0.1",
    "port": 15721,
    "probePath": "/health",
    "probeTimeoutMs": 2000,
    "directProbeTimeoutMs": 10000,
    "autoStart": true,
    "startTimeoutMs": 25000,
    "pollIntervalMs": 500,
    "configSettleMs": 3000,
    "requireProxyTakeover": true,
    "requireThirdPartyProvider": true,
    "executablePath": "",
    "launchArgs": []
  },
  "codex": {
    "executablePath": "",
    "defaultSandbox": "workspace-write",
    "defaultModel": "",
    "maxConcurrency": 2,
    "timeoutMs": 600000,
    "skipGitRepoCheck": true,
    "extraNoProxy": "127.0.0.1,localhost,::1"
  }
}
```

### 三种模式对比

| 模式 (`ccs.mode`) | 适用场景 | 预检条件 |
| :--- | :--- | :--- |
| **`auto`（默认）** | 不确定或经常在代理/直连间切换 | 读取 `config.toml`：回环地址 → `proxy`；非官方第三方 URL → `direct`；官方默认 → 探测代理或拉起等待配置稳定 |
| **`proxy`** | 强制走 CC Switch 本地代理接管 | `127.0.0.1:<port>` 存活（不可达自动拉起）+ `config.toml` 指向该本地端口（`requireProxyTakeover`） |
| **`direct`** | 由 CC Switch 写入第三方直连 API（不依赖 `15721`） | CC Switch 进程存活（未运行自动拉起）+ `config.toml` 配置非官方第三方 URL（`requireThirdPartyProvider`）+ 无凭证 GET 连通性探测 |

### 支持的环境变量（优先级高于 JSON 配置文件）

| 环境变量 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `CCSWITCH_MODE` | 预检模式：`auto` / `proxy` / `direct` | `auto` |
| `CCSWITCH_EXE_PATH` | CC Switch 可执行文件路径（便携版推荐设置） | 自动探测 |
| `CCSWITCH_HOST` | CC Switch 本地代理监听地址（`proxy` 模式） | `127.0.0.1` |
| `CCSWITCH_PORT` | CC Switch 本地代理端口（`proxy` 模式） | 自动读取 `config.toml`，否则 `15721` |
| `CCSWITCH_DIRECT_PROBE_TIMEOUT_MS` | `direct` 模式探测第三方 URL 的超时（毫秒） | `10000` |
| `CCSWITCH_AUTO_START` | 未就绪时是否自动启动 CC Switch | `true` |
| `CCSWITCH_START_TIMEOUT_MS` | 自动启动后等待就绪的最大毫秒数 | `25000` |
| `CCSWITCH_REQUIRE_PROXY_TAKEOVER` | `proxy` 模式下是否强制要求 `config.toml` 指向本地回环 | `true` |
| `CCSWITCH_REQUIRE_THIRD_PARTY_PROVIDER` | `direct` 模式下是否强制要求 `config.toml` 配置非官方第三方 provider | `true` |
| `CODEX_BIN` | 手动指定 `codex` 可执行文件路径 | 自动探测 |
| `CODEX_HOME` | Codex 配置目录 | `~/.codex` |
| `CODEX_DEFAULT_SANDBOX` | 默认沙箱策略（`read-only` / `workspace-write` / `danger-full-access`） | `workspace-write` |
| `CODEX_DEFAULT_MODEL` | 默认模型覆盖（留空则遵循 `~/.codex/config.toml`） | `""` |
| `CODEX_MAX_CONCURRENCY` | `/swarm` 下同时运行的 Codex 最大进程数 | `2` |
| `CODEX_TIMEOUT_MS` | 单次 Codex 调用超时（毫秒） | `600000` |

---

## 目录结构

```text
Agy-Codex-Connection/
├── plugin.json                   # Antigravity 插件清单
├── mcp_config.json               # 内置 stdio MCP Server 配置（支持 ${PLUGIN_ROOT}）
├── codex-bridge.example.json     # 用户配置文件模板
├── assets/
│   └── logo.svg                  # 插件图标
├── scripts/
│   ├── codex-mcp-server.mjs      # MCP Server 入口（注册 4 个工具与 CCS 硬门禁）
│   ├── doctor.mjs                # 本地环境一键诊断 CLI
│   ├── install.mjs               # 跨平台全局插件安装/配置/卸载脚本
│   └── lib/
│       ├── config.mjs            # 分层配置加载器（默认值 < JSON < 环境变量）
│       ├── ccs-guard.mjs         # CC Switch 三模式预检（auto/proxy/direct）、进程检查与单飞拉起
│       ├── codex-locator.mjs     # 跨平台动态定位 codex 可执行文件
│       ├── codex-runner.mjs      # codex exec/resume/review 执行器、并发队列与 JSONL 解析
│       └── mcp-protocol.mjs      # 零依赖 MCP JSON-RPC 2.0 stdio 协议实现
├── skills/
│   └── codex/SKILL.md            # /codex 技能说明（普通对话与 /swarm 最佳实践）
├── rules/
│   └── AGENTS.md                 # 全局精简规则（引导优先走桥接工具并传递隔离 cwd）
├── agents/
│   └── codex-delegate.md         # 后台异步委派专用子代理
└── test/
    ├── ccs-guard.test.mjs        # 三模式预检、单飞拉起、远端探活与 TOML 解析单测
    ├── codex-runner.test.mjs     # 参数构造、并发队列与 mock codex 执行单测
    └── mcp-server.test.mjs       # stdio JSON-RPC 端到端集成测试
```

---

## 常见问题排查

1. **升级插件后 MCP 行为还是旧版本**
   - `node scripts/install.mjs` 会更新磁盘文件，但已经启动的 MCP stdio 进程需要重启一次（在 Antigravity **Plugins > Installed > MCP Servers** 重启 `agy-codex-bridge_codex`，或重启 Antigravity App）。
2. **提示 `ccs_executable_not_found`**
   - 说明你的 CC Switch 是便携版或装在自定义目录，自动探测未命中。执行以下命令保存路径即可：
     ```bash
     node scripts/install.mjs --ccs-exe "你的路径\cc-switch.exe"
     ```
3. **提示 `proxy_takeover_not_active`**
   - 说明你当前配置了 `mode: "proxy"`，但 `~/.codex/config.toml` 尚未指向本地回环代理端口。可在 CC Switch 中开启 Codex 本地代理接管，或改用默认 `--mode auto` / `--mode direct`。
4. **提示 `direct_provider_not_configured` 或 `ccs_routing_not_configured`**
   - 说明 `~/.codex/config.toml` 目前仍指向官方 OpenAI 默认地址。请打开 CC Switch 为 Codex 启用一个第三方 API provider（直连）或开启本地代理接管。
5. **提示 `direct_endpoint_unreachable`**
   - 说明 `direct` 模式下对 `config.toml` 中的第三方 `base_url` 发起的无凭证 GET 探测超时、DNS/TLS 失败或返回 `502`/`503`/`504` 等网关故障码。请检查网络/代理或在 CC Switch 中切换到可用节点。
6. **本机开了 v2rayN / Clash TUN 模式后报 `502 Bad Gateway`**
   - 本桥接器已自动为 Codex 子进程注入 `NO_PROXY=127.0.0.1,localhost,::1`，但若开启了系统级 TUN 全局代理，仍建议在代理软件的分流/绕过列表中添加 `127.0.0.1` 和 `localhost`。
7. **卸载插件**
   ```bash
   node scripts/install.mjs --uninstall
   ```

---

## 本地开发与测试

项目使用 Node.js 内置测试运行器，零额外依赖：

```bash
# 运行全部单元测试与 MCP stdio 端到端集成测试
node --test test/*.test.mjs
```

---

## License

[MIT](./LICENSE)
