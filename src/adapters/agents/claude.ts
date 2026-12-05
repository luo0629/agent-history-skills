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

export class ClaudeAdapter extends JsonlStreamBase {
  readonly agentId = "claude";
  readonly displayName = "Claude Code";
  readonly maturity = "local_parse" as const;

  getDataRoots(): string[] {
    if (this.customDataDir) {
      return [this.customDataDir];
    }
    return [path.join(os.homedir(), ".claude", "projects")];
  }

  protected override checkInstalledFallback(): boolean {
    return safeExists(path.join(os.homedir(), ".claude"));
  }

  async discoverSessions(_context?: AdapterContext): Promise<SessionDescriptor[]> {
    const descriptors: SessionDescriptor[] = [];
    for (const root of this.getDataRoots()) {
      const files = walkFilesSync(root, {
        maxDepth: 5,
        fileFilter: (_p, name) => name.endsWith(".jsonl")
      });
      for (const filePath of files) {
        const rel = path.relative(root, filePath).replace(/\\/g, "/");
        const parts = rel.split("/");
        const encodedProjectDir = parts[0] ?? "";
        const isSubagent = parts.includes("subagents");
        const baseName = path.basename(filePath, ".jsonl");
        const nativeId = isSubagent
          ? `${parts[1] ?? "parent"}__sub__${baseName}`
          : baseName;

        const desc = buildFileDescriptor(
          this.agentId,
          nativeId,
          filePath,
          isSubagent ? "claude_subagent_jsonl" : "claude_jsonl",
          { encodedProjectDir, isSubagent }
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
    let title: string | null = null;
    let createdAt: string | null = null;
    let updatedAt: string | null = null;
    let gitBranch: string | null = null;
    const touchedFiles = new Set<string>();
    const treeNodes: TreeNode[] = [];
    const rawMessages: Array<Message & { _nodeId?: string }> = [];
    const toolUseIdToName = new Map<string, string>();
    let seq = 0;

    // Pre-scan metadata
    for (const rec of records) {
      const d = rec.data;
      if (typeof d.sessionId === "string" && d.sessionId && !desc.extra?.isSubagent) {
        nativeSessionId = d.sessionId;
      }
      if (!cwd && typeof d.cwd === "string" && d.cwd) {
        cwd = normalizePath(d.cwd);
      }
      if (!gitBranch && typeof d.gitBranch === "string" && d.gitBranch) {
        gitBranch = d.gitBranch;
      }
      const ts = toIsoTimestamp(d.timestamp);
      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }
    }

    if (!cwd && typeof desc.extra?.encodedProjectDir === "string") {
      cwd = decodeEncodedProjectDir(desc.extra.encodedProjectDir);
    }

    const sessionId = this.makeSessionId(nativeSessionId);

    for (const rec of records) {
      const d = rec.data;
      const type = String(d.type ?? "").toLowerCase();
      const uuid = typeof d.uuid === "string" ? d.uuid : `line_${rec.lineNumber}`;
      const parentUuid = typeof d.parentUuid === "string" ? d.parentUuid : null;
      const ts = toIsoTimestamp(d.timestamp);
      const tsMs = toEpochMs(d.timestamp) ?? rec.lineNumber;

      if (type === "summary") {
        const sumText = this.cleanText(String(d.summary ?? ""));
        if (sumText) {
          if (!title) title = sumText.slice(0, 100);
          rawMessages.push({
            id: this.makeMessageId(nativeSessionId, `${uuid}_${seq}`),
            session_id: sessionId,
            agent_id: this.agentId,
            seq: seq++,
            role: "system",
            message_type: "summary",
            content: sumText,
            tool_name: null,
            parent_id: parentUuid,
            branch_id: null,
            timestamp: ts,
            metadata: { raw_type: "summary" },
            _nodeId: uuid
          });
          treeNodes.push({ id: uuid, parentId: parentUuid, timestampMs: tsMs });
        }
        continue;
      }

      if (type !== "user" && type !== "assistant" && type !== "system") {
        continue;
      }

      const msgObj =
        d.message && typeof d.message === "object"
          ? (d.message as Record<string, unknown>)
          : d;
      const role =
        type === "user"
          ? "user"
          : type === "system"
            ? "system"
            : "assistant";
      const extracted = extractContentBlocks(msgObj.content ?? msgObj.text);

      treeNodes.push({ id: uuid, parentId: parentUuid, timestampMs: tsMs });

      const text = this.cleanText(extracted.texts.join("\n"));
      if (text) {
        rawMessages.push({
          id: this.makeMessageId(nativeSessionId, `${uuid}_${seq}`),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role,
          message_type: "text",
          content: text,
          tool_name: null,
          parent_id: parentUuid,
          branch_id: null,
          timestamp: ts,
          metadata: {
            is_sidechain: Boolean(d.isSidechain),
            git_branch: gitBranch ?? undefined
          },
          _nodeId: uuid
        });
      }

      for (const tc of extracted.toolCalls) {
        if (tc.id) toolUseIdToName.set(tc.id, tc.name);
        if (isSelfMcpTool(tc.name)) continue;
        extractFilePathsFromArgs(tc.input, touchedFiles);
        const content =
          typeof tc.input === "string"
            ? this.cleanText(tc.input)
            : this.cleanText(JSON.stringify(tc.input));
        rawMessages.push({
          id: this.makeMessageId(nativeSessionId, `${uuid}_${seq}`),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role: "assistant",
          message_type: "tool_call",
          content: content || `Called ${tc.name}`,
          tool_name: tc.name,
          parent_id: parentUuid,
          branch_id: null,
          timestamp: ts,
          metadata: { tool_use_id: tc.id },
          _nodeId: uuid
        });
      }

      for (const tr of extracted.toolResults) {
        const resolvedTool =
          tr.toolName ?? (tr.toolUseId ? toolUseIdToName.get(tr.toolUseId) : undefined) ?? null;
        if (isSelfMcpTool(resolvedTool)) continue;
        const out = this.cleanText(tr.output);
        if (out) {
          rawMessages.push({
            id: this.makeMessageId(nativeSessionId, `${uuid}_${seq}`),
            session_id: sessionId,
            agent_id: this.agentId,
            seq: seq++,
            role: "tool",
            message_type: "tool_result",
            content: out,
            tool_name: resolvedTool,
            parent_id: parentUuid,
            branch_id: null,
            timestamp: ts,
            metadata: { tool_use_id: tr.toolUseId },
            _nodeId: uuid
          });
        }
      }
    }

    if (rawMessages.length === 0) {
      return [];
    }

    const tree = analyzeConversationTree(treeNodes);
    const messages: Message[] = rawMessages.map(({ _nodeId, ...msg }) => ({
      ...msg,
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
          title: title ?? inferTitleFromMessages(messages),
          cwd,
          created_at: createdAt ?? fallbackTs,
          updated_at: updatedAt ?? fallbackTs,
          source_path: desc.source_path,
          source_format: desc.source_format,
          message_count: messages.length,
          touched_files: [...touchedFiles].slice(0, 100),
          branch_metadata:
            tree.branches.length > 1
              ? { active_branch_id: tree.activeBranchId, branches: tree.branches }
              : {}
        },
        messages,
        warnings
      }
    ];
  }
}
