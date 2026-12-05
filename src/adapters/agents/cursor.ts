import fs from "node:fs";
import path from "node:path";
import { SqliteReadOnlyBase } from "../archetypes/sqlite-readonly.js";
import {
  buildFileDescriptor,
  extractFilePathsFromArgs,
  inferTitleFromMessages,
  safeExists,
  type AdapterContext
} from "../base.js";
import type { Message, ParsedSession, SessionDescriptor } from "../../models/types.js";
import { getAppDataDir, normalizePath } from "../../utils/paths.js";
import { toIsoTimestamp } from "../../utils/timestamps.js";
import { isSelfMcpTool } from "../../utils/redaction.js";
import { readVscodeWorkspaceFolder } from "./vscode-copilot.js";

export class CursorAdapter extends SqliteReadOnlyBase {
  readonly agentId = "cursor";
  readonly displayName = "Cursor";
  readonly maturity = "local_parse" as const;

  private getCursorUserDir(): string {
    if (this.customDataDir) return this.customDataDir;
    return path.join(getAppDataDir(), "Cursor", "User");
  }

  getDataRoots(): string[] {
    const userDir = this.getCursorUserDir();
    if (userDir.endsWith(".vscdb")) return [userDir];
    return [path.join(userDir, "globalStorage")];
  }

  protected override checkInstalledFallback(): boolean {
    return safeExists(this.getCursorUserDir());
  }

  async discoverSessions(_context?: AdapterContext): Promise<SessionDescriptor[]> {
    const descriptors: SessionDescriptor[] = [];
    const userDir = this.getCursorUserDir();
    const globalDb = userDir.endsWith(".vscdb")
      ? userDir
      : path.join(userDir, "globalStorage", "state.vscdb");

    if (safeExists(globalDb)) {
      const desc = buildFileDescriptor(
        this.agentId,
        "cursor_global_state",
        globalDb,
        "cursor_vscdb",
        { workspaceStorageDir: path.join(userDir, "workspaceStorage") }
      );
      if (desc) {
        try {
          const wal = `${globalDb}-wal`;
          if (safeExists(wal)) {
            const wst = fs.statSync(wal);
            desc.mtime_ms = Math.max(desc.mtime_ms, wst.mtimeMs);
            desc.file_size += wst.size;
          }
        } catch {
          // Ignore WAL stat race
        }
        descriptors.push(desc);
      }
    }

    return descriptors;
  }

  override async readSingleSession(
    desc: SessionDescriptor,
    nativeSessionId: string
  ): Promise<ParsedSession | null> {
    return this.withReadOnlyDb(desc.source_path, (db) => {
      const tables = this.getTableNames(db);
      if (!tables.has("cursorDiskKV")) return null;
      const row = db
        .prepare("SELECT value FROM cursorDiskKV WHERE key = ?")
        .get(`composerData:${nativeSessionId}`) as
        | { value: string | Uint8Array | null }
        | undefined;
      const composerData = row ? decodeKvJson(row.value) : null;
      if (!composerData) return null;

      const bubbleStmt = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
      const allBubblesFallbackStmt = db.prepare(
        "SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ? LIMIT 400"
      );

      return this.parseOneComposer(
        nativeSessionId,
        composerData,
        null,
        desc,
        bubbleStmt,
        allBubblesFallbackStmt,
        []
      );
    });
  }

