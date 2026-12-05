import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JsonDocumentBase } from "../archetypes/json-document.js";
import {
  buildFileDescriptor,
  extractContentBlocks,
  extractFilePathsFromArgs,
  inferTitleFromMessages,
  safeExists,
  walkFilesSync,
  type AdapterContext
} from "../base.js";
import type { Message, ParsedSession, SessionDescriptor } from "../../models/types.js";
import { expandHome, normalizePath } from "../../utils/paths.js";
import { toIsoTimestamp } from "../../utils/timestamps.js";
import { isSelfMcpTool } from "../../utils/redaction.js";

export class GeminiAdapter extends JsonDocumentBase {
  readonly agentId = "gemini";
  readonly displayName = "Gemini CLI";
  readonly maturity = "local_parse" as const;

  private getBaseDir(): string {
    if (this.customDataDir) return this.customDataDir;
    return process.env.GEMINI_CLI_HOME
      ? expandHome(process.env.GEMINI_CLI_HOME)
      : path.join(os.homedir(), ".gemini");
  }

  getDataRoots(): string[] {
    if (this.customDataDir) return [this.customDataDir];
    return [path.join(this.getBaseDir(), "tmp")];
  }

  protected override checkInstalledFallback(): boolean {
    return safeExists(this.getBaseDir());
  }

  private loadProjectMap(): Map<string, string> {
    const map = new Map<string, string>();
    const projFile = path.join(this.getBaseDir(), "projects.json");
    if (!safeExists(projFile)) return map;

    const { data } = this.readJsonFile(projFile);
    if (!data || typeof data !== "object") return map;

    const obj = data as Record<string, unknown>;
    const projects = (obj.projects && typeof obj.projects === "object"
      ? obj.projects
      : obj) as Record<string, unknown>;

    for (const [k, v] of Object.entries(projects)) {
      if (typeof v === "string") {
        // Mapping could be { "/abs/path": "slug" } or { "slug": "/abs/path" }
        if (k.includes("/") || k.includes("\\")) {
          map.set(v.toLowerCase(), normalizePath(k));
        } else if (v.includes("/") || v.includes("\\")) {
          map.set(k.toLowerCase(), normalizePath(v));
        }
      } else if (v && typeof v === "object") {
        const vo = v as Record<string, unknown>;
        const p = vo.path ?? vo.cwd ?? vo.root;
        if (typeof p === "string") {
          map.set(k.toLowerCase(), normalizePath(p));
        }
      }
    }
    return map;
  }

  async discoverSessions(_context?: AdapterContext): Promise<SessionDescriptor[]> {
    const descriptors: SessionDescriptor[] = [];
    const projectMap = this.loadProjectMap();

    for (const root of this.getDataRoots()) {
      const files = walkFilesSync(root, {
        maxDepth: 4,
        fileFilter: (filePath, name) => {
          const lower = name.toLowerCase();
          if (lower === "logs.json") return true;
          const parentName = path.basename(path.dirname(filePath)).toLowerCase();
          return (
            parentName === "chats" &&
            (lower.endsWith(".json") || lower.endsWith(".jsonl"))
          );
        }
      });

      for (const filePath of files) {
        const rel = path.relative(root, filePath).replace(/\\/g, "/");
        const projectKey = rel.split("/")[0] ?? "";
        const mappedCwd = projectMap.get(projectKey.toLowerCase()) ?? null;
        const baseName = path.basename(filePath);
        const isLogsJson = baseName.toLowerCase() === "logs.json";
        const nativeId = isLogsJson
          ? `${projectKey}_logs`
          : `${projectKey}_${baseName.replace(/\.jsonl?$/i, "")}`;

        const desc = buildFileDescriptor(
          this.agentId,
          nativeId,
          filePath,
          isLogsJson
            ? "gemini_logs_json"
            : baseName.endsWith(".jsonl")
              ? "gemini_chat_jsonl"
              : "gemini_chat_json",
          { projectKey, mappedCwd }
        );
        if (desc) descriptors.push(desc);
      }
    }

    return descriptors;
  }

