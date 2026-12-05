import fs from "node:fs";
import os from "node:os";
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
import { getLocalDataDir, normalizePath } from "../../utils/paths.js";
import { toIsoTimestamp } from "../../utils/timestamps.js";
import { isSelfMcpTool } from "../../utils/redaction.js";

/**
 * OpenCode SQLite adapter.
 * SECURITY: Strictly queries only whitelisted session tables (project, session, message, part, session_entry).
 * Never queries account, control_account, or session_share tables, and never reads auth.json.
 */
export class OpenCodeAdapter extends SqliteReadOnlyBase {
  readonly agentId = "opencode";
  readonly displayName = "OpenCode";
  readonly maturity = "local_parse" as const;

  getDataRoots(): string[] {
    if (this.customDataDir) {
      return [this.customDataDir];
    }
    const candidates = [
      path.join(os.homedir(), ".local", "share", "opencode"),
      path.join(getLocalDataDir(), "opencode")
    ];
    return Array.from(new Set(candidates));
  }

  async discoverSessions(_context?: AdapterContext): Promise<SessionDescriptor[]> {
    const descriptors: SessionDescriptor[] = [];
    for (const root of this.getDataRoots()) {
      const dbFile = root.endsWith(".db") ? root : path.join(root, "opencode.db");
      if (!safeExists(dbFile)) continue;

      // Also factor in WAL mtime so live writes invalidate the descriptor cache
      let effectiveMtime = 0;
      let effectiveSize = 0;
      try {
        const st = fs.statSync(dbFile);
        effectiveMtime = st.mtimeMs;
        effectiveSize = st.size;
        const wal = `${dbFile}-wal`;
        if (safeExists(wal)) {
          const wst = fs.statSync(wal);
          effectiveMtime = Math.max(effectiveMtime, wst.mtimeMs);
          effectiveSize += wst.size;
        }
      } catch {
        continue;
      }

      const desc = buildFileDescriptor(this.agentId, "opencode_db", dbFile, "opencode_sqlite");
      if (desc) {
        desc.mtime_ms = effectiveMtime;
        desc.file_size = effectiveSize;
        descriptors.push(desc);
      }
    }
    return descriptors;
  }