  async parseDescriptor(desc: SessionDescriptor): Promise<ParsedSession[]> {
    const warnings: string[] = [];
    const wsStorageDir =
      typeof desc.extra?.workspaceStorageDir === "string"
        ? desc.extra.workspaceStorageDir
        : "";
    const composerToCwd = wsStorageDir
      ? this.buildComposerWorkspaceMap(wsStorageDir)
      : new Map<string, string>();

    return this.withReadOnlyDb(desc.source_path, (db) => {
      const tables = this.getTableNames(db);
      if (!tables.has("cursorDiskKV")) {
        warnings.push("Cursor state.vscdb missing 'cursorDiskKV' table (unsupported version).");
        return [];
      }

      // Use B-Tree range scan instead of LIKE so ~1GB state.vscdb never triggers a full table scan.
      // ASCII ':' is 58, ';' is 59.
      const composerRows = db
        .prepare(
          "SELECT key, value FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'"
        )
        .all() as Array<{ key: string; value: string | Uint8Array | null }>;

      // Pre-decode headers and sort by most recently updated first; cap to latest 200 composers per sync
      const decodedComposers: Array<{
        key: string;
        data: Record<string, unknown>;
        updatedMs: number;
      }> = [];
      for (const row of composerRows) {
        const data = decodeKvJson(row.value);
        if (!data) continue;
        const ts = Number(data.lastUpdatedAt ?? data.updatedAt ?? data.createdAt ?? 0);
        decodedComposers.push({ key: row.key, data, updatedMs: Number.isFinite(ts) ? ts : 0 });
      }
      decodedComposers.sort((a, b) => b.updatedMs - a.updatedMs);

      const bubbleStmt = db.prepare(
        "SELECT value FROM cursorDiskKV WHERE key = ?"
      );
      const allBubblesFallbackStmt = db.prepare(
        "SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ? LIMIT 200"
      );

      const parsedSessions: ParsedSession[] = [];

      for (const { key: rowKey, data: composerData } of decodedComposers.slice(0, 200)) {
        const composerId =
          typeof composerData.composerId === "string"
            ? composerData.composerId
            : rowKey.slice("composerData:".length);
        const parsed = this.parseOneComposer(
          composerId,
          composerData,
          composerToCwd.get(composerId) ?? null,
          desc,
          bubbleStmt,
          allBubblesFallbackStmt,
          warnings
        );
        if (parsed) parsedSessions.push(parsed);
      }

      return parsedSessions;
    });
  }

