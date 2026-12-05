import fs from "node:fs";
import path from "node:path";
import { JsonlStreamBase } from "../archetypes/jsonl-stream.js";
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
import { getAppDataDir, normalizePath } from "../../utils/paths.js";
import { toIsoTimestamp } from "../../utils/timestamps.js";
import { isSelfMcpTool } from "../../utils/redaction.js";

/**
 * Kiro IDE adapter with dual-version parser support:
 * 1. Modern 1.x: messages.jsonl (+ sub-executions/*.jsonl)
 * 2. Legacy: 32-char hash execution JSON files inside globalStorage/kiro.kiroagent/
 */
export class KiroAdapter extends JsonlStreamBase {
  readonly agentId = "kiro";
  readonly displayName = "Kiro IDE";
  readonly maturity = "local_parse" as const;

  getDataRoots(): string[] {
    if (this.customDataDir) return [this.customDataDir];
    return [
      path.join(getAppDataDir(), "Kiro", "User", "globalStorage", "kiro.kiroagent")
    ];
  }

  protected override checkInstalledFallback(): boolean {
    return safeExists(path.join(getAppDataDir(), "Kiro", "User"));
  }

  async discoverSessions(_context?: AdapterContext): Promise<SessionDescriptor[]> {
    const descriptors: SessionDescriptor[] = [];
    for (const root of this.getDataRoots()) {
      if (!safeExists(root)) continue;
      const files = walkFilesSync(root, {
        maxDepth: 5,
        fileFilter: (_p, name) =>
          name === "messages.jsonl" ||
          name.endsWith(".chat") ||
          name.endsWith(".json") ||
          /^[0-9a-f]{32}$/i.test(name)
      });

      for (const filePath of files) {
        const name = path.basename(filePath);
        const parentName = path.basename(path.dirname(filePath));
        const isJsonl = name === "messages.jsonl";
        const nativeId = isJsonl ? parentName : name.replace(/\.json$/i, "");
        const desc = buildFileDescriptor(
          this.agentId,
          nativeId,
          filePath,
          isJsonl ? "kiro_v1_jsonl" : "kiro_legacy_json"
        );
        if (desc) descriptors.push(desc);
      }
    }
    return descriptors;
  }

  async parseDescriptor(desc: SessionDescriptor): Promise<ParsedSession[]> {
    if (desc.source_format === "kiro_v1_jsonl") {
      return this.parseModernJsonl(desc);
    }
    return this.parseLegacyJson(desc);
  }

