import os from "node:os";
import path from "node:path";
import { MarkdownChatBase } from "../archetypes/markdown-chat.js";
import {
  buildFileDescriptor,
  extractContentBlocks,
  inferTitleFromMessages,
  safeExists,
  walkFilesSync,
  type AdapterContext
} from "../base.js";
import type {
  Message,
  MessageRole,
  ParsedSession,
  SessionDescriptor
} from "../../models/types.js";
import { normalizePath } from "../../utils/paths.js";
import { toIsoTimestamp } from "../../utils/timestamps.js";

export class UniversalImportAdapter extends MarkdownChatBase {
  readonly agentId = "universal_import";
  readonly displayName = "Universal Import";
  readonly maturity = "stable" as const;

  getDataRoots(): string[] {
    if (this.customDataDir) return [this.customDataDir];
    return [path.join(os.homedir(), ".agent-history-skill", "imports")];
  }

  async discoverSessions(_context?: AdapterContext): Promise<SessionDescriptor[]> {
    const descriptors: SessionDescriptor[] = [];
    for (const root of this.getDataRoots()) {
      if (!safeExists(root)) continue;
      const files = walkFilesSync(root, {
        maxDepth: 4,
        // Windsurf subdirectory is handled directly by WindsurfAdapter
        dirSkip: (dirName) => dirName.toLowerCase() === "windsurf",
        fileFilter: (_p, name) => /\.(md|markdown|json|jsonl|html|htm|txt)$/i.test(name)
      });

      for (const filePath of files) {
        const rel = path.relative(root, filePath).replace(/\\/g, "/");
        const ext = path.extname(filePath).toLowerCase().slice(1);
        const nativeId = rel.replace(/\.[^.]+$/, "").replace(/\//g, "__");
        const desc = buildFileDescriptor(
          this.agentId,
          nativeId,
          filePath,
          `import_${ext}`
        );
        if (desc) descriptors.push(desc);
      }
    }
    return descriptors;
  }

  async parseDescriptor(desc: SessionDescriptor): Promise<ParsedSession[]> {
    const { text, warning } = this.readTextFile(desc.source_path);
    if (!text) return [];
    const warnings = warning ? [warning] : [];

    if (desc.source_format === "import_json") {
      return this.parseImportedJson(desc, text, warnings);
    }
    if (desc.source_format === "import_jsonl") {
      return this.parseImportedJsonl(desc, text, warnings);
    }
    if (desc.source_format === "import_html" || desc.source_format === "import_htm") {
      const stripped = stripHtml(text);
      return this.buildFromMarkdown(desc, stripped, warnings);
    }

    return this.buildFromMarkdown(desc, text, warnings);
  }

  private buildFromMarkdown(
    desc: SessionDescriptor,
    rawText: string,
    warnings: string[]
  ): ParsedSession[] {
    const { attributes, body } = this.parseFrontmatter(rawText);
    const nativeId = desc.native_session_id;
    const sessionId = this.makeSessionId(nativeId);
    const ts = toIsoTimestamp(attributes.date ?? attributes.created_at ?? desc.mtime_ms);
    const turns = parseMarkdownConversation(body);

    const messages: Message[] = turns
      .map((t, idx) => ({
        id: this.makeMessageId(nativeId, idx),
        session_id: sessionId,
        agent_id: this.agentId,
        seq: idx,
        role: t.role,
        message_type: "text" as const,
        content: this.cleanText(t.content),
        tool_name: null,
        parent_id: null,
        branch_id: null,
        timestamp: ts,
        metadata: attributes.agent ? { original_agent: attributes.agent } : {}
      }))
      .filter((m) => m.content.length > 0);

    if (messages.length === 0) return [];
    return [
      {
        session: {
          id: sessionId,
          agent_id: this.agentId,
          native_session_id: nativeId,
          project_id: null,
          title: attributes.title ?? inferTitleFromMessages(messages),
          cwd: attributes.project_path ? normalizePath(attributes.project_path) : null,
          created_at: ts,
          updated_at: toIsoTimestamp(desc.mtime_ms) ?? ts,
          source_path: desc.source_path,
          source_format: desc.source_format,
          message_count: messages.length,
          touched_files: [],
          branch_metadata: {}
        },
        messages,
        warnings
      }
    ];
  }

  private parseImportedJson(
    desc: SessionDescriptor,
    rawText: string,
    warnings: string[]
  ): ParsedSession[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      warnings.push(`Invalid JSON import file: ${desc.source_path}`);
      return [];
    }

    const obj =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(obj.messages)
        ? obj.messages
        : Array.isArray(obj.history)
          ? obj.history
          : [];

    return this.buildFromGenericList(desc, list, obj, warnings);
  }