  async parseDescriptor(desc: SessionDescriptor): Promise<ParsedSession[]> {
    const mappedCwd =
      typeof desc.extra?.mappedCwd === "string" ? desc.extra.mappedCwd : null;

    if (desc.source_format === "gemini_chat_jsonl") {
      return this.parseJsonlChat(desc, mappedCwd);
    }

    const { data, warning } = this.readJsonFile(desc.source_path);
    if (!data) return [];

    if (desc.source_format === "gemini_logs_json" && Array.isArray(data)) {
      return this.parseLogsArray(desc, data, mappedCwd, warning ? [warning] : []);
    }

    return this.parseChatObject(desc, data, mappedCwd, warning ? [warning] : []);
  }

  private parseChatObject(
    desc: SessionDescriptor,
    data: unknown,
    mappedCwd: string | null,
    warnings: string[]
  ): ParsedSession[] {
    if (!data || typeof data !== "object") return [];
    const obj = data as Record<string, unknown>;
    const list = (
      Array.isArray(obj.messages)
        ? obj.messages
        : Array.isArray(obj.history)
          ? obj.history
          : Array.isArray(data)
            ? data
            : []
    ) as unknown[];

    const nativeId =
      typeof obj.sessionId === "string" && obj.sessionId
        ? obj.sessionId
        : desc.native_session_id;
    const sessionId = this.makeSessionId(nativeId);
    const touchedFiles = new Set<string>();
    const messages: Message[] = [];
    let seq = 0;
    let createdAt = toIsoTimestamp(obj.startTime ?? obj.createdAt);
    let updatedAt = toIsoTimestamp(obj.lastUpdated ?? obj.updatedAt);

    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      const rawRole = String(item.role ?? item.type ?? "assistant").toLowerCase();
      const role =
        rawRole === "user"
          ? "user"
          : rawRole === "system" || rawRole === "info"
            ? "system"
            : "assistant";
      const ts = toIsoTimestamp(item.timestamp);
      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }

      const extracted = extractContentBlocks(item.parts ?? item.content ?? item.text ?? item.message);
      const text = this.cleanText(extracted.texts.join("\n"));
      if (text) {
        messages.push({
          id: this.makeMessageId(nativeId, `${i}_${seq}`),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role,
          message_type: "text",
          content: text,
          tool_name: null,
          parent_id: null,
          branch_id: null,
          timestamp: ts,
          metadata: {}
        });
      }

      // Gemini CLI message toolCalls array
      const toolCalls = Array.isArray(item.toolCalls) ? item.toolCalls : [];
      for (const rawTc of toolCalls) {
        if (!rawTc || typeof rawTc !== "object") continue;
        const tc = rawTc as Record<string, unknown>;
        const toolName = String(tc.name ?? "tool");
        if (isSelfMcpTool(toolName)) continue;
        extractFilePathsFromArgs(tc.args ?? tc.arguments, touchedFiles);
        messages.push({
          id: this.makeMessageId(nativeId, `${i}_${seq}`),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role: "assistant",
          message_type: "tool_call",
          content: this.cleanText(JSON.stringify(tc.args ?? tc.arguments ?? {})),
          tool_name: toolName,
          parent_id: null,
          branch_id: null,
          timestamp: ts,
          metadata: {}
        });
        if (tc.result !== undefined) {
          const out =
            typeof tc.result === "string"
              ? this.cleanText(tc.result)
              : this.cleanText(JSON.stringify(tc.result));
          if (out) {
            messages.push({
              id: this.makeMessageId(nativeId, `${i}_${seq}`),
              session_id: sessionId,
              agent_id: this.agentId,
              seq: seq++,
              role: "tool",
              message_type: "tool_result",
              content: out,
              tool_name: toolName,
              parent_id: null,
              branch_id: null,
              timestamp: ts,
              metadata: {}
            });
          }
        }
      }

      for (const tc of extracted.toolCalls) {
        if (isSelfMcpTool(tc.name)) continue;
        extractFilePathsFromArgs(tc.input, touchedFiles);
        messages.push({
          id: this.makeMessageId(nativeId, `${i}_${seq}`),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role: "assistant",
          message_type: "tool_call",
          content: this.cleanText(JSON.stringify(tc.input)),
          tool_name: tc.name,
          parent_id: null,
          branch_id: null,
          timestamp: ts,
          metadata: {}
        });
      }