  private parseModernJsonl(desc: SessionDescriptor): ParsedSession[] {
    const { records, warnings } = this.readJsonlFile(desc.source_path);
    const nativeId = desc.native_session_id;
    const sessionId = this.makeSessionId(nativeId);
    let cwd: string | null = null;
    let createdAt: string | null = null;
    let updatedAt: string | null = null;
    const touchedFiles = new Set<string>();
    const messages: Message[] = [];
    let seq = 0;

    for (const rec of records) {
      const d = rec.data;
      const ts = toIsoTimestamp(d.timestamp);
      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }
      if (!cwd && d.metadata && typeof d.metadata === "object") {
        const meta = d.metadata as Record<string, unknown>;
        if (typeof meta.workspacePath === "string") {
          cwd = normalizePath(meta.workspacePath);
        }
      }

      const rawRole = String(d.role ?? "assistant").toLowerCase();
      const role =
        rawRole === "user"
          ? "user"
          : rawRole === "system"
            ? "system"
            : rawRole === "tool"
              ? "tool"
              : "assistant";
      const extracted = extractContentBlocks(d.content ?? d.text);
      const msgId = typeof d.messageId === "string" ? d.messageId : String(rec.lineNumber);

      const text = this.cleanText(extracted.texts.join("\n"));
      if (text) {
        messages.push({
          id: this.makeMessageId(nativeId, `${msgId}_${seq}`),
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
          id: this.makeMessageId(nativeId, `${msgId}_${seq}`),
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
          title: inferTitleFromMessages(messages),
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

  private parseLegacyJson(desc: SessionDescriptor): ParsedSession[] {
    let data: Record<string, unknown>;
    try {
      const raw = fs.readFileSync(desc.source_path, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return [];
      }
      data = parsed as Record<string, unknown>;
    } catch {
      return [];
    }

    // Must look like a Kiro execution or chat file
    if (!data.executionId && !data.actions && !data.chat && !data.messages) {
      return [];
    }

    const nativeId =
      typeof data.executionId === "string" && data.executionId
        ? data.executionId
        : desc.native_session_id;
    const sessionId = this.makeSessionId(nativeId);
    const touchedFiles = new Set<string>();
    const messages: Message[] = [];
    let seq = 0;
    const startTs = toIsoTimestamp(data.startTime ?? desc.mtime_ms);
    let updatedTs = startTs;

    const ctx = (data.context as Record<string, unknown> | undefined) ?? {};
    const cwd =
      typeof ctx.workspacePath === "string" ? normalizePath(ctx.workspacePath) : null;

    if (data.input && typeof data.input === "object") {
      const prompt = this.cleanText(
        String((data.input as Record<string, unknown>).prompt ?? "")
      );
      if (prompt) {
        messages.push({
          id: this.makeMessageId(nativeId, `prompt_${seq}`),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role: "user",
          message_type: "text",
          content: prompt,
          tool_name: null,
          parent_id: null,
          branch_id: null,
          timestamp: startTs,
          metadata: { workflow_type: data.workflowType }
        });
      }
    }

    if (Array.isArray(data.actions)) {
      for (let i = 0; i < data.actions.length; i++) {
        const act = data.actions[i];
        if (!act || typeof act !== "object") continue;
        const a = act as Record<string, unknown>;
        const ts = toIsoTimestamp(a.timestamp) ?? updatedTs;
        if (ts && (!updatedTs || ts > updatedTs)) updatedTs = ts;
        const toolName = String(a.tool ?? "action");
        if (isSelfMcpTool(toolName)) continue;
        extractFilePathsFromArgs(a, touchedFiles);
        const query = this.cleanText(String(a.query ?? ""));
        if (query) {
          messages.push({
            id: this.makeMessageId(nativeId, `act_${i}_${seq}`),
            session_id: sessionId,
            agent_id: this.agentId,
            seq: seq++,
            role: "assistant",
            message_type: "tool_call",
            content: query,
            tool_name: toolName,
            parent_id: null,
            branch_id: null,
            timestamp: ts,
            metadata: {}
          });
        }
        if (a.result !== undefined) {
          const out = this.cleanText(
            typeof a.result === "string" ? a.result : JSON.stringify(a.result)
          );
          if (out) {
            messages.push({
              id: this.makeMessageId(nativeId, `res_${i}_${seq}`),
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
    }

    const chatArr = Array.isArray(data.chat)
      ? data.chat
      : Array.isArray(data.messages)
        ? data.messages
        : [];
    for (let i = 0; i < chatArr.length; i++) {
      const m = chatArr[i];
      if (!m || typeof m !== "object") continue;
      const mo = m as Record<string, unknown>;
      const role = String(mo.role ?? "assistant").toLowerCase() === "user" ? "user" : "assistant";
      const extracted = extractContentBlocks(mo.content ?? mo.text);
      const text = this.cleanText(extracted.texts.join("\n"));
      if (text) {
        messages.push({
          id: this.makeMessageId(nativeId, `chat_${i}_${seq}`),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role,
          message_type: "text",
          content: text,
          tool_name: null,
          parent_id: null,
          branch_id: null,
          timestamp: toIsoTimestamp(mo.timestamp) ?? updatedTs,
          metadata: {}
        });
      }
    }

    if (messages.length === 0) return [];
    return [
      {
        session: {
          id: sessionId,
          agent_id: this.agentId,
          native_session_id: nativeId,
          project_id: null,
          title: inferTitleFromMessages(messages),
          cwd,
          created_at: startTs,
          updated_at: updatedTs,
          source_path: desc.source_path,
          source_format: desc.source_format,
          message_count: messages.length,
          touched_files: [...touchedFiles].slice(0, 100),
          branch_metadata: {}
        },
        messages,
        warnings: []
      }
    ];
  }
}
