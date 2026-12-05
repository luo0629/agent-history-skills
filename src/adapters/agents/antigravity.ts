import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JsonlStreamBase } from "../archetypes/jsonl-stream.js";
import {
  buildFileDescriptor,
  extractContentBlocks,
  extractFilePathsFromArgs,
  inferTitleFromMessages,
  safeExists,
  type AdapterContext
} from "../base.js";
import type { Message, ParsedSession, SessionDescriptor } from "../../models/types.js";
import { commonDirectoryPrefix, normalizePath } from "../../utils/paths.js";
import { toIsoTimestamp } from "../../utils/timestamps.js";
import { isSelfMcpTool } from "../../utils/redaction.js";

export class AntigravityAdapter extends JsonlStreamBase {
  readonly agentId = "antigravity";
  readonly displayName = "Antigravity";
  readonly maturity = "local_parse" as const;

  getDataRoots(): string[] {
    if (this.customDataDir) return [this.customDataDir];
    return [path.join(os.homedir(), ".gemini", "antigravity", "brain")];
  }

  protected override checkInstalledFallback(): boolean {
    return safeExists(path.join(os.homedir(), ".gemini", "antigravity"));
  }

  async discoverSessions(_context?: AdapterContext): Promise<SessionDescriptor[]> {
    const descriptors: SessionDescriptor[] = [];
    for (const root of this.getDataRoots()) {
      if (!safeExists(root)) continue;
      let entries;
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const convId = entry.name;
        const directTranscript = path.join(
          root,
          convId,
          ".system_generated",
          "logs",
          "transcript.jsonl"
        );
        if (safeExists(directTranscript)) {
          const desc = buildFileDescriptor(
            this.agentId,
            convId,
            directTranscript,
            "antigravity_transcript_jsonl"
          );
          if (desc) descriptors.push(desc);
        }
      }
    }
    return descriptors;
  }

  async parseDescriptor(desc: SessionDescriptor): Promise<ParsedSession[]> {
    const { records, warnings } = this.readJsonlFile(desc.source_path);
    const nativeId = desc.native_session_id;
    const sessionId = this.makeSessionId(nativeId);
    let cwd: string | null = null;
    let title: string | null = null;
    let createdAt: string | null = null;
    let updatedAt: string | null = null;
    const touchedFiles = new Set<string>();
    const absolutePathsSeen: string[] = [];
    const messages: Message[] = [];
    let seq = 0;

    for (const rec of records) {
      const d = rec.data;
      const ts = toIsoTimestamp(d.timestamp ?? d.created_at ?? d.time);
      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }

      if (!cwd) {
        const rawCwd = d.cwd ?? d.workspace ?? d.workspace_path;
        if (typeof rawCwd === "string" && rawCwd.trim()) {
          cwd = normalizePath(rawCwd);
        }
      }
      if (!title && typeof d.title === "string" && d.title.trim()) {
        title = d.title.trim();
      }

      // Extract from Antigravity transcript entries (supports both role/content and type/payload variants)
      const rawRole = String(d.role ?? d.author ?? d.sender ?? "").toLowerCase();
      const rawType = String(d.type ?? d.event ?? d.kind ?? "").toLowerCase();

      if (rawType.includes("tool_call") || d.tool_name || d.toolName) {
        const toolName = String(d.tool_name ?? d.toolName ?? d.name ?? "tool");
        if (isSelfMcpTool(toolName)) continue;
        const args = d.arguments ?? d.args ?? d.input ?? {};
        extractFilePathsFromArgs(args, touchedFiles);
        collectAbsPaths(args, absolutePathsSeen);
        messages.push({
          id: this.makeMessageId(nativeId, `${rec.lineNumber}_${seq}`),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role: "assistant",
          message_type: "tool_call",
          content: this.cleanText(typeof args === "string" ? args : JSON.stringify(args)),
          tool_name: toolName,
          parent_id: null,
          branch_id: null,
          timestamp: ts,
          metadata: { raw_type: rawType || undefined }
        });
        continue;
      }

      if (rawType.includes("tool_result") || rawRole === "tool") {
        const toolName = typeof d.tool_name === "string" ? d.tool_name : null;
        if (isSelfMcpTool(toolName)) continue;
        const out = this.cleanText(
          typeof d.output === "string"
            ? d.output
            : typeof d.content === "string"
              ? d.content
              : JSON.stringify(d.result ?? d.output ?? "")
        );
        if (out) {
          messages.push({
            id: this.makeMessageId(nativeId, `${rec.lineNumber}_${seq}`),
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
        continue;
      }

      const role: "user" | "assistant" | "system" =
        rawRole === "user" || rawRole === "human" || rawType.includes("user")
          ? "user"
          : rawRole === "system" || rawType.includes("system")
            ? "system"
            : "assistant";

      const contentSource =
        d.content ??
        d.text ??
        d.message ??
        d.parts ??
        (d.payload && typeof d.payload === "object"
          ? (d.payload as Record<string, unknown>).content ??
            (d.payload as Record<string, unknown>).text
          : undefined);

      const extracted = extractContentBlocks(contentSource);
      const text = this.cleanText(extracted.texts.join("\n"));
      if (text) {
        messages.push({
          id: this.makeMessageId(nativeId, `${rec.lineNumber}_${seq}`),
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

      for (const tc of extracted.toolCalls) {
        if (isSelfMcpTool(tc.name)) continue;
        extractFilePathsFromArgs(tc.input, touchedFiles);
        collectAbsPaths(tc.input, absolutePathsSeen);
        messages.push({
          id: this.makeMessageId(nativeId, `${rec.lineNumber}_${seq}`),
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

      for (const tr of extracted.toolResults) {
        if (isSelfMcpTool(tr.toolName)) continue;
        const out = this.cleanText(tr.output);
        if (out) {
          messages.push({
            id: this.makeMessageId(nativeId, `${rec.lineNumber}_${seq}`),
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

    if (!cwd && absolutePathsSeen.length > 0) {
      // Filter out Antigravity's own .gemini/antigravity/brain paths when inferring project cwd
      const projectPaths = absolutePathsSeen.filter(
        (p) => !p.toLowerCase().includes("/.gemini/antigravity/")
      );
      if (projectPaths.length > 0) {
        cwd = commonDirectoryPrefix(projectPaths);
      }
    }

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

function collectAbsPaths(obj: unknown, out: string[]): void {
  const temp = new Set<string>();
  extractFilePathsFromArgs(obj, temp);
  for (const p of temp) {
    if (/^([a-zA-Z]:\/|\/)/.test(p)) {
      out.push(p);
    }
  }
}
