<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/title-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/title-light.svg" />
  <img src="./assets/title-light.svg" alt="agent-history-skills" width="580" />
</picture>

**零常驻开销、零外部依赖的跨 AI Coding Agent 本地历史检索与无缝上下文交接 Skill**

<p align="center">
  <a href="https://github.com/luo0629/agent-history-skills/stargazers"><img src="https://img.shields.io/github/stars/luo0629/agent-history-skills?color=2563eb&logo=github&logoColor=white" alt="GitHub Stars" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js&logoColor=white" alt="Node.js" /></a>
  <a href="#快速安装"><img src="https://img.shields.io/badge/Runtime%20Deps-Zero%20npm%20install-brightgreen" alt="Zero Runtime Deps" /></a>
  <a href="https://agentskills.io/"><img src="https://img.shields.io/badge/Standard-Agent%20Skills-8A2BE2" alt="Agent Skills" /></a>
</p>

**简体中文** · [English](./README.en.md)

<br />

<img src="./assets/demo.gif" alt="agent-history-skills Cross-Agent Handoff Demo" width="100%" />

</div>

---

## 为什么做成 Skill？

当你在同一个项目上交替使用 **Codex CLI**、**Claude Code**、**Cursor**、**Antigravity**、**Gemini CLI**、**OpenCode** 或 **Pi** 时，切工具后只需一句 **“接手我刚才在 Codex 里关于这个项目的工作继续开发”**，即可毫秒级定位会话并现场直读最新纯对话，无缝续写。

相比常驻 MCP Server，**agent-history-skills** 通过 `esbuild` 将全部 15+ 适配器、SQLite FTS5 中英文与代码混合检索引擎、ZST 解压器与脱敏器打包为**单文件零依赖脚本**（`skills/agent-history/scripts/agent-history.mjs`），配合标准 `SKILL.md`：

- **平时零常驻上下文占用**：不需要在每次对话常驻 6 个 MCP 工具 Schema，按需渐进式触发。
- **开箱即用、零 `npm install`**：拉取即可运行，仅依赖本机 Node.js `>= 22.5.0` 内置 `node:sqlite`。
- **内置交接 SOP**：自动排除当前 `agent_id`、按需补读省略轮次，并在改代码前核对 `git status` 与磁盘状态。
- **零正文副本、完全独立**：`~/.agent-history-skill/index.db` 仅存轻量卡片与纯对话 FTS5 索引，读取与交接直接现场直读原始文件，与其他工具完全隔离。

> **更偏好通过独立 MCP Server（带 `readOnlyHint`、不依赖 Shell）接入？** 查看独立项目 **[agent-history-mcp](https://github.com/luo0629/agent-history-mcp)**（数据目录完全隔离，互不依赖）。

---

## 快速安装

> **环境要求**：Node.js `>= 22.5.0`（使用内置 `node:sqlite` 与原生 `Intl.Segmenter`，零 C++ 编译依赖）

### 方式一：`skills` CLI 一键安装（推荐）

```bash
npx skills add luo0629/agent-history-skills
```

### 方式二：Claude Code Plugin / Marketplace 安装

```bash
/plugin marketplace add luo0629/agent-history-skills
/plugin install agent-history@agent-history-marketplace
```

### 方式三：手动复制到本地 Skill 目录

克隆后将 `skills/agent-history` 复制到对应工具目录即可：`~/.agents/skills/agent-history`（通用）、`~/.claude/skills/agent-history`（Claude Code）、`~/.codex/skills/agent-history`（Codex CLI）或 `~/.gemini/antigravity/skills/agent-history`（Antigravity）；也可在 Claude Code 中用 `claude --plugin-dir /path/to/agent-history-skills` 本地加载。

---

## 使用方式

安装后直接在任意 AI Coding Agent 中用自然语言触发：

- **跨工具接手**：`接手我刚才在 Codex 里关于这个项目的工作继续开发` / `Pick up where I left off in Cursor on this repo`
- **全文检索历史**：`搜一下我之前在各个工具里关于 VideoPipeline 重试机制的讨论`
- **按分支/会话精读**：`列出这个项目最近在 Claude Code 和 Pi 里的历史会话，帮我读一下最新一条`
- **体检适配器状态**：`检查一下本机哪些 AI Coding Agent 的历史记录已经可读`

也可以在终端直接调用内置单文件脚本（完整子命令与参数见 [cli-reference.md](./skills/agent-history/references/cli-reference.md)）：

```bash
node skills/agent-history/scripts/agent-history.mjs doctor
node skills/agent-history/scripts/agent-history.mjs handoff "D:/Project/MyApp" --exclude claude
```

---

## 支持的 AI Coding Agent

- **CLI 工具**：Codex CLI · Claude Code · Gemini CLI · Pi · OpenCode · Aider · GitHub Copilot CLI
- **IDE 与桌面端**：Cursor · Antigravity · VS Code Copilot Chat · Cline · Roo Code · Kiro IDE · Augment / Auggie · Windsurf Cascade
- **通用兜底**：Universal Import（支持将任意工具导出的 MD / JSON / JSONL / HTML 放入 `~/.agent-history-skill/imports/` 统一检索）

> 查看各工具的 `agent_id` 与格式解析细节：[支持的 Agent 完整列表](./skills/agent-history/references/supported-agents.md)。

---

## 隐私与安全

默认零配置开箱即用；自定义目录或排除规则见 [configuration.md](./skills/agent-history/references/configuration.md)。

- **原始文件只读**：绝不修改任何工具的原始会话文件；`~/.agent-history-skill/index.db` 随时可删并自动重建。
- **自动密钥脱敏**：返回前自动遮蔽常见 API Key、GitHub Token、Bearer Token、数据库连接串密码及私钥块。
- **凭据黑名单**：严格跳过 `.env`、`auth.json`、`oauth_creds.json` 及数据库认证表。
- **Prompt Injection 隔离**：历史正文统一包裹在 `<historical_session_data ...>` 标签内。

---

## 目录结构与开发

```text
agent-history-skills/
├── skills/agent-history/          # 可直接分发的标准 Skill（SKILL.md + references/ + scripts/agent-history.mjs）
├── src/                           # TypeScript 源码（适配器、索引、直读、CLI）
├── scripts/build-bundle.mjs       # esbuild 单文件构建脚本
├── tests/                         # 单元测试 + 预构建单文件脚本端到端测试
└── .claude-plugin/plugin.json     # Claude Code 插件清单
```

```bash
npm install && npm run typecheck && npm run build && npm test
```

---

## Star 趋势

<p align="center">
  <a href="https://www.star-history.com/#luo0629/agent-history-skills&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=luo0629/agent-history-skills&type=Date&theme=dark" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=luo0629/agent-history-skills&type=Date" />
      <img src="https://api.star-history.com/svg?repos=luo0629/agent-history-skills&type=Date" alt="Star History Chart" width="100%" />
    </picture>
  </a>
</p>

## 社区与致谢

本项目感谢 **[LINUX DO](https://linux.do/)** 社区的开源分享氛围与佬友们的反馈支持！

## License

本项目基于 [MIT License](./LICENSE) 开源。

---

<p align="center">
  如果这个 Skill 帮你在多个 AI Coding Agent 之间顺畅接力、省下了反复复述上下文的时间，制作不易，欢迎顺手点个 ⭐ <strong>Star</strong> 支持一下～你的支持是持续适配更多工具与维护更新的最大动力！
</p>
