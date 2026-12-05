import fs from "node:fs";
import path from "node:path";
import { JsonlStreamBase } from "../archetypes/jsonl-stream.js";
import {
  buildFileDescriptor,
  inferTitleFromMessages,
  safeExists,
  walkFilesSync,
  type AdapterContext
} from "../base.js";
import type { Message, ParsedSession, SessionDescriptor } from "../../models/types.js";
import { getAppDataDir, normalizePath } from "../../utils/paths.js";
import { toIsoTimestamp } from "../../utils/timestamps.js";

export class VsCodeCopilotAdapter extends JsonlStreamBase {
  readonly agentId = "vscode_copilot";
  readonly displayName = "VS Code Copilot Chat";
  readonly maturity = "local_parse" as const;

  getDataRoots(): string[] {
    if (this.customDataDir) return [this.customDataDir];
    const appData = getAppDataDir();
    return [
      path.join(appData, "Code", "User", "workspaceStorage"),
      path.join(appData, "Code - Insiders", "User", "workspaceStorage")
    ];
  }

  protected override checkInstalledFallback(): boolean {
    const appData = getAppDataDir();
    return safeExists(
      path.join(appData, "Code", "User", "globalStorage", "github.copilot-chat")
    );
  }

  async discoverSessions(_context?: AdapterContext): Promise<SessionDescriptor[]> {
    const descriptors: SessionDescriptor[] = [];
    for (const root of this.getDataRoots()) {
      if (!safeExists(root)) continue;
      const files = walkFilesSync(root, {
        maxDepth: 3,
        fileFilter: (filePath, name) => {
          const parent = path.basename(path.dirname(filePath));
          return (
            parent === "chatSessions" &&
            (name.endsWith(".jsonl") || name.endsWith(".json"))
          );
        }
      });

      for (const filePath of files) {
        const wsDir = path.dirname(path.dirname(filePath));
        const wsHash = path.basename(wsDir);
        const wsCwd = readVscodeWorkspaceFolder(path.join(wsDir, "workspace.json"));
        const base = path.basename(filePath).replace(/\.jsonl?$/i, "");
        const desc = buildFileDescriptor(
          this.agentId,
          `${wsHash}_${base}`,
          filePath,
          filePath.endsWith(".jsonl")
            ? "vscode_copilot_jsonl"
            : "vscode_copilot_json",
          { cwd: wsCwd }
        );
        if (desc) descriptors.push(desc);
      }
    }
    return descriptors;
  }

  async parseDescriptor(desc: SessionDescriptor): Promise<ParsedSession[]> {
    const cwd = typeof desc.extra?.cwd === "string" ? desc.extra.cwd : null;

    if (desc.source_format === "vscode_copilot_json") {
      return this.parseLegacyJson(desc, cwd);
    }

    const { records, warnings } = this.readJsonlFile(desc.source_path);
    let nativeSessionId = desc.native_session_id;
    let createdAt: string | null = null;
    let updatedAt: string | null = null;
    let title: string | null = null;
    const messages: Message[] = [];
    let seq = 0;

    for (const rec of records) {
      const d = rec.data;
      const kind = String(d.kind ?? d.type ?? "").toLowerCase();
      const ts = toIsoTimestamp(d.timestamp ?? d.creationTime ?? d.creationDate);
      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }

      if (kind === "session.start" || typeof d.sessionId === "string") {
        if (typeof d.sessionId === "string" && d.sessionId) {
          nativeSessionId = d.sessionId;
        }
        if (typeof d.customTitle === "string" && d.customTitle) {
          title = d.customTitle;
        }
      }

      if (kind === "user.message" || kind === "request") {
        const msgObj = (d.message as Record<string, unknown> | undefined) ?? d;
        const text = this.cleanText(String(msgObj.text ?? msgObj.content ?? ""));
        if (text) {
          messages.push({
            id: this.makeMessageId(nativeSessionId, `${rec.lineNumber}_${seq}`),
            session_id: this.makeSessionId(nativeSessionId),
            agent_id: this.agentId,
            seq: seq++,
            role: "user",
            message_type: "text",
            content: text,
            tool_name: null,
            parent_id: null,
            branch_id: null,
            timestamp: ts,
            metadata: {}
          });
        }
      } else if (kind === "assistant.message" || kind === "response") {
        const msgObj = (d.message as Record<string, unknown> | undefined) ?? d;
        const text = this.cleanText(
          String(msgObj.text ?? msgObj.content ?? extractResponseText(d.response))
        );
        if (text) {
          messages.push({
            id: this.makeMessageId(nativeSessionId, `${rec.lineNumber}_${seq}`),
            session_id: this.makeSessionId(nativeSessionId),
            agent_id: this.agentId,
            seq: seq++,
            role: "assistant",
            message_type: "text",
            content: text,
            tool_name: null,
            parent_id: null,
            branch_id: null,
            timestamp: ts,
            metadata: {}
          });
        }
      } else if (Array.isArray(d.requests)) {
        // Sometimes JSONL contains a full snapshot object on one line
        const fromSnap = this.extractFromRequestsObject(
          d,
          nativeSessionId,
          cwd,
          desc,
          warnings
        );
        if (fromSnap.length > 0) return fromSnap;
      }
    }

