# Persistent Mode (`persistent-mode`)

为 **Google Antigravity** 与 **VS Code** 打造的本地「`∞` Persistent 持续执行模式」完整工具链，让 AI 助手能够按清单持续推进复杂任务、自动验收、防止中途停工或陷入死循环。

仓库包含三大组件（均基于纯 Node.js 标准库，**零第三方运行时依赖**）：
- **Antigravity 全局原生插件**（仓库根目录直接兼容 Antigravity 插件结构）：暖橙主题右侧边栏实时控制面板（官方 `sidecar_sdk`）+ 全局 `Stop` Hook 自动验收拦截器 + 全局行为规范；
- **单工作区独立模板**（`workspace-template/.agents/`）：可直接复制到任意项目根目录的 `.mjs` 命令行开关、只读冲突检测与本地 `Stop` Hook；
- **VS Code 底部状态栏开关扩展**（`vscode-extension/`）：纯 JS 零依赖扩展源码及预构建 `.vsix` 安装包。

---

## 核心特性

- **唯一数据源，多端实时同步**：所有组件统一读写工作区 `.agents/persistent/state.json`，无论在侧边栏面板、命令行还是 VS Code 状态栏切换，状态实时双向同步。
- **按当前对话严格隔离的多清单看板**：
  - 每个对话的每次任务在 `.agents/persistent/progress/` 下生成独立 Markdown 清单（记录 `conversation_id`、创建时间、作者原始提问与 `- [ ]` 任务列表）；
  - 侧边栏通过 `window.sidecar.conversationId` 严格过滤，**仅展示当前对话的进度清单**（新建未发消息的对话默认空态，绝不泄露其他会话记录）；
  - 同对话内多轮任务按最新优先排列，**最新一份默认展开、较早清单默认折叠**。
- **双验收与防死循环熔断**：
  - 自动检查当前对话最新清单是否仍有未勾选的 `- [ ]` 任务；
  - 支持可选配置 `verify_cmd`（20 秒超时保护），自动检查验收命令退出码是否为 `0`；
  - 全部验收通过后自动将 `enabled` 复位为 `false`（完工归零）；连续续跑达到 `max_retries` 上限时自动熔断归零。
- **轻量、只读、非阻塞的 Stop Hook 冲突检测**：
  - 仅在切换为 `ON` 的瞬间检测一次（CLI `toggle.mjs on`、VS Code 扩展点击开启、侧边栏面板点击开启），绝不修改其他插件配置、绝不阻断开启，也不给 `stop_guard.mjs` 或状态轮询带来磁盘扫描开销；
  - 精准识别 Antigravity 命名 Hook 与 `agy-cmd`（v2.x）的 `autoRetryMode` / `autoRetryMax` / `autoRetryScope` 状态，仅在真正存在互相抢拦截风险时给出提示。
- **四层 Subagent（子 Agent）隔离防护**：
  1. 显式子 Agent / Swarm Worker 字段与环境变量识别；
  2. 基于 `transcriptPath` 特征识别真实子 Agent 与 Swarm Worker；
  3. `state.json` 绑定主对话 `conversation_id`；
  4. 主对话等待后台任务或子 Agent 运行中（`fullyIdle === false`）时放行挂起等待，不误关开关、不误扣重试次数。
- **零外部依赖，跨平台兼容**：纯 Node.js（推荐 Node.js 20+）+ Antigravity 内置 `sidecar_sdk`，原生兼容 Windows UTF-8 中文路径及 macOS / Linux。

---

## 安装与使用

### 方式一：安装为 Antigravity 全局原生插件（推荐，全工作区通用）

任选以下任意一种方式安装：

1. **通过 AGY Market 一键通过链接安装（最简单）**：
   - 在 Antigravity 右侧边栏打开 **AGY Market**，点击顶栏 **「链接添加」**，粘贴本仓库地址：
     ```text
     https://github.com/Windfall339/persistent-mode
     ```
   - 或在终端中运行：
     ```bash
     npx --yes github:azwosile/agy-market add https://github.com/Windfall339/persistent-mode
     ```
2. **手动克隆安装**：
   - **Windows (PowerShell)**：
     ```powershell
     git clone https://github.com/Windfall339/persistent-mode.git "$env:USERPROFILE\.gemini\config\plugins\persistent-mode"
     ```
   - **macOS / Linux**：
     ```bash
     git clone https://github.com/Windfall339/persistent-mode.git ~/.gemini/config/plugins/persistent-mode
     ```
