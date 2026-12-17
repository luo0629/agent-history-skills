# Configuration, Environment Variables & Privacy

The engine works out of the box with zero configuration and automatically initializes its own isolated data directory under `~/.agent-history-skill/` on first run. Optional overrides are read from `~/.agent-history-skill/config.json`.

## Environment Variables

| Variable | Purpose | Default |
| :--- | :--- | :--- |
| `AGENT_HISTORY_SKILL_CONFIG` | Path to a custom `config.json` file | `~/.agent-history-skill/config.json` |
| `AGENT_HISTORY_SKILL_DB` | Path to the SQLite index database | `~/.agent-history-skill/index.db` |
| `AGENT_HISTORY_SKILL_LOG_LEVEL` | Stderr log verbosity (`debug`, `info`, `warn`, `error`) | `warn` |
| `QODER_CONFIG_DIR` | Qoder Global home; the adapter appends `projects/` | `~/.qoder` |
| `QODERCN_CONFIG_DIR` | Qoder China home; the adapter appends `projects/` | `~/.qoder-cn` |
| `DSH_HOME` | DeepSeek Harness home; the adapter appends `sessions/` | `~/.dsh` |

A non-empty `agents.qoder.dataDir` points directly to a single `projects/` directory and replaces **both** Qoder roots. To read both editions from custom locations, use the two environment variables instead. `agents.deepseek_harness.dataDir` points directly to `sessions/` and overrides `DSH_HOME`.

## Example `~/.agent-history-skill/config.json`

An empty `dataDir` (`""`) means auto-discovery; it is never treated as the current working directory.

```json
{
  "general": {
    "databasePath": "~/.agent-history-skill/index.db",
    "autoDiscover": true,
    "readOnlySources": true,
    "syncDebounceSeconds": 3,
    "maxContextChars": 20000,
    "maxToolResultIndexChars": 1500
  },
  "agents": {
    "codex": { "enabled": true, "dataDir": "" },
    "claude": { "enabled": true, "dataDir": "" },
    "qoder": { "enabled": true, "dataDir": "" },
    "deepseek_harness": { "enabled": true, "dataDir": "" },
    "cursor": { "enabled": true, "dataDir": "" },
    "antigravity": { "enabled": true, "dataDir": "" },
    "universal_import": { "enabled": true, "dataDir": "~/.agent-history-skill/imports" }
  },
  "privacy": {
    "redactSecrets": true,
    "excludeProjects": [],
    "excludePatterns": ["*.env", "*secret*", "*credential*"]
  }
}
```

## Privacy & Security Architecture

1. **Read-Only Access**: Original session files and IDE databases are never modified.
2. **Standalone & Isolated Storage**: All state lives exclusively in `~/.agent-history-skill/` (`index.db`, optional `config.json`, optional `imports/`). It does not require or touch any external MCP server or shared database.
3. **Zero Body Copies**: `~/.agent-history-skill/index.db` stores lightweight session catalog metadata and a pure-dialog FTS5 inverted index (no `messages` body copy table, no `tool_result` dumps). Deleting `index.db` is always safe; it rebuilds automatically on the next query.
4. **Automatic Secret Redaction**: Before any text is emitted to `stdout`, patterns matching OpenAI/Anthropic keys (`sk-...`), GitHub tokens (`ghp_...`, `github_pat_...`), AWS keys (`AKIA...`), Google API keys (`AIza...`), Bearer tokens, database connection-string passwords, PEM private key blocks, and common `API_KEY`/`SECRET_KEY`/`PASSWORD` assignments are masked (including in session titles).
5. **Credential Blacklist**: Files matching `.env`, `auth.json`, `oauth_creds.json`, and database auth tables are strictly skipped.
6. **Prompt-Injection Isolation**: Transcript commands (`handoff`, `search`, `read`) wrap content inside `<historical_session_data ...>` with an explicit untrusted-data header unless `--raw` is requested.
