# CLI Reference

All commands are executed through the bundled single-file engine:

```bash
node "<SCRIPT>" <subcommand> [arguments] [options]
```

Both `--flag value` and `--flag=value` forms are supported. Logs are written exclusively to `stderr`; structured results are written to `stdout`.

---

## `handoff`

Assemble a compact, character-budgeted handoff context pack from the most recent sessions of a project across other AI Coding Agents. Pure `user`/`assistant` dialog is read live from original files (skipping verbose `tool_result` blocks).

```bash
node "<SCRIPT>" handoff [project_path] [options]
```

| Argument / Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `project_path` | positional | `process.cwd()` | Absolute path to the project directory (or any subdirectory inside it). |
| `--exclude <agent>` | string | none | Current active `agent_id` to exclude so sessions from other tools are returned. |
| `--source-agents <a,b>` | CSV string | all agents | Allowlist of `agent_id` values to include (e.g. `codex,cursor`). |
| `--max-sessions <n>` | integer (`1..10`) | `3` | Maximum number of recent sessions to include. |
| `--max-chars <n>` | integer (`1000..100000`) | `20000` | Strict character budget for the assembled context pack. |
| `--raw` | boolean | `false` | Emit plain JSON without `<historical_session_data>` wrapping. |

### JSON Output Schema

```json
{
  "project_id": "sha256-prefix",
  "project_path": "d:/project/example",
  "excluded_agents": ["claude"],
  "included_agents": ["codex"],
  "sessions": [
    {
      "session_id": "codex:c1",
      "native_session_id": "c1",
      "agent_id": "codex",
      "title": "Session title",
      "created_at": "2026-06-06T10:00:00.000Z",
      "updated_at": "2026-06-06T10:05:00.000Z",
      "source_path": "/path/to/original/session.jsonl",
      "message_count": 12,
      "touched_files": ["src/pipeline.ts"],
      "initial_request": "First user prompt...",
      "recent_messages": [
        {
          "message_id": "...",
          "seq": 10,
          "role": "user",
          "message_type": "text",
          "tool_name": null,
          "timestamp": "2026-06-06T10:04:00.000Z",
          "content": "..."
        }
      ],
      "omitted_middle_messages": 4
    }
  ],
  "total_chars": 4820,
  "truncated": true,
  "read_hint": "Dialog turns above were read live from each tool's original session files..."
}
```

---

## `search`

Full-text search over indexed pure dialog turns using Chinese segmentation (`Intl.Segmenter("zh-CN")`), camelCase/snake_case identifier splitting, and SQLite FTS5 BM25 + recency scoring.

```bash
node "<SCRIPT>" search <query> [options]
```

| Argument / Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `query` | positional(s) | required | Keywords, Chinese/English phrase, or code identifier. |
| `--project <path>` | string | none | Restrict results to a specific project directory. |
| `--agents <a,b>` / `--agent <a>` | CSV string | all agents | Filter by one or more `agent_id` values. |
| `--roles <r1,r2>` | CSV enum | all roles | Filter by `user`, `assistant`, `system`. |
| `--limit <n>` | integer (`1..100`) | `20` | Maximum number of hits to return. |
| `--json` | boolean | `false` | Emit structured JSON instead of human-readable text. |
| `--raw` | boolean | `false` | Omit `<historical_session_data>` wrapping. |

### JSON Output Schema (`--json`)

```json
{
  "query": "视频生成 VideoPipeline",
  "fts_query": "...",
  "project_id": "sha256-prefix",
  "total_returned": 2,
  "results": [
    {
      "session_id": "codex:c1",
      "native_session_id": "c1",
      "agent_id": "codex",
      "project_path": "d:/project/arclight",
      "session_title": "...",
      "role": "assistant",
      "message_type": "text",
      "timestamp": "2026-06-06T10:02:00.000Z",
      "score": 1.42,
      "snippet": "...",
      "content": "..."
    }
  ]
}
```

---

## `sessions`

List indexed session metadata cards sorted by recent activity.

```bash
node "<SCRIPT>" sessions [options]
```

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `--project <path>` | string | none | Filter sessions by project path. |
| `--agents <a,b>` / `--agent <a>` | CSV string | all agents | Filter by `agent_id`. |
| `--sort <mode>` | enum | `updated_desc` | One of `updated_desc`, `updated_asc`, `created_desc`. |
| `--limit <n>` | integer (`1..200`) | `30` | Maximum sessions to return. |
| `--offset <n>` | integer (`>=0`) | `0` | Pagination offset. |
| `--json` | boolean | `false` | Emit `{ project_id, sessions }` JSON. |

---

## `read`

Locate a session card by ID and read paginated pure dialog live from its original file on disk.

```bash
node "<SCRIPT>" read <session_id> [options]
```

| Argument / Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `session_id` | positional | required | Composite ID (`codex:c1`) or native ID (when `--agent` is provided). |
| `--agent <id>` | string | inferred | Source `agent_id`; optional when `session_id` has `{agent}:` prefix. |
| `--branch <branch_id>` | string | active branch | Leaf branch ID for tree-structured sessions (Pi / Claude Code). |
| `--include-tool-calls` | boolean | `false` | Include compact tool call names/arguments (still omits verbose tool outputs). |
| `--offset <n>` | integer (`>=0`) | `0` | Message offset for pagination. |
| `--limit <n>` | integer (`1..200`) | `50` | Number of messages to return. |
| `--raw` | boolean | `false` | Emit plain JSON without `<historical_session_data>` wrapping. |

Exit code is `1` if the session is not found.

---

## `projects`

List all discovered local projects with canonical root paths, Git remotes, active agents, and session counts.

```bash
node "<SCRIPT>" projects [--include-unknown] [--json]
```

---

## `status` and `doctor`

Inspect adapter health across all 17+ agents (`installed`, `data_found`, `readable`, `supported`, `indexed`) and index statistics.

```bash
node "<SCRIPT>" status [--agent <id>] [--refresh] [--full] [--json]
node "<SCRIPT>" doctor [--agent <id>] [--full] [--json]
node "<SCRIPT>" doctor --agent qoder --json
node "<SCRIPT>" doctor --agent deepseek_harness --json
```

- `status` reads cached index state unless `--refresh` or `--full` is passed.
- `doctor` is an alias for `status --refresh` (runs a 6-second budgeted incremental sync by default, or unlimited with `--full`).

---

## `sync`

Trigger an explicit incremental or full offline index sync with unlimited time budget.

```bash
node "<SCRIPT>" sync [--full] [--agent <id>]
```

`sync --full --agent qoder` reparses just Qoder and keeps other agents’ index entries. Without `--agent`, `sync --full` rebuilds the entire index.

Outputs a JSON sync report (`skipped`, `scannedFiles`, `updatedFiles`, `deletedFiles`, `pendingFiles`, `errorFiles`, `durationMs`).

---

## Quoting Notes (Windows PowerShell vs POSIX)

- Always double-quote paths containing spaces: `node "<SCRIPT>" handoff "D:/My Projects/App" --exclude claude`
- Avoid unescaped double quotes inside `<query>`. On PowerShell, use single quotes for literal queries containing `$` or special characters:
  `node "<SCRIPT>" search 'VideoPipeline $retry' --json`