  async parseDescriptor(desc: SessionDescriptor): Promise<ParsedSession[]> {
    const warnings: string[] = [];

    return this.withReadOnlyDb(desc.source_path, (db) => {
      const tables = this.getTableNames(db);
      if (!tables.has("session")) {
        warnings.push("OpenCode database missing expected 'session' table.");
        return [];
      }

      const projectMap = new Map<string, string>();
      if (tables.has("project")) {
        const projRows = db
          .prepare("SELECT id, worktree FROM project")
          .all() as Array<{ id: string; worktree: string | null }>;
        for (const p of projRows) {
          if (p.worktree) projectMap.set(p.id, normalizePath(p.worktree));
        }
      }

      const sesRows = db
        .prepare(
          "SELECT id, project_id, parent_id, title, directory, time_created, time_updated FROM session ORDER BY time_updated DESC"
        )
        .all() as Array<{
        id: string;
        project_id: string | null;
        parent_id: string | null;
        title: string | null;
        directory: string | null;
        time_created: number | null;
        time_updated: number | null;
      }>;

      const hasMessageTable = tables.has("message");
      const hasPartTable = tables.has("part");
      const hasSessionEntry = tables.has("session_entry");

      const msgStmt = hasMessageTable
        ? db.prepare(
            "SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC"
          )
        : null;
      const partStmt = hasPartTable
        ? db.prepare(
            "SELECT id, message_id, time_created, data FROM part WHERE session_id = ? ORDER BY time_created ASC"
          )
        : null;
      const entryStmt = hasSessionEntry
        ? db.prepare(
            "SELECT id, type, time_created, data FROM session_entry WHERE session_id = ? ORDER BY time_created ASC"
          )
        : null;

      const parsedSessions: ParsedSession[] = [];

      for (const s of sesRows) {
        const sessionId = this.makeSessionId(s.id);
        const touchedFiles = new Set<string>();
        const messages: Message[] = [];
        let seq = 0;

        if (msgStmt && partStmt) {
          const msgRows = msgStmt.all(s.id) as Array<{
            id: string;
            time_created: number | null;
            data: string;
          }>;
          const partRows = partStmt.all(s.id) as Array<{
            id: string;
            message_id: string;
            time_created: number | null;
            data: string;
          }>;

          const partsByMsg = new Map<string, typeof partRows>();
          for (const p of partRows) {
            const list = partsByMsg.get(p.message_id) ?? [];
            list.push(p);
            partsByMsg.set(p.message_id, list);
          }

          for (const m of msgRows) {
            const mData = safeJsonParse(m.data);
            const rawRole = String(mData?.role ?? "assistant").toLowerCase();
            const role =
              rawRole === "user"
                ? "user"
                : rawRole === "system"
                  ? "system"
                  : "assistant";
            const ts = toIsoTimestamp(m.time_created);
            const parts = partsByMsg.get(m.id) ?? [];

            if (parts.length === 0 && typeof mData?.text === "string" && mData.text.trim()) {
              messages.push({
                id: this.makeMessageId(s.id, `${m.id}_${seq}`),
                session_id: sessionId,
                agent_id: this.agentId,
                seq: seq++,
                role,
                message_type: "text",
                content: this.cleanText(mData.text),
                tool_name: null,
                parent_id: null,
                branch_id: null,
                timestamp: ts,
                metadata: {}
              });
              continue;
            }

            const textChunks: string[] = [];
            for (const p of parts) {
              const pData = safeJsonParse(p.data);
              if (!pData) continue;
              const pType = String(pData.type ?? "").toLowerCase();

              if (pType === "text" && typeof pData.text === "string") {
                textChunks.push(pData.text);
              } else if (pType === "compaction" && typeof pData.summary === "string") {
                messages.push({
                  id: this.makeMessageId(s.id, `${p.id}_${seq}`),
                  session_id: sessionId,
                  agent_id: this.agentId,
                  seq: seq++,
                  role: "system",
                  message_type: "summary",
                  content: this.cleanText(pData.summary),
                  tool_name: null,
                  parent_id: null,
                  branch_id: null,
                  timestamp: toIsoTimestamp(p.time_created) ?? ts,
                  metadata: {}
                });
              } else if (pType === "tool" || pType === "tool_use" || pType === "tool-invocation") {
                const toolName = String(pData.tool ?? pData.name ?? "tool");
                if (isSelfMcpTool(toolName)) continue;
                const state =
                  pData.state && typeof pData.state === "object"
                    ? (pData.state as Record<string, unknown>)
                    : pData;
                const input = state.input ?? pData.input ?? pData.args ?? {};
                extractFilePathsFromArgs(input, touchedFiles);
                messages.push({
                  id: this.makeMessageId(s.id, `${p.id}_call_${seq}`),
                  session_id: sessionId,
                  agent_id: this.agentId,
                  seq: seq++,
                  role: "assistant",
                  message_type: "tool_call",
                  content: this.cleanText(
                    typeof input === "string" ? input : JSON.stringify(input)
                  ),
                  tool_name: toolName,
                  parent_id: null,
                  branch_id: null,
                  timestamp: toIsoTimestamp(p.time_created) ?? ts,
                  metadata: {}
                });

                const outRaw = state.output ?? pData.output;
                if (outRaw !== undefined && outRaw !== null) {
                  const outStr = this.cleanText(
                    typeof outRaw === "string" ? outRaw : JSON.stringify(outRaw)
                  );
                  if (outStr) {
                    messages.push({
                      id: this.makeMessageId(s.id, `${p.id}_res_${seq}`),
                      session_id: sessionId,
                      agent_id: this.agentId,
                      seq: seq++,
                      role: "tool",
                      message_type: "tool_result",
                      content: outStr,
                      tool_name: toolName,
                      parent_id: null,
                      branch_id: null,
                      timestamp: toIsoTimestamp(p.time_created) ?? ts,
                      metadata: {}
                    });
                  }
                }
              } else if (pType === "patch" || pType === "file") {
                extractFilePathsFromArgs(pData, touchedFiles);
              }
            }

            const combinedText = this.cleanText(textChunks.join("\n"));
            if (combinedText) {
              messages.push({
                id: this.makeMessageId(s.id, `${m.id}_${seq}`),
                session_id: sessionId,
                agent_id: this.agentId,
                seq: seq++,
                role,
                message_type: "text",
                content: combinedText,
                tool_name: null,
                parent_id: null,
                branch_id: null,
                timestamp: ts,
                metadata: { model_id: mData?.modelID }
              });
            }
          }
        }

        // Fallback to session_entry if message/part produced nothing
        if (messages.length === 0 && entryStmt) {
          const entries = entryStmt.all(s.id) as Array<{
            id: string;
            type: string;
            time_created: number | null;
            data: string;
          }>;
          for (const e of entries) {
            const eData = safeJsonParse(e.data);
            if (!eData) continue;
            const text = this.cleanText(
              String(eData.text ?? eData.content ?? eData.message ?? "")
            );
            if (!text) continue;
            const tLower = e.type.toLowerCase();
            messages.push({
              id: this.makeMessageId(s.id, `${e.id}_${seq}`),
              session_id: sessionId,
              agent_id: this.agentId,
              seq: seq++,
              role: tLower.includes("user") ? "user" : "assistant",
              message_type: "text",
              content: text,
              tool_name: null,
              parent_id: null,
              branch_id: null,
              timestamp: toIsoTimestamp(e.time_created),
              metadata: { raw_type: e.type }
            });
          }
        }

        if (messages.length === 0) continue;

        const cwd = s.directory
          ? normalizePath(s.directory)
          : s.project_id
            ? (projectMap.get(s.project_id) ?? null)
            : null;

        parsedSessions.push({
          session: {
            id: sessionId,
            agent_id: this.agentId,
            native_session_id: s.id,
            project_id: null,
            title: s.title?.trim() || inferTitleFromMessages(messages),
            cwd,
            created_at: toIsoTimestamp(s.time_created),
            updated_at: toIsoTimestamp(s.time_updated),
            source_path: desc.source_path,
            source_format: desc.source_format,
            message_count: messages.length,
            touched_files: [...touchedFiles].slice(0, 100),
            branch_metadata: s.parent_id ? { parent_session_id: s.parent_id } : {}
          },
          messages,
          warnings
        });
      }

      return parsedSessions;
    });
  }
}

function safeJsonParse(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
