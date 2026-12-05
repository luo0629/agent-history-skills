import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JsonlStreamBase } from "../archetypes/jsonl-stream.js";
import {
  buildFileDescriptor,
  extractFilePathsFromArgs,
  inferTitleFromMessages,
  safeExists,
  walkFilesSync,
  type AdapterContext
} from "../base.js";
import type { Message, ParsedSession, SessionDescriptor } from "../../models/types.js";
import { normalizePath } from "../../utils/paths.js";
import { toIsoTimestamp } from "../../utils/timestamps.js";
import { isSelfMcpTool } from "../../utils/redaction.js";

export class CopilotCliAdapter extends JsonlStreamBase {
  readonly agentId = "copilot_cli";
  readonly displayName = "GitHub Copilot CLI";
  readonly maturity = "local_parse" as const;

  getDataRoots(): string[] {
    if (this.customDataDir) return [this.customDataDir];
    return [path.join(os.homedir(), ".copilot", "session-state")];
  }

  protected override checkInstalledFallback(): boolean {
    return safeExists(path.join(os.homedir(), ".copilot"));
  }

  async discoverSessions(_context?: AdapterContext): Promise<SessionDescriptor[]> {
    const descriptors: SessionDescriptor[] = [];
    for (const root of this.getDataRoots()) {
      const files = walkFilesSync(root, {
        maxDepth: 3,
        fileFilter: (_p, name) => name === "events.jsonl"
      });
      for (const filePath of files) {
        const sessionDir = path.dirname(filePath);
        const nativeId = path.basename(sessionDir);
        const workspaceYamlPath = path.join(sessionDir, "workspace.yaml");
        const desc = buildFileDescriptor(
          this.agentId,
          nativeId,
          filePath,
          "copilot_cli_jsonl",
          {
            workspaceYamlPath: safeExists(workspaceYamlPath) ? workspaceYamlPath : null
          }
        );
        if (desc) descriptors.push(desc);
      }
    }
    return descriptors;
  }

  async parseDescriptor(desc: SessionDescriptor): Promise<ParsedSession[]> {
    const { records, warnings } = this.readJsonlFile(desc.source_path);
    const wsMeta =
      typeof desc.extra?.workspaceYamlPath === "string"
        ? parseSimpleYaml(desc.extra.workspaceYamlPath)
        : {};

    let nativeSessionId = desc.native_session_id;
    let cwd: string | null = wsMeta.cwd
      ? normalizePath(wsMeta.cwd)
      : wsMeta.git_root
        ? normalizePath(wsMeta.git_root)
        : null;
    let createdAt: string | null = null;
    let updatedAt: string | null = null;
    const touchedFiles = new Set<string>();
    const messages: Message[] = [];
    let seq = 0;

    for (const rec of records) {
      const d = rec.data;
      const type = String(d.type ?? "");
      const data =
        d.data && typeof d.data === "object"
          ? (d.data as Record<string, unknown>)
          : d;
      if (type === "session.start" && typeof data.sessionId === "string" && data.sessionId) {
        nativeSessionId = data.sessionId;
      }
      if (!cwd && typeof data.cwd === "string" && data.cwd) {
        cwd = normalizePath(data.cwd);
      }
    }

    const sessionId = this.makeSessionId(nativeSessionId);

    for (const rec of records) {
      const d = rec.data;
      const type = String(d.type ?? "");
      const data =
        d.data && typeof d.data === "object"
          ? (d.data as Record<string, unknown>)
          : d;
      const ts = toIsoTimestamp(d.timestamp);
      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }
      const msgId = typeof d.id === "string" ? d.id : String(rec.lineNumber);
      const parentId = typeof d.parentId === "string" ? d.parentId : null;

      if (type === "user.message") {
        const text = this.cleanText(String(data.content ?? data.text ?? ""));
        if (text) {
          messages.push({
            id: this.makeMessageId(nativeSessionId, `${msgId}_${seq}`),
            session_id: sessionId,
            agent_id: this.agentId,
            seq: seq++,
            role: "user",
            message_type: "text",
            content: text,
            tool_name: null,
            parent_id: parentId,
            branch_id: null,
            timestamp: ts,
            metadata: {}
          });
        }
      } else if (type === "assistant.message") {
        const text = this.cleanText(String(data.content ?? data.text ?? ""));
        if (text) {
          messages.push({
            id: this.makeMessageId(nativeSessionId, `${msgId}_${seq}`),
            session_id: sessionId,
            agent_id: this.agentId,
            seq: seq++,
            role: "assistant",
            message_type: "text",
            content: text,
            tool_name: null,
            parent_id: parentId,
            branch_id: null,
            timestamp: ts,
            metadata: {}
          });
        }
      } else if (type === "tool.execution_start") {
        const toolName = String(data.toolName ?? data.name ?? "tool");
        if (isSelfMcpTool(toolName)) continue;
        const args = data.arguments ?? data.input ?? {};
        extractFilePathsFromArgs(args, touchedFiles);
        messages.push({
          id: this.makeMessageId(nativeSessionId, `${msgId}_${seq}`),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role: "assistant",
          message_type: "tool_call",
          content: this.cleanText(typeof args === "string" ? args : JSON.stringify(args)),
          tool_name: toolName,
          parent_id: parentId,
          branch_id: null,
          timestamp: ts,
          metadata: {}
        });
      } else if (type === "tool.execution_complete") {
        const toolName = String(data.toolName ?? data.name ?? "tool");
        if (isSelfMcpTool(toolName)) continue;
        const out = this.cleanText(String(data.output ?? data.result ?? ""));
        if (out) {
          messages.push({
            id: this.makeMessageId(nativeSessionId, `${msgId}_${seq}`),
            session_id: sessionId,
            agent_id: this.agentId,
            seq: seq++,
            role: "tool",
            message_type: "tool_result",
            content: out,
            tool_name: toolName,
            parent_id: parentId,
            branch_id: null,
            timestamp: ts,
            metadata: { exit_code: data.exitCode }
          });
        }
      } else if (
        type === "session.task_complete" ||
        type === "session.compaction_complete"
      ) {
        const sum = this.cleanText(String(data.summary ?? ""));
        if (sum) {
          messages.push({
            id: this.makeMessageId(nativeSessionId, `${msgId}_${seq}`),
            session_id: sessionId,
            agent_id: this.agentId,
            seq: seq++,
            role: "system",
            message_type: "summary",
            content: sum,
            tool_name: null,
            parent_id: parentId,
            branch_id: null,
            timestamp: ts,
            metadata: { raw_type: type }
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
          native_session_id: nativeSessionId,
          project_id: null,
          title: inferTitleFromMessages(messages),
          cwd,
          created_at: createdAt ?? fallbackTs,
          updated_at: updatedAt ?? fallbackTs,
          source_path: desc.source_path,
          source_format: desc.source_format,
          message_count: messages.length,
          touched_files: [...touchedFiles].slice(0, 100),
          branch_metadata: wsMeta.branch ? { git_branch: wsMeta.branch } : {}
        },
        messages,
        warnings
      }
    ];
  }
}

function parseSimpleYaml(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.+)$/);
      if (m?.[1] && m[2]) {
        out[m[1].trim()] = m[2].trim().replace(/^["']|["']$/g, "");
      }
    }
  } catch {
    // Ignore YAML read failure
  }
  return out;
}
