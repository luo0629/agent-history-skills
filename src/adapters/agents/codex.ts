import os from "node:os";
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
import { expandHome, normalizePath } from "../../utils/paths.js";
import { toIsoTimestamp } from "../../utils/timestamps.js";
import { isSelfMcpTool } from "../../utils/redaction.js";

export class CodexAdapter extends JsonlStreamBase {
  readonly agentId = "codex";
  readonly displayName = "Codex CLI";
  readonly maturity = "local_parse" as const;

  getDataRoots(): string[] {
    if (this.customDataDir) {
      return [this.customDataDir];
    }
    const base = process.env.CODEX_HOME
      ? expandHome(process.env.CODEX_HOME)
      : path.join(os.homedir(), ".codex");
    return [path.join(base, "sessions"), path.join(base, "archived_sessions")];
  }

  protected override checkInstalledFallback(): boolean {
    const base = process.env.CODEX_HOME
      ? expandHome(process.env.CODEX_HOME)
      : path.join(os.homedir(), ".codex");
    return safeExists(base);
  }

  async discoverSessions(_context?: AdapterContext): Promise<SessionDescriptor[]> {
    const descriptors: SessionDescriptor[] = [];
    for (const root of this.getDataRoots()) {
      const files = walkFilesSync(root, {
        maxDepth: 6,
        fileFilter: (_p, name) =>
          name.endsWith(".jsonl") ||
          name.endsWith(".jsonl.zst") ||
          name.endsWith(".jsonl.gz")
      });
      for (const filePath of files) {
        const nativeId = extractCodexSessionId(path.basename(filePath));
        const fmt = filePath.endsWith(".zst")
          ? "codex_jsonl_zst"
          : filePath.endsWith(".gz")
            ? "codex_jsonl_gz"
            : "codex_jsonl";
        const desc = buildFileDescriptor(this.agentId, nativeId, filePath, fmt);
        if (desc) descriptors.push(desc);
      }
    }
    return descriptors;
  }

  async parseDescriptor(desc: SessionDescriptor): Promise<ParsedSession[]> {
    const { records, warnings } = this.readJsonlFile(desc.source_path);
    let nativeSessionId = desc.native_session_id;
    let cwd: string | null = null;
    let createdAt: string | null = null;
    let updatedAt: string | null = null;
    let title: string | null = null;
    const touchedFiles = new Set<string>();
    const messages: Message[] = [];
    let seq = 0;

    // First pass: capture session_meta
    for (const rec of records) {
      const d = rec.data;
      const ts = toIsoTimestamp(d.timestamp);
      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }

      if (d.type === "session_meta" && d.payload && typeof d.payload === "object") {
        const p = d.payload as Record<string, unknown>;
        if (typeof p.id === "string" && p.id) nativeSessionId = p.id;
        else if (typeof p.session_id === "string" && p.session_id) nativeSessionId = p.session_id;
        if (typeof p.cwd === "string" && p.cwd) cwd = normalizePath(p.cwd);
        if (typeof p.title === "string" && p.title) title = p.title;
      } else if (d.type === "turn_context" && d.payload && typeof d.payload === "object") {
        const p = d.payload as Record<string, unknown>;
        if (!cwd && typeof p.cwd === "string" && p.cwd) {
          cwd = normalizePath(p.cwd);
        }
      }
    }

    const sessionId = this.makeSessionId(nativeSessionId);
    const seenToolCallIds = new Map<string, string>(); // call_id -> tool_name
    const seenEventTexts = new Set<string>(); // deduplicate duplicated event_msg + response_item

    for (const rec of records) {
      const d = rec.data;
      const topType = String(d.type ?? "");
      const ts = toIsoTimestamp(d.timestamp);
      const payload =
        d.payload && typeof d.payload === "object"
          ? (d.payload as Record<string, unknown>)
          : d;
      const subType = String(payload.type ?? "");

      if (topType === "response_item") {
        if (subType === "message" || subType === "user_message" || subType === "assistant_message") {
          const rawRole = String(
            payload.role ?? (subType === "user_message" ? "user" : "assistant")
          ).toLowerCase();
          const role =
            rawRole === "user"
              ? "user"
              : rawRole === "system" || rawRole === "developer"
                ? "system"
                : "assistant";
          const extracted = extractContentBlocks(payload.content ?? payload.text ?? payload.message);
          const text = this.cleanText(extracted.texts.join("\n"));
          if (text) {
            seenEventTexts.add(`${role}:${text.slice(0, 120)}`);
            messages.push({
              id: this.makeMessageId(nativeSessionId, `${rec.lineNumber}_${seq}`),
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
              metadata: { raw_type: `${topType}:${subType}` }
            });
          }
        } else if (subType === "function_call" || subType === "custom_tool_call") {
          const toolName = String(payload.name ?? payload.tool_name ?? "tool");
          const callId = typeof payload.call_id === "string" ? payload.call_id : "";
          if (callId) seenToolCallIds.set(callId, toolName);
          if (isSelfMcpTool(toolName)) continue;

          const args = payload.arguments ?? payload.input ?? "";
          extractFilePathsFromArgs(args, touchedFiles);
          const content =
            typeof args === "string" ? this.cleanText(args) : this.cleanText(JSON.stringify(args));
          messages.push({
            id: this.makeMessageId(nativeSessionId, `${rec.lineNumber}_${seq}`),
            session_id: sessionId,
            agent_id: this.agentId,
            seq: seq++,
            role: "assistant",
            message_type: "tool_call",
            content: content || `Called ${toolName}`,
            tool_name: toolName,
            parent_id: null,
            branch_id: null,
            timestamp: ts,
            metadata: { call_id: callId || undefined }
          });
        } else if (subType === "function_call_output" || subType === "custom_tool_call_output") {
          const callId = typeof payload.call_id === "string" ? payload.call_id : "";
          const toolName = (callId ? seenToolCallIds.get(callId) : null) ?? null;
          if (isSelfMcpTool(toolName)) continue;
          const out =
            typeof payload.output === "string"
              ? this.cleanText(payload.output)
              : this.cleanText(JSON.stringify(payload.output ?? ""));
          if (out) {
            messages.push({
              id: this.makeMessageId(nativeSessionId, `${rec.lineNumber}_${seq}`),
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
              metadata: { call_id: callId || undefined }
            });
          }
        }
      } else if (topType === "event_msg") {
        if (subType === "user_message" || subType === "agent_message") {
          const role = subType === "user_message" ? "user" : "assistant";
          const text = this.cleanText(String(payload.message ?? payload.text ?? ""));
          if (text && !seenEventTexts.has(`${role}:${text.slice(0, 120)}`)) {
            seenEventTexts.add(`${role}:${text.slice(0, 120)}`);
            messages.push({
              id: this.makeMessageId(nativeSessionId, `${rec.lineNumber}_${seq}`),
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
              metadata: { raw_type: `${topType}:${subType}` }
            });
          }
        } else if (subType === "exec_command_end" || subType === "patch_apply_end") {
          extractFilePathsFromArgs(payload, touchedFiles);
        }
      }
    }

    if (messages.length === 0) {
      return [];
    }

    const fallbackTs = toIsoTimestamp(desc.mtime_ms);
    return [
      {
        session: {
          id: sessionId,
          agent_id: this.agentId,
          native_session_id: nativeSessionId,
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

function extractCodexSessionId(filename: string): string {
  const stem = filename.replace(/\.jsonl(?:\.(?:zst|gz))?$/i, "");
  // rollout-2026-06-06T21-14-09-<uuid>
  const uuidMatch = stem.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
  );
  return uuidMatch?.[1] ?? stem;
}
