const SECRET_PATTERNS: Array<{ name: string; regex: RegExp; mask: (m: string) => string }> = [
  {
    name: "openai_or_anthropic_key",
    regex: /\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,})\b/g,
    mask: (m) => `${m.slice(0, 6)}****${m.slice(-4)}`
  },
  {
    name: "github_token",
    regex: /\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    mask: (m) => `${m.slice(0, 7)}****${m.slice(-4)}`
  },
  {
    name: "aws_access_key",
    regex: /\b(AKIA[0-9A-Z]{16})\b/g,
    mask: (m) => `${m.slice(0, 6)}****${m.slice(-4)}`
  },
  {
    name: "google_api_key",
    regex: /\b(AIza[0-9A-Za-z_-]{30,})\b/g,
    mask: (m) => `${m.slice(0, 6)}****${m.slice(-4)}`
  },
  {
    name: "bearer_token",
    regex: /(Bearer\s+)([A-Za-z0-9._-]{20,})/gi,
    mask: (m) => {
      const idx = m.search(/\s+/);
      const prefix = idx >= 0 ? m.slice(0, idx + 1) : "Bearer ";
      const tok = m.slice(prefix.length);
      return `${prefix}${tok.slice(0, 4)}****${tok.slice(-4)}`;
    }
  },
  {
    name: "connection_string_password",
    regex: /((?:postgres|postgresql|mysql|mongodb|redis|amqp):\/\/[^:\s/]+:)([^@\s]+)(@)/gi,
    mask: (m) => m.replace(/(:\/\/[^:\s/]+:)([^@\s]+)(@)/i, "$1****$3")
  },
  {
    name: "private_key_block",
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    mask: () => "[REDACTED PRIVATE KEY]"
  },
  {
    name: "generic_env_secret",
    regex: /\b((?:API_KEY|SECRET_KEY|ACCESS_TOKEN|REFRESH_TOKEN|PASSWORD|PRIVATE_KEY|CLIENT_SECRET)\s*[:=]\s*["']?)([A-Za-z0-9_./+-]{12,})(["']?)/gi,
    mask: (m) =>
      m.replace(
        /(\s*[:=]\s*["']?)([A-Za-z0-9_./+-]{12,})(["']?)/i,
        (_, pre: string, val: string, post: string) =>
          `${pre}${val.slice(0, 3)}****${val.slice(-3)}${post}`
      )
  }
];

/**
 * Redact likely secrets/tokens from text before returning it to MCP clients.
 */
export function redactSecrets(text: string, enabled = true): string {
  if (!enabled || !text) return text;
  let result = text;
  for (const rule of SECRET_PATTERNS) {
    result = result.replace(rule.regex, (match) => rule.mask(match));
  }
  return result;
}

/**
 * Strip huge base64 data URIs or inline binary blobs so they do not bloat the SQLite index.
 * Truncates extremely long raw strings first to avoid regex CPU spikes on multi-MB tool outputs.
 */
export function stripBinaryPayloads(text: string, maxRawChars = 24_000): string {
  if (!text) return "";
  const bounded =
    text.length > maxRawChars
      ? `${text.slice(0, maxRawChars)}\n... [truncated ${text.length - maxRawChars} chars]`
      : text;
  return bounded
    .replace(/data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=\s]{120,}/g, "[omitted base64 media]")
    .replace(/[A-Za-z0-9+/]{1000,}={0,2}/g, "[omitted binary payload]");
}

/**
 * Truncate text cleanly to a maximum character budget.
 */
export function truncateText(text: string, maxChars: number): string {
  if (!text || text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars))}\n... [truncated ${text.length - maxChars} chars]`;
}

/**
 * Wrap untrusted historical text in explicit XML-style data delimiters
 * to reduce prompt-injection risk when consumed by an AI agent.
 */
export function wrapHistoricalData(
  content: string,
  attrs: { source: string; sessionId?: string; messageId?: string }
): string {
  const parts = [`source="${escapeAttr(attrs.source)}"`];
  if (attrs.sessionId) parts.push(`session_id="${escapeAttr(attrs.sessionId)}"`);
  if (attrs.messageId) parts.push(`message_id="${escapeAttr(attrs.messageId)}"`);
  return `<historical_session_data ${parts.join(" ")}>\n${content}\n</historical_session_data>`;
}

function escapeAttr(val: string): string {
  return val.replace(/"/g, "&quot;");
}

/**
 * Detect tool calls belonging to AgentHistoryMCP itself to avoid recursive self-pollution.
 */
const SELF_TOOL_NAMES = new Set([
  "get_handoff_context",
  "search_history",
  "list_sessions",
  "read_session",
  "list_projects",
  "get_agents_status"
]);

export function isSelfMcpTool(toolName: string | null | undefined): boolean {
  if (!toolName) return false;
  const lower = toolName.toLowerCase();
  if (
    lower.includes("agent-history") ||
    lower.includes("agent_history") ||
    lower.includes("agenthistory")
  ) {
    return true;
  }
  // Match bare tool name or prefixed like "mcp__agent-history__search_history"
  const lastSegment = lower.split(/[:/.]|__/).pop() ?? lower;
  return SELF_TOOL_NAMES.has(lastSegment);
}
