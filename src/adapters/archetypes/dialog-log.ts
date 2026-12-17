import { JsonlStreamBase } from "./jsonl-stream.js";
import { extractContentBlocks, extractFilePathsFromArgs, inferTitleFromMessages } from "../base.js";
import type { Message, ParsedSession, SessionDescriptor } from "../../models/types.js";
import { normalizePath } from "../../utils/paths.js";
import { isSelfMcpTool } from "../../utils/redaction.js";
import { toIsoTimestamp } from "../../utils/timestamps.js";

export type LogEvent = Record<string, unknown>;

export function asRecord(value: unknown): LogEvent | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as LogEvent : undefined;
}

export interface DialogTurn {
  role: "user" | "assistant";
  content: unknown;
  time: unknown;
  parentId?: string;
}

interface DialogMetadata {
  nativeId: string;
  namespace?: string;
  cwd: unknown;
  title?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
  leaf?: string;
}

export class IncompleteLogError extends Error {}

/** One native session per file. Adapters select visible turns before extracting any text. */
export abstract class DialogLogAdapter extends JsonlStreamBase {
  protected readLog(desc: SessionDescriptor) {
    const { records, warnings, failed } = this.readJsonlFile(desc.source_path);
    if (failed || !records.length) throw new IncompleteLogError(warnings[0] ?? "Empty session log");
    return { events: records.map((r) => r.data), warnings };
  }

  override async readSingleSession(desc: SessionDescriptor, nativeId: string) {
    try {
      const [parsed] = await this.parseDescriptor(desc);
      return parsed?.session.native_session_id === nativeId ? parsed : null;
    } catch (err) {
      // A writer may be midway through a frame. Don't fail unrelated handoff sessions.
      if (err instanceof IncompleteLogError) return null;
      throw err;
    }
  }

  protected buildDialog(
    desc: SessionDescriptor, meta: DialogMetadata, turns: DialogTurn[], warnings: string[]
  ): ParsedSession[] {
    const key = (meta.namespace ?? "") + meta.nativeId;
    const sessionId = this.makeSessionId(key);
    const messages: Message[] = [];
    const files = new Set<string>();
    for (const turn of turns) {
      const timestamp = toIsoTimestamp(turn.time);
      const add = (content: string, tool: string | null = null) => {
        const seq = messages.length;
        messages.push({
          id: this.makeMessageId(key, seq), session_id: sessionId, agent_id: this.agentId,
          seq, role: turn.role, message_type: tool ? "tool_call" : "text", content,
          tool_name: tool, parent_id: turn.parentId ?? null, branch_id: meta.leaf ?? null,
          timestamp, metadata: {}
        });
      };
      // Never flatten a tool result, reasoning block or attachment into user text.
      const content = Array.isArray(turn.content)
        ? turn.content.filter((b) => typeof b === "string" || ["text", "tool_use", "tool_call"].includes(b?.type))
        : typeof turn.content === "string" ? turn.content : [];
      const { texts, toolCalls } = extractContentBlocks(content);
      const text = this.cleanText(texts.join("\n"));
      if (text) add(text);
      if (turn.role !== "assistant") continue;
      for (const { name, input } of toolCalls) {
        if (isSelfMcpTool(name)) continue;
        extractFilePathsFromArgs(input, files);
        add(this.cleanText(typeof input === "string" ? input : JSON.stringify(input)), name);
      }
    }
    if (!messages.some((m) => m.message_type === "text")) return [];
    const fallback = toIsoTimestamp(desc.mtime_ms);
    return [{
      session: {
        id: sessionId, agent_id: this.agentId, native_session_id: meta.nativeId, project_id: null,
        title: meta.title || inferTitleFromMessages(messages),
        cwd: typeof meta.cwd === "string" && meta.cwd.trim() ? normalizePath(meta.cwd) : null,
        created_at: toIsoTimestamp(meta.createdAt) ?? messages[0]?.timestamp ?? fallback,
        updated_at: toIsoTimestamp(meta.updatedAt) ?? messages.at(-1)?.timestamp ?? fallback,
        source_path: desc.source_path, source_format: desc.source_format,
        message_count: messages.length, touched_files: [...files].slice(0, 100),
        branch_metadata: meta.leaf ? { active_branch_id: meta.leaf } : {}
      },
      messages, warnings
    }];
  }
}