  private parseOneComposer(
    composerId: string,
    composerData: Record<string, unknown>,
    mappedCwd: string | null,
    desc: SessionDescriptor,
    bubbleStmt: { get: (...args: string[]) => unknown },
    allBubblesFallbackStmt: { all: (...args: string[]) => unknown[] },
    warnings: string[]
  ): ParsedSession | null {
    const sessionId = this.makeSessionId(composerId);
    const touchedFiles = new Set<string>();
    const messages: Message[] = [];
    let seq = 0;

    const headers = Array.isArray(composerData.fullConversationHeadersOnly)
      ? composerData.fullConversationHeadersOnly
      : [];

    const bubbleObjects: Array<Record<string, unknown>> = [];
    if (headers.length > 0) {
      for (const h of headers) {
        const bid =
          h && typeof h === "object"
            ? String((h as Record<string, unknown>).bubbleId ?? "")
            : typeof h === "string"
              ? h
              : "";
        if (!bid) continue;
        const bRow = bubbleStmt.get(`bubbleId:${composerId}:${bid}`) as
          | { value: string | Uint8Array | null }
          | undefined;
        const bObj = bRow ? decodeKvJson(bRow.value) : null;
        if (bObj) bubbleObjects.push(bObj);
      }
    } else if (Array.isArray(composerData.conversation)) {
      for (const item of composerData.conversation) {
        if (item && typeof item === "object") {
          bubbleObjects.push(item as Record<string, unknown>);
        }
      }
    } else {
      const bRows = allBubblesFallbackStmt.all(
        `bubbleId:${composerId}:`,
        `bubbleId:${composerId};`
      ) as Array<{ key: string; value: string | Uint8Array | null }>;
      for (const br of bRows) {
        const bObj = decodeKvJson(br.value);
        if (bObj) bubbleObjects.push(bObj);
      }
    }

    let createdAt = toIsoTimestamp(composerData.createdAt);
    let updatedAt = toIsoTimestamp(composerData.lastUpdatedAt ?? composerData.updatedAt);

    for (let i = 0; i < bubbleObjects.length; i++) {
      const b = bubbleObjects[i]!;
      const bType = b.type;
      const role =
        bType === 1 || String(b.role ?? "").toLowerCase() === "user"
          ? "user"
          : "assistant";
      const ts = toIsoTimestamp(b.createdAt ?? b.timestamp);
      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }

      const rawText =
        typeof b.text === "string" && b.text.trim()
          ? b.text
          : typeof b.rawText === "string" && b.rawText.trim()
            ? b.rawText
            : "";
      const text = this.cleanText(rawText);
      if (text) {
        messages.push({
          id: this.makeMessageId(composerId, `${String(b.bubbleId ?? i)}_${seq}`),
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

      if (b.toolFormerData && typeof b.toolFormerData === "object") {
        const tf = b.toolFormerData as Record<string, unknown>;
        const toolName = String(tf.name ?? tf.tool ?? "tool");
        if (!isSelfMcpTool(toolName)) {
          const rawArgs = tf.rawArgs ?? tf.params ?? "";
          extractFilePathsFromArgs(rawArgs, touchedFiles);
          const argStr = this.cleanText(
            typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs)
          );
          if (argStr || toolName) {
            messages.push({
              id: this.makeMessageId(composerId, `${String(b.bubbleId ?? i)}_tc_${seq}`),
              session_id: sessionId,
              agent_id: this.agentId,
              seq: seq++,
              role: "assistant",
              message_type: "tool_call",
              content: argStr || `Called ${toolName}`,
              tool_name: toolName,
              parent_id: null,
              branch_id: null,
              timestamp: ts,
              metadata: {}
            });
          }
        }
      }

      if (Array.isArray(b.relevantFiles)) {
        for (const f of b.relevantFiles) {
          if (typeof f === "string" && f.trim()) {
            touchedFiles.add(f.replace(/\\/g, "/"));
          }
        }
      }
    }

    if (messages.length === 0) return null;

    const cwd =
      mappedCwd ??
      (typeof composerData.workspacePath === "string"
        ? normalizePath(composerData.workspacePath)
        : null);

    return {
      session: {
        id: sessionId,
        agent_id: this.agentId,
        native_session_id: composerId,
        project_id: null,
        title:
          typeof composerData.name === "string" && composerData.name.trim()
            ? composerData.name.trim()
            : inferTitleFromMessages(messages),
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
    };
  }

  /**
   * Scan Cursor workspaceStorage/<hash>/(workspace.json + state.vscdb) to map composerIds -> folder path.
   */
  private buildComposerWorkspaceMap(wsStorageDir: string): Map<string, string> {
    const map = new Map<string, string>();
    if (!safeExists(wsStorageDir)) return map;

    let dirs: fs.Dirent[];
    try {
      dirs = fs.readdirSync(wsStorageDir, { withFileTypes: true });
    } catch {
      return map;
    }

    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const wsDir = path.join(wsStorageDir, d.name);
      const folder = readVscodeWorkspaceFolder(path.join(wsDir, "workspace.json"));
      if (!folder) continue;

      const wsDb = path.join(wsDir, "state.vscdb");
      if (!safeExists(wsDb)) continue;

      try {
        this.withReadOnlyDb(wsDb, (db) => {
          const tables = this.getTableNames(db);
          if (!tables.has("ItemTable")) return;
          const row = db
            .prepare("SELECT value FROM ItemTable WHERE key = 'composer.composerData'")
            .get() as { value?: string | Uint8Array } | undefined;
          const obj = row ? decodeKvJson(row.value ?? null) : null;
          const allComposers = Array.isArray(obj?.allComposers) ? obj.allComposers : [];
          for (const c of allComposers) {
            if (c && typeof c === "object") {
              const cid = (c as Record<string, unknown>).composerId;
              if (typeof cid === "string" && cid) {
                map.set(cid, folder);
              }
            }
          }
        });
      } catch {
        // Ignore individual workspace DB read errors
      }
    }

    return map;
  }
}

function decodeKvJson(value: string | Uint8Array | null): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  try {
    const str =
      typeof value === "string"
        ? value
        : Buffer.from(value).toString("utf8");
    const parsed = JSON.parse(str);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
