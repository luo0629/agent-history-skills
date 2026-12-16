<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/title-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/title-light.svg" />
  <img src="./assets/title-light.svg" alt="agent-history-skills" width="580" />
</picture>

**Zero-overhead, zero-runtime-dependency Agent Skill for cross-AI Coding Agent session search and seamless context handoff**

<p align="center">
  <a href="https://github.com/luo0629/agent-history-skills/stargazers"><img src="https://img.shields.io/github/stars/luo0629/agent-history-skills?color=2563eb&logo=github&logoColor=white" alt="GitHub Stars" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js&logoColor=white" alt="Node.js" /></a>
  <a href="#installation"><img src="https://img.shields.io/badge/Runtime%20Deps-Zero%20npm%20install-brightgreen" alt="Zero Runtime Deps" /></a>
  <a href="https://agentskills.io/"><img src="https://img.shields.io/badge/Standard-Agent%20Skills-8A2BE2" alt="Agent Skills" /></a>
</p>

[简体中文](./README.md) · **English**

<br />

<img src="./assets/demo.gif" alt="agent-history-skills Cross-Agent Handoff Demo" width="100%" />

</div>

---

## Why an Agent Skill?

When switching between **Codex CLI**, **Claude Code**, **Cursor**, **Antigravity**, **Gemini CLI**, **OpenCode**, or **Pi** on the same repository, just say **"Pick up where I left off in Codex on this project"** to locate sessions in milliseconds, stream fresh pure dialog live from original files, and keep building seamlessly.

Instead of keeping 6 MCP tool schemas loaded in every turn, **agent-history-skills** bundles all 15+ adapters, B-Tree Cursor reader, ZST decompressor, Chinese/English/code FTS5 search, and secret redactor into **one zero-dependency ESM script** (`skills/agent-history/scripts/agent-history.mjs`) paired with a progressive-disclosure `SKILL.md`:

- **Minimal always-on context**: Only skill metadata stays in context until you ask for handoff or history search.
- **Zero `npm install` for end users**: Runs immediately on any machine with Node.js `>= 22.5.0` (built-in `node:sqlite`).
- **Built-in handoff SOP**: Automatically excludes the active `agent_id`, paginates omitted turns on demand, and checks `git status` before editing code.
- **Zero body copies & fully isolated**: `~/.agent-history-skill/index.db` stores only lightweight catalog cards and pure-dialog FTS5 indexes, completely isolated from other tools.

> **Prefer a standalone MCP Server (with `readOnlyHint` annotations and no shell requirement)?** Check out **[agent-history-mcp](https://github.com/luo0629/agent-history-mcp)** (fully independent with isolated storage).

---

## Installation

> **Prerequisite**: Node.js `>= 22.5.0` (built-in `node:sqlite` & native `Intl.Segmenter` — zero native C++ build tools required).

### Option 1: Install with `skills` CLI (Recommended)

```bash
npx skills add luo0629/agent-history-skills
```

### Option 2: Install via Claude Code Plugin Marketplace

```bash
/plugin marketplace add luo0629/agent-history-skills
/plugin install agent-history@agent-history-marketplace
```

### Option 3: Copy Manually or Load Locally

Copy `skills/agent-history` into `~/.agents/skills/agent-history` (shared), `~/.claude/skills/agent-history` (Claude Code), `~/.codex/skills/agent-history` (Codex CLI), or `~/.gemini/antigravity/skills/agent-history` (Antigravity) — or load directly in Claude Code via `claude --plugin-dir /path/to/agent-history-skills`.

---

## Usage

Once installed, trigger naturally in any AI Coding Agent:

- **Cross-agent handoff**: *"Pick up where I left off in Codex on this project"*
- **Full-text search**: *"Search my previous sessions across tools for VideoPipeline retry logic"*
- **Session & branch reading**: *"List recent Claude Code and Pi sessions for this repo and read the latest one"*
- **Adapter health check**: *"Check which local AI coding agents have readable history"*

Or invoke the bundled script directly from your terminal (full subcommands in [cli-reference.md](./skills/agent-history/references/cli-reference.md)):

```bash
node skills/agent-history/scripts/agent-history.mjs doctor
node skills/agent-history/scripts/agent-history.mjs handoff "/path/to/MyApp" --exclude claude
```

---

## Supported AI Coding Agents

- **CLI Agents**: Codex CLI · Claude Code · Gemini CLI · Pi · OpenCode · Aider · GitHub Copilot CLI
- **IDE & Desktop**: Cursor · Antigravity · VS Code Copilot Chat · Cline · Roo Code · Kiro IDE · Augment / Auggie · Windsurf Cascade
- **Universal Fallback**: Universal Import (drop MD / JSON / JSONL / HTML exports into `~/.agent-history-skill/imports/`)

> See exact `agent_id`s and parser details in [supported-agents.md](./skills/agent-history/references/supported-agents.md).

---

## Privacy & Security

Zero-config out of the box; customize directories or exclusions in [configuration.md](./skills/agent-history/references/configuration.md).

- **Read-only sources**: Never modifies original agent files; `~/.agent-history-skill/index.db` is lightweight and rebuildable anytime.
- **Secret redaction**: Automatically masks API keys, GitHub/Bearer tokens, database passwords, and private key blocks.
- **Credential blacklist**: Strictly skips `.env`, `auth.json`, `oauth_creds.json`, and auth database tables.
- **Prompt injection isolation**: Wraps untrusted historical text in `<historical_session_data ...>` tags.

---

## Development & Verification

```bash
npm install && npm run typecheck && npm run build && npm test
```

---

## Star History

<p align="center">
  <a href="https://www.star-history.com/#luo0629/agent-history-skills&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=luo0629/agent-history-skills&type=Date&theme=dark" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=luo0629/agent-history-skills&type=Date" />
      <img src="https://api.star-history.com/svg?repos=luo0629/agent-history-skills&type=Date" alt="Star History Chart" width="100%" />
    </picture>
  </a>
</p>

## Community & Acknowledgments

Special thanks to the **[LINUX DO](https://linux.do/)** community for its open-source spirit, feedback, and support.

## License

Released under the [MIT License](./LICENSE).

---

<p align="center">
  Building and maintaining adapters for 15+ fast-moving AI coding tools takes real effort — if this skill saves you time, please consider giving it a ⭐ <strong>Star</strong>! It means a lot and keeps updates coming.
</p>
