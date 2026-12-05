import os from "node:os";
import path from "node:path";
import { MarkdownChatBase } from "../archetypes/markdown-chat.js";
import {
  buildFileDescriptor,
  inferTitleFromMessages,
  isReadable,
  safeExists,
  walkFilesSync,
  type AdapterContext
} from "../base.js";
import type {
  AgentDetection,
  Message,
  ParsedSession,
  SessionDescriptor
} from "../../models/types.js";
import { normalizePath } from "../../utils/paths.js";
import { toIsoTimestamp } from "../../utils/timestamps.js";
import { parseMarkdownConversation } from "./universal-import.js";

/**
 * Windsurf Cascade adapter.
 * Local ~/.codeium/windsurf/cascade/*.pb files are AES-256-GCM encrypted Protobuf trajectories
 * and cannot be decrypted offline. This adapter honestly detects those files, explains the limitation,
 * and seamlessly ingests exported Windsurf Markdown/JSON transcripts placed in ~/.agent-history-skill/imports/windsurf/.
 */
export class WindsurfAdapter extends MarkdownChatBase {
  readonly agentId = "windsurf";
  readonly displayName = "Windsurf Cascade";
  readonly maturity = "import_only" as const;

  private getCascadeDir(): string {
    return path.join(os.homedir(), ".codeium", "windsurf", "cascade");
  }

  private getImportDir(): string {
    if (this.customDataDir) return this.customDataDir;
    return path.join(os.homedir(), ".agent-history-skill", "imports", "windsurf");
  }

  getDataRoots(): string[] {
    return [this.getImportDir(), this.getCascadeDir()];
  }

  override async detect(_context?: AdapterContext): Promise<AgentDetection> {
    const cascadeDir = this.getCascadeDir();
    const importDir = this.getImportDir();
    const hasCascade = safeExists(cascadeDir);
    const hasImport = safeExists(importDir);

    const pbFiles = hasCascade
      ? walkFilesSync(cascadeDir, {
          maxDepth: 2,
          fileFilter: (_p, name) => name.endsWith(".pb")
        })
      : [];
    const importDescriptors = hasImport ? await this.discoverSessions() : [];

    const dataRoots: string[] = [];
    if (hasImport) dataRoots.push(normalizePath(importDir));
    if (hasCascade) dataRoots.push(normalizePath(cascadeDir));

    const diagnostics: string[] = [];
    if (pbFiles.length > 0) {
      diagnostics.push(
        `Detected ${pbFiles.length} encrypted Windsurf Cascade .pb file(s). Local .pb files are AES-256-GCM encrypted and cannot be read directly; export transcripts as Markdown into ${normalizePath(importDir)} to index them.`
      );
    }

    const installed = hasCascade || safeExists(path.join(os.homedir(), ".codeium", "windsurf"));
    const readable = (hasImport && isReadable(importDir)) || (hasCascade && isReadable(cascadeDir));

    return {
      agent_id: this.agentId,
      display_name: this.displayName,
      maturity: this.maturity,
      installed,
      data_found: pbFiles.length > 0 || importDescriptors.length > 0,
      readable,
      supported: importDescriptors.length > 0,
      indexed: false,
      adapter_status:
        importDescriptors.length > 0
          ? "healthy"
          : pbFiles.length > 0
            ? "encrypted_use_import"
            : installed
              ? "partial"
              : "not_found",
      data_roots: dataRoots,
      session_files_found: importDescriptors.length,
      last_indexed_at: null,
      diagnostics
    };
  }

  async discoverSessions(_context?: AdapterContext): Promise<SessionDescriptor[]> {
    const importDir = this.getImportDir();
    if (!safeExists(importDir)) return [];

    const files = walkFilesSync(importDir, {
      maxDepth: 4,
      fileFilter: (_p, name) =>
        name.endsWith(".md") || name.endsWith(".markdown") || name.endsWith(".txt")
    });

    const descriptors: SessionDescriptor[] = [];
    for (const filePath of files) {
      const nativeId = path.basename(filePath).replace(/\.(md|markdown|txt)$/i, "");
      const desc = buildFileDescriptor(
        this.agentId,
        nativeId,
        filePath,
        "windsurf_export_md"
      );
      if (desc) descriptors.push(desc);
    }
    return descriptors;
  }

  async parseDescriptor(desc: SessionDescriptor): Promise<ParsedSession[]> {
    const { text, warning } = this.readTextFile(desc.source_path);
    if (!text) return [];
    const { attributes, body } = this.parseFrontmatter(text);
    const nativeId = desc.native_session_id;
    const sessionId = this.makeSessionId(nativeId);
    const ts = toIsoTimestamp(attributes.date ?? attributes.created_at ?? desc.mtime_ms);

    const turns = parseMarkdownConversation(body);
    const messages: Message[] = turns.map((t, idx) => ({
      id: this.makeMessageId(nativeId, idx),
      session_id: sessionId,
      agent_id: this.agentId,
      seq: idx,
      role: t.role,
      message_type: "text",
      content: this.cleanText(t.content),
      tool_name: null,
      parent_id: null,
      branch_id: null,
      timestamp: ts,
      metadata: {}
    }));

    if (messages.length === 0) return [];
    return [
      {
        session: {
          id: sessionId,
          agent_id: this.agentId,
          native_session_id: nativeId,
          project_id: null,
          title: attributes.title ?? inferTitleFromMessages(messages),
          cwd: attributes.project_path ? normalizePath(attributes.project_path) : null,
          created_at: ts,
          updated_at: toIsoTimestamp(desc.mtime_ms) ?? ts,
          source_path: desc.source_path,
          source_format: desc.source_format,
          message_count: messages.length,
          touched_files: [],
          branch_metadata: {}
        },
        messages,
        warnings: warning ? [warning] : []
      }
    ];
  }
}
