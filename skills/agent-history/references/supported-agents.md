# Supported AI Coding Agents & Adapter Details

## Shared IDE / desktop and CLI histories

| Tool | `agent_id` | Storage and behavior |
| :--- | :--- | :--- |
| **Qoder** (Global and China) | `qoder` | Scans `~/.qoder/projects/` and `~/.qoder-cn/projects/`. Reads `<project>/transcript/<id>.jsonl` (IDE) and `<project>/<id>.jsonl` (CLI). Follows the active leaf for branched logs. Skips subagents, summaries and tool results. |
| **DeepSeek Harness** (CLI and Desktop) | `deepseek_harness` | Reads `~/.dsh/sessions/<project>/<id>/session.vN.jsonl[.zstd]`, including multi-frame Zstandard logs. Only the highest generation per session is considered; v3 and v4 are supported. |

Use the full `id` returned by `sessions` for `read` (e.g. `qoder:cn:ide:abc`), not just the native ID. This distinguishes Qoder sessions that share an ID across editions and clients. Qoder reads the current path, not arbitrary discarded branches.

DSH SQLite storage and unknown log generations are reported by `doctor`, not decoded. If both SQLite and old log files exist, the indexed history may predate migration. See [configuration](./configuration.md) for custom roots.

## CLI Agents

| Tool | `agent_id` | Storage Archetype & Notes |
| :--- | :--- | :--- |
| **Codex CLI** | `codex` | JSONL stream under `~/.codex/sessions/`; transparently decompresses `.jsonl.zst` and `.gz` archives and extracts `cwd`. |
| **Claude Code** | `claude` | JSONL under `~/.claude/projects/`; parses main sessions and `subagents`, preserving parent/child tree metadata and encoded project directories. |
| **Gemini CLI** | `gemini` | JSON / JSONL transcripts under `~/.gemini/tmp/`, compatible with `logs.json` and `projects.json` mappings. |
| **Pi** | `pi` | Tree-structured DAG sessions with `branch_summary`; supports `--branch <branch_id>` in `read`. |
| **OpenCode** | `opencode` | Read-only whitelist query against local SQLite tables; strictly excludes auth/credential tables. |
| **Aider** | `aider` | Markdown chat logs (`.aider.chat.history.md`) discovered in known project root directories. |
| **GitHub Copilot CLI** | `copilot_cli` | Parses `workspace.yaml` and `events.jsonl` event streams. |

## IDE & Desktop Agents

| Tool | `agent_id` | Storage Archetype & Notes |
| :--- | :--- | :--- |
| **Cursor** | `cursor` | Read-only B-Tree primary-key range query on `state.vscdb` (avoids full-table `LIKE` scans on GB-scale databases) with `O(1)` live single-session reads. |
| **Antigravity** | `antigravity` | Reads compact `transcript.jsonl` files under `~/.gemini/antigravity/brain/<id>/.system_generated/logs/`. |
| **VS Code Copilot Chat** | `vscode_copilot` | Supports both modern JSONL and legacy JSON chat sessions; resolves project roots via `workspace.json`. |
| **Cline** | `cline` | Multi-host task history across VS Code, Cursor, and Windsurf globalStorage directories. |
| **Roo Code** | `roo_code` | Multi-host task history across VS Code, Cursor, and Windsurf globalStorage directories. |
| **Kiro IDE** | `kiro` | Dual parser chain supporting 1.x `messages.jsonl` and legacy execution JSON formats. |
| **Augment / Auggie** | `augment` | Discovers local `sessions/` JSON / JSONL transcripts and exported history files. |
| **Windsurf Cascade** | `windsurf` | Native `.pb` files are AES-256-GCM encrypted and cannot be decrypted directly; adapter reports status honestly and indexes Markdown exports placed in its directory or `universal_import`. |

## Universal Import Fallback

| Tool | `agent_id` | Storage Archetype & Notes |
| :--- | :--- | :--- |
| **Universal Import** | `universal_import` | Drop exported `.md`, `.json`, `.jsonl`, or `.html` transcripts into `~/.agent-history-skill/imports` (configurable) for unified search and handoff. |

## Troubleshooting Common Adapter States

Run `node "<SCRIPT>" status --refresh` and inspect `adapter_status`:

- `healthy` — Data found, readable, and indexed.
- `partial` — Some sessions readable, others skipped or partially parsed (inspect `diagnostics`).
- `not_found` — Tool data root was not found on this machine.
- `unsupported_version` — Tool format version is not supported by the current parser.
- `encrypted_use_import` — Expected for Windsurf native `.pb` files; export sessions as Markdown into `~/.agent-history-skill/imports` to include them.
- `error` — Adapter encountered an error reading local data (inspect `diagnostics`).
- `pendingFiles > 0` in sync summary — Large initial history hit the 6-second interactive budget; run `node "<SCRIPT>" sync --full` once to index remaining older files.
- **Project path mismatch** — If `handoff "<path>"` returns zero sessions even though sessions exist, run `node "<SCRIPT>" projects --json` to verify the canonical root path (for example, symlinked folders, worktrees, or subdirectory paths).
