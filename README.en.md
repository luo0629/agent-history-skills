<div align="center">

# agent-history-skills

**Zero-overhead, zero-runtime-dependency Agent Skill for cross-AI Coding Agent session search and seamless context handoff**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Runtime Deps](https://img.shields.io/badge/Runtime%20Deps-Zero%20npm%20install-brightgreen)](#key-features)
[![Agent Skills](https://img.shields.io/badge/Standard-Agent%20Skills-8A2BE2)](https://agentskills.io/)

[简体中文](./README.md) · **English**

<br />

<img src="./assets/demo.gif" alt="agent-history-skills Cross-Agent Handoff Demo" width="100%" />

</div>

---

## Why an Agent Skill?

When switching between **Codex CLI**, **Claude Code**, **Cursor**, **Antigravity**, **Gemini CLI**, **OpenCode**, **Pi**, and other AI Coding Agents on the same repository, you want to simply say:

> **"Pick up where I left off in Codex on this project."**

Instead of keeping 6 MCP tool schemas permanently loaded in every conversation, **agent-history-skills** bundles the entire local parsing and search engine into a **single zero-dependency script** (`skills/agent-history/scripts/agent-history.mjs`) paired with a lean, progressive-disclosure `SKILL.md`:

- **Minimal always-on context**: Only the skill metadata stays in context until you actually ask for handoff or history search.
- **Zero `npm install` for end users**: Install the skill and run immediately on any machine with Node.js `>= 22.5.0` (built-in `node:sqlite`).
- **Built-in handoff SOP**: `SKILL.md` guides the agent to exclude its own `agent_id`, paginate missing middle turns when needed, and verify `git status`/disk state before editing code.
- **100% standalone & isolated**: Requires no MCP server; initializes and maintains its own isolated index and config under `~/.agent-history-skill/` automatically on first run.

---

## Installation

> **Prerequisite**: Node.js `>= 22.5.0` (uses built-in `node:sqlite`; zero native C++ build tools required).

### Option 1: Install with `skills` CLI (Recommended)

```bash
npx skills add luo0629/agent-history-skills
```

### Option 2: Copy the Skill Folder Manually

Copy `skills/agent-history` into your agent's skills directory:

- **Shared agent skills**: `~/.agents/skills/agent-history`
- **Claude Code**: `~/.claude/skills/agent-history` (or `.claude/skills/agent-history`)
- **Codex CLI**: `~/.codex/skills/agent-history`
- **Antigravity**: `~/.gemini/antigravity/skills/agent-history`

### Option 3: Install via Claude Code Plugin Marketplace

Add this repository as a marketplace inside Claude Code and install the plugin:

```bash
/plugin marketplace add luo0629/agent-history-skills
/plugin install agent-history@agent-history-marketplace
```

Or load from a local clone:

```bash
claude --plugin-dir /path/to/agent-history-skills
```

---

## Key Features

- **Single-file self-contained engine**: All 15+ adapters, B-Tree Cursor `state.vscdb` reader, ZST decompressor, FTS5 indexer, and secret redactor bundled via `esbuild` into one auditable ESM file.
- **Zero body copies, zero `tool_result` noise**: `~/.agent-history-skill/index.db` stores lightweight session catalog cards and pure-dialog FTS5 indexes; `handoff` and `read` stream fresh `user`/`assistant` turns live from original files.
- **Hybrid Chinese / English + Code Identifier Search**: Native `Intl.Segmenter("zh-CN")` segmentation + camelCase/snake_case splitting + SQLite FTS5 BM25 & recency ranking.
- **Privacy & Security First**: 100% local offline read-only access, automatic secret/token redaction, credential file blacklists, and `<historical_session_data>` prompt-injection isolation.

---

## Supported AI Coding Agents (15+)

- **CLI**: Codex CLI (`codex`), Claude Code (`claude`), Gemini CLI (`gemini`), Pi (`pi`), OpenCode (`opencode`), Aider (`aider`), GitHub Copilot CLI (`copilot_cli`)
- **IDE & Desktop**: Cursor (`cursor`), Antigravity (`antigravity`), VS Code Copilot Chat (`vscode_copilot`), Cline (`cline`), Roo Code (`roo_code`), Kiro IDE (`kiro`), Augment (`augment`), Windsurf Cascade (`windsurf`)
- **Fallback**: Universal Import (`universal_import` for MD / JSON / JSONL / HTML exports)

See [supported-agents.md](./skills/agent-history/references/supported-agents.md) and [cli-reference.md](./skills/agent-history/references/cli-reference.md) for full details.

---

## Development & Verification

```bash
npm install
npm run typecheck   # Strict TypeScript check
npm run build       # Build skills/agent-history/scripts/agent-history.mjs
npm test            # Run unit tests + end-to-end tests against the bundled script
```

## Related Project

- Prefer a standalone MCP Server (with `readOnlyHint` annotations and no shell requirement)? See [agent-history-mcp](https://github.com/luo0629/agent-history-mcp) (fully independent with isolated storage).

## Community & Acknowledgments

Special thanks to the **[LINUX DO](https://linux.do/)** community for its open-source spirit, feedback, and support.

## License

Released under the [MIT License](./LICENSE).

---

<p align="center">
  Building and maintaining adapters for 15+ fast-moving AI coding tools takes real effort — if this skill saves you time, please consider giving it a ⭐ <strong>Star</strong>! It means a lot and keeps updates coming.
</p>
