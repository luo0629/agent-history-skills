<div align="center">

# agent-history-skills

**零常驻开销、零外部依赖的跨 AI Coding Agent 本地历史检索与无缝上下文交接 Skill**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Runtime Deps](https://img.shields.io/badge/Runtime%20Deps-Zero%20npm%20install-brightgreen)](#核心特性)
[![Agent Skills](https://img.shields.io/badge/Standard-Agent%20Skills-8A2BE2)](https://agentskills.io/)

**简体中文** · [English](./README.en.md)

<br />

<img src="./assets/demo.gif" alt="agent-history-skills Cross-Agent Handoff Demo" width="100%" />

</div>

---

## 为什么做成 Skill？

当你同时在 **Codex CLI**、**Claude Code**、**Cursor**、**Antigravity**、**Gemini CLI**、**OpenCode**、**Pi** 等多个 AI Coding Agent 之间切换开发同一个项目时，希望随时说一句：

> **“接手我刚才在 Codex 里关于这个项目的工作继续开发”**

相比常驻 MCP Server，**agent-history-skills** 把整套跨工具解析与检索引擎打包成了**单文件、零外部依赖的可执行脚本**（`skills/agent-history/scripts/agent-history.mjs`），配合符合 Agent Skills 规范的 `SKILL.md`：

- **平时零常驻上下文占用**：不需要在每次对话里常驻 6 个 MCP 工具 Schema，按需渐进式触发。
- **开箱即用、零 `npm install`**：拉取 Skill 即可直接运行（仅需本机 Node.js `>= 22.5.0`，内置 `node:sqlite`）。
- **内置交接 SOP**：`SKILL.md` 指导 Agent 自动识别自身 `agent_id` 排除当前工具、补读省略的中间轮次，并在动手改代码前先核对 `git status` 与当前磁盘文件状态。
- **完全独立、数据隔离**：不依赖任何 MCP Server；首次查询自动在 `~/.agent-history-skill/` 下初始化独立索引与配置，与其他工具完全隔离、互不干扰。

---

## 快速安装

> **环境要求**：Node.js `>= 22.5.0`（使用内置 `node:sqlite`，零 C++ 编译依赖、零外部数据库）

### 方式一：通过 `skills` CLI 一键安装（推荐，支持 Claude Code / Codex / Cursor / Antigravity / OpenCode 等）

```bash
npx skills add luo0629/agent-history-skills
```

### 方式二：手动复制到本地 Skill 目录

克隆本仓库后，将 `skills/agent-history` 文件夹复制到对应工具的 skills 目录即可：

- **通用全局目录（`.agents`）**：`~/.agents/skills/agent-history`
- **Claude Code**：`~/.claude/skills/agent-history`（或项目内 `.claude/skills/agent-history`）
- **Codex CLI**：`~/.codex/skills/agent-history`
- **Antigravity**：`~/.gemini/antigravity/skills/agent-history`

### 方式三：作为 Claude Code Plugin / Marketplace 安装

在 Claude Code 内直接添加本仓库为 Marketplace 并安装：

```bash
/plugin marketplace add luo0629/agent-history-skills
/plugin install agent-history@agent-history-marketplace
```

或本地目录直接加载：

```bash
claude --plugin-dir /path/to/agent-history-skills
```

---

## 使用方式

安装完成后，直接在任意 AI Coding Agent 中用自然语言触发即可：

- **跨工具接手**：`接手我刚才在 Codex 里关于这个项目的工作继续开发` / `Pick up where I left off in Cursor on this repo`
- **全文检索历史**：`搜一下我之前在各个工具里关于 VideoPipeline 重试机制的讨论`
- **按分支/会话精读**：`列出这个项目最近在 Claude Code 和 Pi 里的历史会话，帮我读一下最新一条`
- **体检适配器状态**：`检查一下本机哪些 AI Coding Agent 的历史记录已经可读`

也可以在终端直接调用内置脚本进行诊断或检索：

```bash
node skills/agent-history/scripts/agent-history.mjs doctor
node skills/agent-history/scripts/agent-history.mjs projects
node skills/agent-history/scripts/agent-history.mjs handoff "D:/Project/MyApp" --exclude claude
node skills/agent-history/scripts/agent-history.mjs search "VideoPipeline" --json
node skills/agent-history/scripts/agent-history.mjs sessions --project "D:/Project/MyApp"
node skills/agent-history/scripts/agent-history.mjs read "codex:session-id" --offset 0 --limit 30
```

---

## 核心特性

- **单文件自包含引擎**：通过 `esbuild` 将全部 15+ 适配器、SQLite FTS5 索引器、ZST 解压器与脱敏器打包为一个无外部依赖的 ESM 脚本，免安装、冷启动极快。
- **零正文副本、不存 `tool_result`**：`~/.agent-history-skill/index.db` 仅记录轻量项目标签卡片与纯对话 FTS5 倒排索引；交接与精读均直接从原始会话文件**现场直读**最新纯 `user`/`assistant` 对话。
- **中英文 + 代码标识符混合检索**：基于 Node 原生 `Intl.Segmenter("zh-CN")` 分词 + 驼峰/下划线切分 + BM25 与时间衰减排序。
- **隐私与安全优先**：100% 本地离线只读原始文件、自动脱敏常见 API Key/Token/私钥、严格跳过 `.env`/`auth.json` 与认证表，并用 `<historical_session_data>` 隔离不可信历史文本。

---

## 支持的 AI Coding Agent（15+）

- **CLI 工具**：Codex CLI (`codex`)、Claude Code (`claude`)、Gemini CLI (`gemini`)、Pi (`pi`)、OpenCode (`opencode`)、Aider (`aider`)、GitHub Copilot CLI (`copilot_cli`)
- **IDE / 桌面工具**：Cursor (`cursor`)、Antigravity (`antigravity`)、VS Code Copilot Chat (`vscode_copilot`)、Cline (`cline`)、Roo Code (`roo_code`)、Kiro IDE (`kiro`)、Augment (`augment`)、Windsurf Cascade (`windsurf`)
- **通用导入兜底**：Universal Import (`universal_import`，支持 MD / JSON / JSONL / HTML)

详细格式说明见 [supported-agents.md](./skills/agent-history/references/supported-agents.md)，完整命令参数见 [cli-reference.md](./skills/agent-history/references/cli-reference.md)。

---

## 目录结构

```text
agent-history-skills/
├── skills/agent-history/          # 可直接分发的标准 Skill 目录
│   ├── SKILL.md                   # 触发条件、核心交接 SOP 与命令指引
│   ├── references/                # 渐进式加载的参考文档
│   │   ├── cli-reference.md
│   │   ├── supported-agents.md
│   │   └── configuration.md
│   └── scripts/
│       └── agent-history.mjs      # 预构建单文件零依赖执行引擎
├── src/                           # TypeScript 源码（适配器、索引、直读、CLI）
├── scripts/build-bundle.mjs       # esbuild 单文件构建脚本
├── tests/                         # 单元测试 + 真实单文件脚本端到端测试
└── .claude-plugin/plugin.json     # Claude Code 插件清单
```

---

## 本地开发与验证

```bash
npm install
npm run typecheck   # TypeScript 严格类型检查
npm run build       # 构建单文件 skills/agent-history/scripts/agent-history.mjs
npm test            # 运行单元测试与预构建单文件脚本的真实端到端测试
```

## 相关项目

- 如果你更偏好通过独立 MCP Server（带 `readOnlyHint` 声明、不依赖 Shell 工具）接入客户端，可另行了解独立项目 [agent-history-mcp](https://github.com/luo0629/agent-history-mcp)（两者数据目录完全隔离，互不依赖）。

## 社区与致谢

本项目感谢 **[LINUX DO](https://linux.do/)** 社区的开源分享氛围与佬友们的反馈支持！

## License

本项目基于 [MIT License](./LICENSE) 开源。

---

<p align="center">
  如果这个 Skill 帮你在多个 AI Coding Agent 之间顺畅接力、省下了反复复述上下文的时间，制作不易，欢迎顺手点个 ⭐ <strong>Star</strong> 支持一下～你的支持是持续适配更多工具与维护更新的最大动力！
</p>