3. **下载 Release 压缩包安装**：
   - 前往本仓库右侧 **[Releases](https://github.com/Windfall339/persistent-mode/releases)** 下载 `persistent-mode-agy-plugin-v0.1.0.zip`，将包内文件解压到上述全局插件目录即可。

**打开方式**：
- 点击 Antigravity 右侧边栏顶部 **`+` → `Plugins` → `∞ Persistent Mode`**；
- 若首次安装未立即显示，可打开插件管理页确认已启用，或重启一次 Antigravity 刷新 UI 缓存。

---

### 方式二：仅在单个项目工作区部署（`.agents/` 模板）

将本仓库中的 `workspace-template/.agents/` 复制并合并到你的目标项目根目录（或从 Releases 下载 `persistent-mode-toolkit-v0.1.0.zip`），然后通过命令行或直接对 AI 说「开启持续模式」使用：

```bash
# 开启持续模式（可自定义最大续跑次数与验收命令）
node .agents/persistent/toggle.mjs on --max 5 --cmd "npm test"

# 查看当前状态
node .agents/persistent/toggle.mjs status

# 关闭持续模式
node .agents/persistent/toggle.mjs off
```

> 若同时安装了全局原生插件与本地 `.agents/hooks.json`，全局 `scripts/stop_guard.mjs` 会自动检测并让权给本地 Hook，不会重复拦截。

---

### 方式三：安装 VS Code 底部状态栏开关扩展

从本仓库 `vscode-extension/` 或 **[Releases](https://github.com/Windfall339/persistent-mode/releases)** 获取 `persistent-toggle-0.1.0.vsix`，任选一种方式安装：

- **图形界面**：打开扩展面板（`Ctrl+Shift+X`）→ 右上角 **`...`** → **Install from VSIX...** → 选择 `persistent-toggle-0.1.0.vsix`。
- **命令行**：
  ```bash
  code --install-extension vscode-extension/persistent-toggle-0.1.0.vsix
  ```

安装后左下角状态栏将显示 `∞ Persistent: OFF / ON`，点击即可一键切换；按 `Ctrl+Shift+P` 运行 **`Persistent Mode: Configure Options`** 可快捷修改 `max_retries` 与 `verify_cmd`。

---

## 仓库目录结构

```text
.
├── plugin.json                         # Antigravity 原生插件清单（必须位于仓库根目录）
├── logo.svg                            # ∞ 矢量图标
├── hooks.json                          # Antigravity 全局 Stop Hook 注册
├── rules/
│   └── AGENTS.md                       # Antigravity 全局持续执行规范
├── scripts/
│   └── stop_guard.mjs                  # 全局 Stop Hook 拦截器（自动避让本地 .agents/hooks.json）
├── sidecars/
│   └── panel/
│       ├── sidecar.json                # 右侧边栏 AUX_PANE 入口声明
│       ├── package.json
│       ├── hook_conflict.mjs           # 轻量只读 Stop Hook 冲突检测模块
│       ├── lib.mjs                     # state.json / 按对话隔离清单的读写与校验
│       ├── main.mjs                    # 基于官方 sidecar_sdk 的 127.0.0.1 本地后端
│       └── index.html                  # 主题自适应侧边栏控制面板（对话隔离 + 多轮手风琴 + 冲突提示）
├── workspace-template/
│   └── .agents/                        # 可直接复制到任意项目的干净工作区模板
│       ├── hooks.json
│       ├── rules/persistent-mode.md
│       └── persistent/
│           ├── state.json
│           ├── toggle.mjs
│           ├── stop_guard.mjs
│           └── hook_conflict.mjs
├── vscode-extension/                   # VS Code 底部状态栏开关扩展（纯 JS 零依赖）
│   ├── package.json
│   ├── extension.js
│   ├── hook_conflict.js
│   └── persistent-toggle-0.1.0.vsix
├── .gitignore
├── LICENSE
└── README.md
```

---

## 运行环境要求

- **Node.js**（推荐 v20+，确保 `node` 已加入系统环境变量 `PATH`）
- **Google Antigravity**（使用原生侧边栏面板与全局 Stop Hook 时）
- **VS Code 1.80+**（可选，仅使用状态栏开关扩展时需要）

---

## License

[MIT](./LICENSE)