  private parseImportedJsonl(
    desc: SessionDescriptor,
    rawText: string,
    warnings: string[]
  ): ParsedSession[] {
    const list: unknown[] = [];
    for (const line of rawText.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        list.push(JSON.parse(line));
      } catch {
        warnings.push("Skipped malformed line in imported JSONL");
      }
    }
    return this.buildFromGenericList(desc, list, {}, warnings);
  }

  private buildFromGenericList(
    desc: SessionDescriptor,
    list: unknown[],
    meta: Record<string, unknown>,
    warnings: string[]
  ): ParsedSession[] {
    const nativeId = desc.native_session_id;
    const sessionId = this.makeSessionId(nativeId);
    const messages: Message[] = [];
    let seq = 0;

    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!item || typeof item !== "object") continue;
      const o = item as Record<string, unknown>;
      const rawRole = String(o.role ?? o.sender ?? "assistant").toLowerCase();
      const role: MessageRole =
        rawRole === "user" || rawRole === "human"
          ? "user"
          : rawRole === "system"
            ? "system"
            : rawRole === "tool"
              ? "tool"
              : "assistant";
      const extracted = extractContentBlocks(o.content ?? o.text ?? o.parts ?? o.message);
      const content = this.cleanText(extracted.texts.join("\n"));
      if (!content) continue;
      messages.push({
        id: this.makeMessageId(nativeId, seq),
        session_id: sessionId,
        agent_id: this.agentId,
        seq: seq++,
        role,
        message_type: "text",
        content,
        tool_name: null,
        parent_id: null,
        branch_id: null,
        timestamp: toIsoTimestamp(o.timestamp ?? desc.mtime_ms),
        metadata: {}
      });
    }

    if (messages.length === 0) return [];
    const fallbackTs = toIsoTimestamp(desc.mtime_ms);
    const rawCwd = meta.project_path ?? meta.cwd ?? meta.workspace;
    return [
      {
        session: {
          id: sessionId,
          agent_id: this.agentId,
          native_session_id: nativeId,
          project_id: null,
          title:
            typeof meta.title === "string"
              ? meta.title
              : inferTitleFromMessages(messages),
          cwd: typeof rawCwd === "string" ? normalizePath(rawCwd) : null,
          created_at: toIsoTimestamp(meta.created_at) ?? fallbackTs,
          updated_at: toIsoTimestamp(meta.updated_at) ?? fallbackTs,
          source_path: desc.source_path,
          source_format: desc.source_format,
          message_count: messages.length,
          touched_files: [],
          branch_metadata: {}
        },
        messages,
        warnings
      }
    ];
  }
}

export function parseMarkdownConversation(
  body: string
): Array<{ role: "user" | "assistant" | "system"; content: string }> {
  const turns: Array<{ role: "user" | "assistant" | "system"; content: string }> = [];
  const roleHeadingRe =
    /^(?:#{1,6}\s+|\*\*)?(User|Human|Prompt|Assistant|Model|AI|Claude|Codex|Gemini|Cascade|Cursor|System)(?:\*\*)?\s*:?\s*$/i;

  const lines = body.split(/\r?\n/);
  let currentRole: "user" | "assistant" | "system" = "user";
  let foundMarker = false;
  let buffer: string[] = [];

  const flush = () => {
    const content = buffer.join("\n").trim();
    buffer = [];
    if (content) {
      turns.push({ role: currentRole, content });
    }
  };

  for (const line of lines) {
    const m = line.trim().match(roleHeadingRe);
    if (m?.[1]) {
      flush();
      foundMarker = true;
      const label = m[1].toLowerCase();
      if (label === "user" || label === "human" || label === "prompt") {
        currentRole = "user";
      } else if (label === "system") {
        currentRole = "system";
      } else {
        currentRole = "assistant";
      }
      continue;
    }
    buffer.push(line);
  }
  flush();

  if (!foundMarker && turns.length === 0 && body.trim()) {
    turns.push({ role: "assistant", content: body.trim() });
  }
  return turns;
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<(?:br|p|div|li|h[1-6]|tr)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