      for (const tr of extracted.toolResults) {
        if (isSelfMcpTool(tr.toolName)) continue;
        const out = this.cleanText(tr.output);
        if (out) {
          messages.push({
            id: this.makeMessageId(nativeId, `${i}_${seq}`),
            session_id: sessionId,
            agent_id: this.agentId,
            seq: seq++,
            role: "tool",
            message_type: "tool_result",
            content: out,
            tool_name: tr.toolName ?? null,
            parent_id: null,
            branch_id: null,
            timestamp: ts,
            metadata: {}
          });
        }
      }
    }

    if (messages.length === 0) return [];
    const fallbackTs = toIsoTimestamp(desc.mtime_ms);
    return [
      {
        session: {
          id: sessionId,
          agent_id: this.agentId,
          native_session_id: nativeId,
          project_id: null,
          title:
            typeof obj.title === "string" && obj.title
              ? obj.title
              : inferTitleFromMessages(messages),
          cwd:
            typeof obj.cwd === "string" && obj.cwd
              ? normalizePath(obj.cwd)
              : mappedCwd,
          created_at: createdAt ?? fallbackTs,
          updated_at: updatedAt ?? fallbackTs,
          source_path: desc.source_path,
          source_format: desc.source_format,
          message_count: messages.length,
          touched_files: [...touchedFiles].slice(0, 100),
          branch_metadata: {}
        },
        messages,
        warnings
      }
    ];
  }

  private parseLogsArray(
    desc: SessionDescriptor,
    items: unknown[],
    mappedCwd: string | null,
    warnings: string[]
  ): ParsedSession[] {
    const grouped = new Map<string, Array<Record<string, unknown>>>();
    for (const entry of items) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      const sid = String(obj.sessionId ?? desc.native_session_id);
      const bucket = grouped.get(sid) ?? [];
      bucket.push(obj);
      grouped.set(sid, bucket);
    }

    const sessions: ParsedSession[] = [];
    for (const [sid, entries] of grouped.entries()) {
      const sessionId = this.makeSessionId(sid);
      const messages: Message[] = [];
      let createdAt: string | null = null;
      let updatedAt: string | null = null;
      let seq = 0;

      for (const e of entries) {
        const text = this.cleanText(String(e.message ?? e.text ?? ""));
        if (!text) continue;
        const ts = toIsoTimestamp(e.timestamp);
        if (ts) {
          if (!createdAt || ts < createdAt) createdAt = ts;
          if (!updatedAt || ts > updatedAt) updatedAt = ts;
        }
        const rawType = String(e.type ?? "user").toLowerCase();
        messages.push({
          id: this.makeMessageId(sid, String(e.messageId ?? seq)),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role: rawType === "user" ? "user" : rawType === "system" ? "system" : "assistant",
          message_type: "text",
          content: text,
          tool_name: null,
          parent_id: null,
          branch_id: null,
          timestamp: ts,
          metadata: { source: "logs.json" }
        });
      }

      if (messages.length > 0) {
        const fallbackTs = toIsoTimestamp(desc.mtime_ms);
        sessions.push({
          session: {
            id: sessionId,
            agent_id: this.agentId,
            native_session_id: sid,
            project_id: null,
            title: inferTitleFromMessages(messages),
            cwd: mappedCwd,
            created_at: createdAt ?? fallbackTs,
            updated_at: updatedAt ?? fallbackTs,
            source_path: desc.source_path,
            source_format: desc.source_format,
            message_count: messages.length,
            touched_files: [],
            branch_metadata: {}
          },
          messages,
          warnings
        });
      }
    }

    return sessions;
  }

  private parseJsonlChat(
    desc: SessionDescriptor,
    mappedCwd: string | null
  ): ParsedSession[] {
    const warnings: string[] = [];
    let raw = "";
    try {
      raw = fs.readFileSync(desc.source_path, "utf8");
    } catch (err) {
      warnings.push(String(err));
      return [];
    }
    const items: unknown[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        items.push(JSON.parse(t));
      } catch {
        warnings.push("Skipped malformed line in Gemini JSONL");
      }
    }
    return this.parseChatObject(desc, { messages: items }, mappedCwd, warnings);
  }
}