    if (messages.length === 0) return [];
    const fallbackTs = toIsoTimestamp(desc.mtime_ms);
    return [
      {
        session: {
          id: this.makeSessionId(nativeSessionId),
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
          touched_files: [],
          branch_metadata: {}
        },
        messages,
        warnings
      }
    ];
  }

  private parseLegacyJson(
    desc: SessionDescriptor,
    cwd: string | null
  ): ParsedSession[] {
    try {
      const raw = fs.readFileSync(desc.source_path, "utf8");
      const data = JSON.parse(raw) as Record<string, unknown>;
      return this.extractFromRequestsObject(
        data,
        typeof data.sessionId === "string" ? data.sessionId : desc.native_session_id,
        cwd,
        desc,
        []
      );
    } catch (err) {
      return [];
    }
  }

  private extractFromRequestsObject(
    data: Record<string, unknown>,
    nativeSessionId: string,
    cwd: string | null,
    desc: SessionDescriptor,
    warnings: string[]
  ): ParsedSession[] {
    const requests = Array.isArray(data.requests) ? data.requests : [];
    const sessionId = this.makeSessionId(nativeSessionId);
    const messages: Message[] = [];
    let seq = 0;
    const createdAt = toIsoTimestamp(data.creationDate ?? desc.mtime_ms);
    let updatedAt = toIsoTimestamp(data.lastMessageDate ?? desc.mtime_ms);

    for (let i = 0; i < requests.length; i++) {
      const req = requests[i];
      if (!req || typeof req !== "object") continue;
      const r = req as Record<string, unknown>;
      const ts = toIsoTimestamp(r.timestamp) ?? updatedAt;
      if (ts && (!updatedAt || ts > updatedAt)) updatedAt = ts;

      const userObj = r.message as Record<string, unknown> | undefined;
      const userText = this.cleanText(
        typeof userObj === "string"
          ? userObj
          : String(userObj?.text ?? "")
      );
      if (userText) {
        messages.push({
          id: this.makeMessageId(nativeSessionId, `u_${i}_${seq}`),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role: "user",
          message_type: "text",
          content: userText,
          tool_name: null,
          parent_id: null,
          branch_id: null,
          timestamp: ts,
          metadata: {}
        });
      }

      const respText = this.cleanText(extractResponseText(r.response));
      if (respText) {
        messages.push({
          id: this.makeMessageId(nativeSessionId, `a_${i}_${seq}`),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role: "assistant",
          message_type: "text",
          content: respText,
          tool_name: null,
          parent_id: null,
          branch_id: null,
          timestamp: ts,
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
          native_session_id: nativeSessionId,
          project_id: null,
          title:
            typeof data.customTitle === "string" && data.customTitle
              ? data.customTitle
              : inferTitleFromMessages(messages),
          cwd,
          created_at: createdAt,
          updated_at: updatedAt,
          source_path: desc.source_path,
          source_format: desc.source_format,
          message_count: messages.length,
          touched_files: [],
          branch_metadata: {}
        },
        messages,
        warnings
      }
    ];
  }
}

function extractResponseText(response: unknown): string {
  if (!response) return "";
  if (typeof response === "string") return response;
  if (Array.isArray(response)) {
    const parts: string[] = [];
    for (const item of response) {
      if (typeof item === "string") parts.push(item);
      else if (item && typeof item === "object") {
        const o = item as Record<string, unknown>;
        if (typeof o.value === "string") parts.push(o.value);
        else if (typeof o.text === "string") parts.push(o.text);
      }
    }
    return parts.join("\n");
  }
  if (typeof response === "object") {
    const o = response as Record<string, unknown>;
    if (typeof o.value === "string") return o.value;
    if (typeof o.text === "string") return o.text;
  }
  return "";
}

export function readVscodeWorkspaceFolder(workspaceJsonPath: string): string | null {
  try {
    if (!safeExists(workspaceJsonPath)) return null;
    const raw = fs.readFileSync(workspaceJsonPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const folder = parsed.folder ?? parsed.workspace;
    if (typeof folder === "string" && folder) {
      return normalizePath(folder);
    }
  } catch {
    // Ignore malformed workspace.json
  }
  return null;
}
