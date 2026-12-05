import os from "node:os";
import path from "node:path";
import {
  JsonlStreamBase,
  analyzeConversationTree,
  type TreeNode
} from "../archetypes/jsonl-stream.js";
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
import { decodeEncodedProjectDir, normalizePath } from "../../utils/paths.js";
import { toEpochMs, toIsoTimestamp } from "../../utils/timestamps.js";
import { isSelfMcpTool } from "../../utils/redaction.js";

export class PiAdapter extends JsonlStreamBase {
  readonly agentId = "pi";
  readonly displayName = "Pi Coding Agent";
  readonly maturity = "local_parse" as const;

  getDataRoots(): string[] {
    if (this.customDataDir) {
      return [this.customDataDir];
    }
    return [path.join(os.homedir(), ".pi", "agent", "sessions")];
  }

  protected override checkInstalledFallback(): boolean {
    return safeExists(path.join(os.homedir(), ".pi"));
  }

  async discoverSessions(_context?: AdapterContext): Promise<SessionDescriptor[]> {
    const descriptors: SessionDescriptor[] = [];
    for (const root of this.getDataRoots()) {
      const files = walkFilesSync(root, {
        maxDepth: 4,
        fileFilter: (_p, name) => name.endsWith(".jsonl")
      });
      for (const filePath of files) {
        const rel = path.relative(root, filePath).replace(/\\/g, "/");
        const encodedDir = rel.split("/")[0] ?? "";
        const stem = path.basename(filePath, ".jsonl");
        const uuidPart = stem.includes("_") ? stem.split("_").slice(1).join("_") : stem;
        const desc = buildFileDescriptor(
          this.agentId,
          uuidPart || stem,
          filePath,
          "pi_tree_jsonl",
          { encodedDir }
        );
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
    const touchedFiles = new Set<string>();
    const treeNodes: TreeNode[] = [];
    const rawMessages: Array<Message & { _nodeId?: string }> = [];
    const toolCallMap = new Map<string, string>();
    let seq = 0;

    // Header pass
    for (const rec of records) {
      const d = rec.data;
      if (d.type === "session") {
        if (typeof d.id === "string" && d.id) nativeSessionId = d.id;
        if (typeof d.cwd === "string" && d.cwd) cwd = normalizePath(d.cwd);
        const ts = toIsoTimestamp(d.timestamp);
        if (ts) createdAt = ts;
        break;
      }
    }

    if (!cwd && typeof desc.extra?.encodedDir === "string") {
      cwd = decodeEncodedProjectDir(desc.extra.encodedDir);
    }

    const sessionId = this.makeSessionId(nativeSessionId);

    for (const rec of records) {
      const d = rec.data;
      const type = String(d.type ?? "");
      const nodeId = typeof d.id === "string" ? d.id : `line_${rec.lineNumber}`;
      const parentId = typeof d.parentId === "string" ? d.parentId : null;
      const ts = toIsoTimestamp(d.timestamp);
      const tsMs = toEpochMs(d.timestamp) ?? rec.lineNumber;

      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }

      if (type === "session") {
        treeNodes.push({ id: nodeId, parentId: null, timestampMs: tsMs });
        continue;
      }

      if (type === "branch_summary" || type === "compaction") {
        const sumText = this.cleanText(String(d.summary ?? d.content ?? ""));
        if (sumText) {
          treeNodes.push({ id: nodeId, parentId, timestampMs: tsMs });
          rawMessages.push({
            id: this.makeMessageId(nativeSessionId, `${nodeId}_${seq}`),
            session_id: sessionId,
            agent_id: this.agentId,
            seq: seq++,
            role: "system",
            message_type: "summary",
            content: sumText,
            tool_name: null,
            parent_id: parentId,
            branch_id: null,
            timestamp: ts,
            metadata: { raw_type: type },
            _nodeId: nodeId
          });
        }
        continue;
      }

      if (type !== "message") continue;

      const msgObj =
        d.message && typeof d.message === "object"
          ? (d.message as Record<string, unknown>)
          : d;
      const rawRole = String(msgObj.role ?? "assistant").toLowerCase();
      const role =
        rawRole === "user"
          ? "user"
          : rawRole === "tool" || rawRole === "toolresult"
            ? "tool"
            : rawRole === "system"
              ? "system"
              : "assistant";

      treeNodes.push({ id: nodeId, parentId, timestampMs: tsMs });

      const extracted = extractContentBlocks(msgObj.content ?? msgObj.text);

      // Handle Pi toolResult message role directly
      if (role === "tool") {
        const toolName =
          typeof msgObj.toolName === "string"
            ? msgObj.toolName
            : typeof msgObj.toolCallId === "string"
              ? (toolCallMap.get(msgObj.toolCallId) ?? null)
              : null;
        if (isSelfMcpTool(toolName)) continue;
        const out = this.cleanText(extracted.texts.join("\n"));
        if (out) {
          rawMessages.push({
            id: this.makeMessageId(nativeSessionId, `${nodeId}_${seq}`),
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
            metadata: {},
            _nodeId: nodeId
          });
        }
        continue;
      }

      const text = this.cleanText(extracted.texts.join("\n"));
      if (text) {
        rawMessages.push({
          id: this.makeMessageId(nativeSessionId, `${nodeId}_${seq}`),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role,
          message_type: "text",
          content: text,
          tool_name: null,
          parent_id: parentId,
          branch_id: null,
          timestamp: ts,
          metadata: {},
          _nodeId: nodeId
        });
      }

      for (const tc of extracted.toolCalls) {
        if (tc.id) toolCallMap.set(tc.id, tc.name);
        if (isSelfMcpTool(tc.name)) continue;
        extractFilePathsFromArgs(tc.input, touchedFiles);
        rawMessages.push({
          id: this.makeMessageId(nativeSessionId, `${nodeId}_${seq}`),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role: "assistant",
          message_type: "tool_call",
          content:
            typeof tc.input === "string"
              ? this.cleanText(tc.input)
              : this.cleanText(JSON.stringify(tc.input)),
          tool_name: tc.name,
          parent_id: parentId,
          branch_id: null,
          timestamp: ts,
          metadata: { tool_call_id: tc.id },
          _nodeId: nodeId
        });
      }
    }

    if (rawMessages.length === 0) return [];

    const tree = analyzeConversationTree(treeNodes);
    const messages: Message[] = rawMessages.map(({ _nodeId, ...m }) => ({
      ...m,
      branch_id: _nodeId ? (tree.nodeBranchMap.get(_nodeId) ?? tree.activeBranchId) : null
    }));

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
          branch_metadata: {
            active_branch_id: tree.activeBranchId,
            branch_count: tree.branches.length,
            branches: tree.branches
          }
        },
        messages,
        warnings
      }
    ];
  }
}
