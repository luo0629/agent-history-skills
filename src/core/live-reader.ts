import fs from "node:fs";
import type { Message, Session, SessionDescriptor } from "../models/types.js";
import type { AdapterRegistry } from "./registry.js";
import type { StoredSessionRecord } from "../storage/repositories.js";

export interface LiveReadOptions {
  /** Select the freshly parsed active branch and let handoff apply its own text budget. */
  forHandoff?: boolean;
  branchId?: string;
  includeToolCalls?: boolean;
  offset?: number;
  limit?: number;
}

/**
 * Reads pure dialog messages live from the original agent session file/database on disk.
 * Never reads from a copied message table and always drops verbose `tool_result` noise.
 */
export class LiveSessionReader {
  constructor(private readonly registry: AdapterRegistry) {}

  async readSessionMessages(
    record: StoredSessionRecord,
    options: LiveReadOptions = {}
  ): Promise<{
    session: Session;
    messages: Message[];
    total: number;
  }> {
    const adapter = this.registry.get(record.session.agent_id);
    if (!adapter || !fs.existsSync(record.session.source_path)) {
      return { session: record.session, messages: [], total: 0 };
    }

    let fileSize = 0;
    let mtimeMs = 0;
    try {
      const st = fs.statSync(record.session.source_path);
      fileSize = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      return { session: record.session, messages: [], total: 0 };
    }

    const desc: SessionDescriptor = {
      agent_id: record.session.agent_id,
      native_session_id: record.session.native_session_id,
      source_path: record.session.source_path,
      source_format: record.session.source_format,
      file_size: fileSize,
      mtime_ms: mtimeMs,
      extra: record.descriptor_extra
    };

    const parsed = await adapter.readSingleSession(
      desc,
      record.session.native_session_id
    );
    if (!parsed) {
      return { session: record.session, messages: [], total: 0 };
    }

    const includeToolCalls = options.includeToolCalls ?? false;
    const active = parsed.session.branch_metadata.active_branch_id;
    const branch = options.forHandoff && typeof active === "string" ? active : options.branchId;
    const filtered = parsed.messages.filter((m) => {
      if (branch && m.branch_id && m.branch_id !== branch) {
        return false;
      }
      // Never return verbose tool_result noise
      if (m.message_type === "tool_result" || m.role === "tool") {
        return false;
      }
      if (!includeToolCalls && m.message_type === "tool_call") {
        return false;
      }
      return true;
    });

    const offset = Math.max(options.offset ?? 0, 0);
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);

    // Refresh session metadata from live parse while preserving canonical project_id
    const freshSession: Session = {
      ...parsed.session,
      project_id: record.session.project_id,
      message_count: filtered.length
    };

    return {
      session: freshSession,
      messages: options.forHandoff ? filtered : filtered.slice(offset, offset + limit),
      total: filtered.length
    };
  }
}
