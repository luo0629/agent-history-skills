import path from "node:path";
import { JsonDocumentBase } from "../archetypes/json-document.js";
import {
  buildFileDescriptor,
  extractContentBlocks,
  extractFilePathsFromArgs,
  inferTitleFromMessages,
  safeExists,
  type AdapterContext
} from "../base.js";
import type {
  AgentConfigEntry,
  Message,
  ParsedSession,
  SessionDescriptor
} from "../../models/types.js";
import { getAppDataDir, normalizePath } from "../../utils/paths.js";
import { toIsoTimestamp } from "../../utils/timestamps.js";
import { isSelfMcpTool } from "../../utils/redaction.js";
import fs from "node:fs";

class ClineFamilyAdapter extends JsonDocumentBase {
  readonly agentId: string;
  readonly displayName: string;
  readonly maturity = "local_parse" as const;
  private readonly extensionId: string;

  constructor(
    options: { agentId: string; displayName: string; extensionId: string },
    config?: AgentConfigEntry
  ) {
    super(config);
    this.agentId = options.agentId;
    this.displayName = options.displayName;
    this.extensionId = options.extensionId;
  }

  getDataRoots(): string[] {
    if (this.customDataDir) return [this.customDataDir];
    const appData = getAppDataDir();
    const editors = ["Code", "Code - Insiders", "Cursor", "Windsurf"];
    return editors.map((ed) =>
      path.join(appData, ed, "User", "globalStorage", this.extensionId)
    );
  }

  async discoverSessions(_context?: AdapterContext): Promise<SessionDescriptor[]> {
    const descriptors: SessionDescriptor[] = [];

    for (const root of this.getDataRoots()) {
      if (!safeExists(root)) continue;
      const hostEditor = path.basename(path.dirname(path.dirname(path.dirname(root))));
      const historyMap = this.loadTaskHistoryIndex(
        path.join(root, "state", "taskHistory.json")
      );

      const tasksDir = path.join(root, "tasks");
      if (!safeExists(tasksDir)) continue;

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(tasksDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const taskId = entry.name;
        const taskDir = path.join(tasksDir, taskId);
        const apiHistory = path.join(taskDir, "api_conversation_history.json");
        const uiHistory = path.join(taskDir, "ui_messages.json");
        const primaryFile = safeExists(apiHistory)
          ? apiHistory
          : safeExists(uiHistory)
            ? uiHistory
            : null;
        if (!primaryFile) continue;

        const meta = historyMap.get(taskId);
        const desc = buildFileDescriptor(
          this.agentId,
          `${hostEditor.toLowerCase()}_${taskId}`,
          primaryFile,
          primaryFile.endsWith("api_conversation_history.json")
            ? `${this.agentId}_api_json`
            : `${this.agentId}_ui_json`,
          {
            taskId,
            title: meta?.task ?? null,
            cwd: meta?.cwd ?? null,
            createdAt: meta?.ts ?? null
          }
        );
        if (desc) descriptors.push(desc);
      }
    }

    return descriptors;
  }

  private loadTaskHistoryIndex(
    filePath: string
  ): Map<string, { task?: string; cwd?: string; ts?: number }> {
    const map = new Map<string, { task?: string; cwd?: string; ts?: number }>();
    if (!safeExists(filePath)) return map;
    const { data } = this.readJsonFile(filePath);
    if (!Array.isArray(data)) return map;
    for (const item of data) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === "string" ? obj.id : String(obj.id ?? "");
      if (!id) continue;
      const cwd =
        typeof obj.cwdOnTaskInitialization === "string"
          ? obj.cwdOnTaskInitialization
          : typeof obj.workspace === "string"
            ? obj.workspace
            : typeof obj.cwd === "string"
              ? obj.cwd
              : undefined;
      map.set(id, {
        task: typeof obj.task === "string" ? obj.task : undefined,
        cwd: cwd ? normalizePath(cwd) : undefined,
        ts: typeof obj.ts === "number" ? obj.ts : undefined
      });
    }
    return map;
  }

  async parseDescriptor(desc: SessionDescriptor): Promise<ParsedSession[]> {
    const { data, warning } = this.readJsonFile(desc.source_path);
    if (!Array.isArray(data)) return [];
    const warnings = warning ? [warning] : [];

    const nativeId = desc.native_session_id;
    const sessionId = this.makeSessionId(nativeId);
    const touchedFiles = new Set<string>();
    const messages: Message[] = [];
    let seq = 0;
    let createdAt = toIsoTimestamp(desc.extra?.createdAt ?? desc.mtime_ms);
    let updatedAt = toIsoTimestamp(desc.mtime_ms);

    const isUiFormat = desc.source_format.endsWith("_ui_json");

    for (let i = 0; i < data.length; i++) {
      const item = data[i];
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const ts = toIsoTimestamp(obj.ts ?? obj.timestamp);
      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }

      if (isUiFormat) {
        const text = this.cleanText(String(obj.text ?? ""));
        if (!text) continue;
        const type = String(obj.type ?? "");
        const say = String(obj.say ?? "");
        const role =
          say === "user_feedback" || type === "ask" ? "user" : "assistant";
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
          metadata: { say, ask: obj.ask }
        });
      } else {
        const rawRole = String(obj.role ?? "assistant").toLowerCase();
        const role = rawRole === "user" ? "user" : "assistant";
        const extracted = extractContentBlocks(obj.content);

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
    }

    if (messages.length === 0) return [];
    const title =
      typeof desc.extra?.title === "string" && desc.extra.title
        ? desc.extra.title.slice(0, 100)
        : inferTitleFromMessages(messages);
    const cwd = typeof desc.extra?.cwd === "string" ? desc.extra.cwd : null;

    return [
      {
        session: {
          id: sessionId,
          agent_id: this.agentId,
          native_session_id: nativeId,
          project_id: null,
          title,
          cwd,
          created_at: createdAt,
          updated_at: updatedAt,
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

export class ClineAdapter extends ClineFamilyAdapter {
  constructor(config?: AgentConfigEntry) {
    super(
      {
        agentId: "cline",
        displayName: "Cline",
        extensionId: "saoudrizwan.claude-dev"
      },
      config
    );
  }
}

export class RooCodeAdapter extends ClineFamilyAdapter {
  constructor(config?: AgentConfigEntry) {
    super(
      {
        agentId: "roo_code",
        displayName: "Roo Code",
        extensionId: "rooveterinaryinc.roo-cline"
      },
      config
    );
  }
}
