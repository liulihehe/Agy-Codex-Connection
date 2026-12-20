<p align="center">
  <img src="./assets/logo.svg" alt="Agy-Codex-Connection Logo" width="112" height="112" />
</p>

<h1 align="center">Agy-Codex-Connection (<code>agy-codex-bridge</code>)</h1>

<p align="center">
  <strong>在 Google Antigravity 的普通对话与 <code>/swarm</code> 中自由召唤本地 OpenAI Codex CLI</strong><br/>
  内置 <code>farion1231/cc-switch</code> 本地代理硬门禁：自动探活、自动拉起 CC Switch、等待端口与接管就绪后再执行 Codex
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
- **CC Switch 本地代理硬门禁（代码级强制）**：每次执行 `codex_run` / `codex_resume` / `codex_review` 之前，都会先检查 [`farion1231/cc-switch`](https://github.com/farion1231/cc-switch) 本地代理端口（默认 `127.0.0.1:15721`）：
  - 若端口未就绪 -> **自动启动 CC Switch 客户端**，并轮询等待本地代理端口启动完成；
  - 若多个 `/swarm` worker 同时触发 -> **单飞防抖（Single-Flight）**，保证只拉起一个 CC Switch 实例；
  - 校验 `~/.codex/config.toml` 是否确实处于**本地代理接管状态**（`requireProxyTakeover: true`），防止 CC Switch 未开启接管时误走官方 OpenAI 计费或鉴权报错。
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

    M --> G{"CC Switch 预检门禁"}
    G -- "端口不可达 & autoStart=true" --> L["单飞启动 CC Switch 桌面端<br/>轮询等待 127.0.0.1:15721 就绪"]
    L --> T{"校验 ~/.codex/config.toml<br/>本地代理接管是否生效"}
    G -- "端口可达" --> T

    T -- "未接管 / 启动超时" --> E["直接阻断并返回明确诊断信息<br/>绝不误调官方接口"]
    T -- "全部就绪" --> Q["并发信号量队列 (默认 max=2)<br/>注入 NO_PROXY=127.0.0.1,localhost,::1"]
    Q --> X["动态定位 codex.exe<br/>执行 codex exec / resume / review (--json)"]
    X --> P["CC Switch 本地代理 (127.0.0.1:15721)"]
    P --> U["第三方中转 / 自定义 API"]
```

---

## 环境要求

1. **Google Antigravity**（App / CLI / IDE 均可）
2. **Node.js `>= 20`**（无需安装任何 npm 依赖）
3. **OpenAI Codex CLI** 或 **Codex Desktop App**（Windows Store MSIX、VS Code 插件或 `npm i -g @openai/codex` 均可自动识别）
4. **[CC Switch (`farion1231/cc-switch`)](https://github.com/farion1231/cc-switch)** 桌面端，且已为 Codex 开启**本地代理接管**（默认监听 `127.0.0.1:15721`）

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
# 默认安装（自动探测 CC Switch 和 Codex）
node scripts/install.mjs
```

如果你的 CC Switch 是**绿色便携版**或安装在非默认目录，建议在安装时一并写入路径（会保存到 `~/.gemini/config/codex-bridge.json`）：

```bash
# Windows 示例
node scripts/install.mjs --ccs-exe "D:\Tools\CC-Switch\cc-switch.exe" --port 15721

# macOS 示例
node scripts/install.mjs --ccs-exe "/Applications/CC Switch.app"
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

# 测试自动启动 CC Switch + 等待端口与接管就绪
node scripts/doctor.mjs --auto-start
```

看到 `All checks passed!` 即表示 CC Switch 代理、Codex 接管配置与本地 `codex` 二进制全部就绪。

### 4. 在 Antigravity 中确认启用

1. 打开 Antigravity App -> 左侧 **Plugins > Installed**，确认 **Codex Bridge (CC Switch)** 已开启（本地全局插件默认自动启用；若 UI 列表尚未刷新，重启一次 Antigravity 即可）。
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
| `codex_health` | 检查 CC Switch 代理、接管状态、`codex` 路径与并发队列 | `autoStart?`（默认 `false`） |
| `codex_run` | 经 CCS 预检后运行 `codex exec` 完成编码/排错/分析 | `prompt`, `cwd`, `sandbox?`, `model?`, `addDirs?`, `images?`, `ephemeral?`, `timeoutSeconds?` |
| `codex_resume` | 基于 `sessionId` 续接已有 Codex 会话（`codex exec resume`） | `sessionId`, `prompt`, `cwd`, `model?`, `timeoutSeconds?` |
| `codex_review` | 经 CCS 预检后运行 `codex exec review` 做独立代码审查 | `cwd`, `mode?` (`uncommitted`/`base`/`commit`), `baseBranch?`, `commitSha?`, `prompt?`, `model?` |

---

## 配置说明

插件开箱即用，如需自定义配置，可在 **`~/.gemini/config/codex-bridge.json`** 覆盖（参考模板 [codex-bridge.example.json](./codex-bridge.example.json)），修改后无需重启 MCP Server，下一次工具调用会自动热加载：

```json
{
  "ccs": {
    "host": "127.0.0.1",
    "port": 15721,
    "probePath": "/health",
    "probeTimeoutMs": 2000,
    "autoStart": true,
    "startTimeoutMs": 25000,
    "pollIntervalMs": 500,
    "configSettleMs": 3000,
    "requireProxyTakeover": true,
    "executablePath": "D:\\Tools\\CC-Switch\\cc-switch.exe",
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

### 支持的环境变量（优先级高于 JSON 配置文件）

| 环境变量 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `CCSWITCH_EXE_PATH` | CC Switch 可执行文件路径（便携版推荐设置） | 自动探测 |
| `CCSWITCH_HOST` | CC Switch 本地代理监听地址 | `127.0.0.1` |
| `CCSWITCH_PORT` | CC Switch 本地代理端口 | 自动读取 `config.toml`，否则 `15721` |
| `CCSWITCH_AUTO_START` | 代理未就绪时是否自动启动 CC Switch | `true` |
| `CCSWITCH_START_TIMEOUT_MS` | 自动启动后等待端口就绪的最大毫秒数 | `25000` |
| `CCSWITCH_REQUIRE_PROXY_TAKEOVER` | 是否强制要求 `~/.codex/config.toml` 指向本地回环代理 | `true` |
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
│   ├── install.mjs               # 跨平台全局插件安装/卸载/配置脚本
│   └── lib/
│       ├── config.mjs            # 分层配置加载器（默认值 < JSON < 环境变量）
│       ├── ccs-guard.mjs         # CC Switch 探活、单飞自动启动、TOML 接管校验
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
    ├── ccs-guard.test.mjs        # CCS 预检、单飞拉起与 TOML 解析单测
    ├── codex-runner.test.mjs     # 参数构造、并发队列与 mock codex 执行单测
    └── mcp-server.test.mjs       # stdio JSON-RPC 端到端集成测试
```

---

## 常见问题排查

1. **提示 `ccs_executable_not_found`**
   - 说明你的 CC Switch 是便携版或装在自定义目录，自动探测未命中。执行以下命令保存路径即可（无需重启 Antigravity）：
     ```bash
     node scripts/install.mjs --ccs-exe "你的路径\cc-switch.exe"
     ```
2. **提示 `proxy_takeover_not_active`**
   - 说明 CC Switch 虽然启动了，但 `~/.codex/config.toml` 当前仍指向官方 OpenAI 或其他非本地端口。请打开 CC Switch，为 **Codex** 开启**本地代理接管**（Local Proxy Takeover），确保端口与配置一致。
   - 若你确实不想走本地代理接管、而是让 CC Switch 直接写入第三方 HTTPS `base_url`，可配置 `"requireProxyTakeover": false`。
3. **本机开了 v2rayN / Clash TUN 模式后报 `502 Bad Gateway`**
   - 本桥接器已自动为 Codex 子进程注入 `NO_PROXY=127.0.0.1,localhost,::1`，但若开启了系统级 TUN 全局代理，仍建议在代理软件的分流/绕过列表中添加 `127.0.0.1` 和 `localhost`。
4. **卸载插件**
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
