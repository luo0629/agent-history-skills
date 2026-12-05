# Configuration, Environment Variables & Privacy

The engine works out of the box with zero configuration. Optional overrides are read from `~/.agent-history/config.json`.

## Environment Variables

| Variable | Purpose | Default |
| :--- | :--- | :--- |
| `AGENT_HISTORY_CONFIG` | Path to a custom `config.json` file | `~/.agent-history/config.json` |
| `AGENT_HISTORY_DB` | Path to the SQLite index database | `~/.agent-history/index.db` |
| `AGENT_HISTORY_LOG_LEVEL` | Stderr log verbosity (`debug`, `info`, `warn`, `error`) | `warn` |

## Example `~/.agent-history/config.json`

An empty `dataDir` (`""`) means auto-discovery; it is never treated as the current working directory.

```json
{
  "general": {
    "databasePath": "~/.agent-history/index.db",
    "autoDiscover": true,
    "readOnlySources": true,
    "syncDebounceSeconds": 3,
    "maxContextChars": 20000,
    "maxToolResultIndexChars": 1500
  },
  "agents": {
    "codex": { "enabled": true, "dataDir": "" },
    "claude": { "enabled": true, "dataDir": "" },
    "cursor": { "enabled": true, "dataDir": "" },
    "antigravity": { "enabled": true, "dataDir": "" },
    "universal_import": { "enabled": true, "dataDir": "~/.agent-history/imports" }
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
2. **Zero Body Copies**: `~/.agent-history/index.db` stores lightweight session catalog metadata and a pure-dialog FTS5 inverted index (no `messages` body copy table, no `tool_result` dumps). Deleting `index.db` is always safe; it rebuilds automatically on the next query.
3. **Automatic Secret Redaction**: Before any text is emitted to `stdout`, patterns matching OpenAI/Anthropic keys (`sk-...`), GitHub tokens (`ghp_...`, `github_pat_...`), AWS keys (`AKIA...`), Google API keys (`AIza...`), Bearer tokens, database connection-string passwords, PEM private key blocks, and common `API_KEY`/`SECRET_KEY`/`PASSWORD` assignments are masked.
4. **Credential Blacklist**: Files matching `.env`, `auth.json`, `oauth_creds.json`, and database auth tables are strictly skipped.
5. **Prompt-Injection Isolation**: Transcript commands (`handoff`, `search`, `read`) wrap content inside `<historical_session_data ...>` with an explicit untrusted-data header unless `--raw` is requested.
6. **Coexistence with AgentHistoryMCP**: Both tools share the same `~/.agent-history/index.db` schema and `~/.agent-history/config.json` format cleanly.
