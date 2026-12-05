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

export class AugmentAdapter extends JsonDocumentBase {
  readonly agentId = "augment";
  readonly displayName = "Augment / Auggie";
  readonly maturity = "local_parse" as const;

  getDataRoots(): string[] {
    if (this.customDataDir) return [this.customDataDir];
    const base = process.env.AUGMENT_CACHE_DIR
      ? expandHome(process.env.AUGMENT_CACHE_DIR)
      : path.join(os.homedir(), ".augment");
    return [path.join(base, "sessions")];
  }

  protected override checkInstalledFallback(): boolean {
    return safeExists(path.join(os.homedir(), ".augment"));
  }

  async discoverSessions(_context?: AdapterContext): Promise<SessionDescriptor[]> {
    const descriptors: SessionDescriptor[] = [];
    for (const root of this.getDataRoots()) {
      if (!safeExists(root)) continue;
      const files = walkFilesSync(root, {
        maxDepth: 4,
        fileFilter: (_p, name) => name.endsWith(".json") || name.endsWith(".jsonl")
      });
      for (const filePath of files) {
        const nativeId = path.basename(filePath).replace(/\.jsonl?$/i, "");
        const desc = buildFileDescriptor(
          this.agentId,
          nativeId,
          filePath,
          filePath.endsWith(".jsonl") ? "augment_jsonl" : "augment_json"
        );
        if (desc) descriptors.push(desc);
      }
    }
    return descriptors;
  }

  async parseDescriptor(desc: SessionDescriptor): Promise<ParsedSession[]> {
    const warnings: string[] = [];
    let rawMessages: unknown[] = [];
    let cwd: string | null = null;
    let title: string | null = null;
    let nativeId = desc.native_session_id;
    let createdAt: string | null = null;
    let updatedAt: string | null = null;

    if (desc.source_format === "augment_jsonl") {
      try {
        const text = fs.readFileSync(desc.source_path, "utf8");
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const obj = JSON.parse(line) as Record<string, unknown>;
            if (!cwd && typeof obj.cwd === "string") cwd = normalizePath(obj.cwd);
            if (!cwd && typeof obj.workspace === "string") cwd = normalizePath(obj.workspace);
            rawMessages.push(obj);
          } catch {
            warnings.push("Skipped malformed line in Augment JSONL");
          }
        }
      } catch (err) {
        warnings.push(String(err));
        return [];
      }
    } else {
      const { data, warning } = this.readJsonFile(desc.source_path);
      if (warning) warnings.push(warning);
      if (!data) return [];

      if (Array.isArray(data)) {
        rawMessages = data;
      } else if (typeof data === "object") {
        const obj = data as Record<string, unknown>;
        if (typeof obj.id === "string" && obj.id) nativeId = obj.id;
        else if (typeof obj.sessionId === "string" && obj.sessionId) nativeId = obj.sessionId;
        if (typeof obj.title === "string") title = obj.title;
        const rawCwd = obj.cwd ?? obj.workspace ?? obj.workspacePath ?? obj.rootPath;
        if (typeof rawCwd === "string" && rawCwd) cwd = normalizePath(rawCwd);
        createdAt = toIsoTimestamp(obj.createdAt ?? obj.created_at);
        updatedAt = toIsoTimestamp(obj.updatedAt ?? obj.updated_at);
        const list = obj.messages ?? obj.turns ?? obj.chat_history ?? obj.history;
        if (Array.isArray(list)) rawMessages = list;
      }
    }

    const sessionId = this.makeSessionId(nativeId);
    const touchedFiles = new Set<string>();
    const messages: Message[] = [];
    let seq = 0;

    for (let i = 0; i < rawMessages.length; i++) {
      const item = rawMessages[i];
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const ts = toIsoTimestamp(obj.timestamp ?? obj.createdAt);
      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }

      const rawRole = String(obj.role ?? obj.sender ?? obj.type ?? "assistant").toLowerCase();
      const role =
        rawRole === "user" || rawRole === "human"
          ? "user"
          : rawRole === "system"
            ? "system"
            : rawRole === "tool"
              ? "tool"
              : "assistant";
      const extracted = extractContentBlocks(obj.content ?? obj.text ?? obj.message);

      const text = this.cleanText(extracted.texts.join("\n"));
      if (text) {
        messages.push({
          id: this.makeMessageId(nativeId, `${i}_${seq}`),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role,
          message_type: role === "tool" ? "tool_result" : "text",
          content: text,
          tool_name: null,
          parent_id: null,
          branch_id: null,
          timestamp: ts,
          metadata: {}
        });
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
          content: this.cleanText(
            typeof tc.input === "string" ? tc.input : JSON.stringify(tc.input)
          ),
          tool_name: tc.name,
          parent_id: null,
          branch_id: null,
          timestamp: ts,
          metadata: {}
        });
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
          title: title ?? inferTitleFromMessages(messages),
          cwd,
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
}
