import crypto from "node:crypto";
import path from "node:path";
import { MarkdownChatBase } from "../archetypes/markdown-chat.js";
import {
  buildFileDescriptor,
  inferTitleFromMessages,
  safeExists,
  walkFilesSync,
  type AdapterContext
} from "../base.js";
import type { Message, ParsedSession, SessionDescriptor } from "../../models/types.js";
import { normalizePath } from "../../utils/paths.js";
import { toIsoTimestamp } from "../../utils/timestamps.js";

export class AiderAdapter extends MarkdownChatBase {
  readonly agentId = "aider";
  readonly displayName = "Aider";
  readonly maturity = "stable" as const;

  getDataRoots(context?: AdapterContext): string[] {
    const roots: string[] = [];
    if (this.customDataDir) {
      roots.push(this.customDataDir);
    }
    if (context?.knownProjectRoots) {
      for (const proj of context.knownProjectRoots) {
        const histFile = path.join(proj, ".aider.chat.history.md");
        if (safeExists(histFile)) {
          roots.push(proj);
        }
      }
    }
    return Array.from(new Set(roots));
  }

  async discoverSessions(context?: AdapterContext): Promise<SessionDescriptor[]> {
    const descriptors: SessionDescriptor[] = [];
    const seen = new Set<string>();

    const checkFile = (filePath: string) => {
      const norm = normalizePath(filePath);
      if (seen.has(norm) || !safeExists(filePath)) return;
      seen.add(norm);
      const projectDir = normalizePath(path.dirname(filePath));
      const hash = crypto.createHash("sha1").update(projectDir).digest("hex").slice(0, 12);
      const desc = buildFileDescriptor(
        this.agentId,
        `aider_${hash}`,
        filePath,
        "aider_markdown",
        { projectDir }
      );
      if (desc) descriptors.push(desc);
    };

    if (this.customDataDir && safeExists(this.customDataDir)) {
      const found = walkFilesSync(this.customDataDir, {
        maxDepth: 4,
        fileFilter: (_p, name) => name === ".aider.chat.history.md"
      });
      for (const f of found) checkFile(f);
    }

    for (const proj of context?.knownProjectRoots ?? []) {
      checkFile(path.join(proj, ".aider.chat.history.md"));
    }

    return descriptors;
  }

  async parseDescriptor(desc: SessionDescriptor): Promise<ParsedSession[]> {
    const { text, warning } = this.readTextFile(desc.source_path);
    if (!text) return [];
    const warnings = warning ? [warning] : [];
    const projectDir =
      typeof desc.extra?.projectDir === "string"
        ? desc.extra.projectDir
        : normalizePath(path.dirname(desc.source_path));

    // Split by "# aider chat started at YYYY-MM-DD HH:MM:SS"
    const sessionBlocks = text.split(/(?=^# aider chat started at .+$)/m);
    const parsedSessions: ParsedSession[] = [];

    for (let sIdx = 0; sIdx < sessionBlocks.length; sIdx++) {
      const block = sessionBlocks[sIdx]?.trim();
      if (!block) continue;

      const headerMatch = block.match(/^# aider chat started at (.+)$/m);
      const startedAt = headerMatch?.[1]
        ? toIsoTimestamp(headerMatch[1].trim())
        : toIsoTimestamp(desc.mtime_ms);
      const body = headerMatch
        ? block.slice(block.indexOf("\n") + 1)
        : block;

      const nativeId = `${desc.native_session_id}_s${sIdx}`;
      const sessionId = this.makeSessionId(nativeId);
      const messages: Message[] = [];
      let seq = 0;

      // Split turns on "#### " headings (user prompts in Aider history)
      const lines = body.split(/\r?\n/);
      let currentRole: "user" | "assistant" | null = null;
      let buffer: string[] = [];

      const flush = () => {
        if (!currentRole) return;
        const content = this.cleanText(buffer.join("\n"));
        buffer = [];
        if (!content) return;
        messages.push({
          id: this.makeMessageId(nativeId, seq),
          session_id: sessionId,
          agent_id: this.agentId,
          seq: seq++,
          role: currentRole,
          message_type: "text",
          content,
          tool_name: null,
          parent_id: null,
          branch_id: null,
          timestamp: startedAt,
          metadata: {}
        });
      };

      for (const line of lines) {
        if (line.startsWith("#### ")) {
          const promptLine = line.slice(5).trim();
          if (currentRole === "user") {
            buffer.push(promptLine);
          } else {
            flush();
            currentRole = "user";
            buffer = [promptLine];
          }
        } else if (line.startsWith("> ")) {
          // Aider system/status notice lines (e.g. "> Added foo.py to the chat.")
          if (currentRole === "user") {
            flush();
            currentRole = "assistant";
          }
          buffer.push(line);
        } else {
          if (currentRole === "user") {
            flush();
            currentRole = "assistant";
          } else if (currentRole === null && line.trim()) {
            currentRole = "assistant";
          }
          buffer.push(line);
        }
      }
      flush();

      if (messages.length === 0) continue;

      parsedSessions.push({
        session: {
          id: sessionId,
          agent_id: this.agentId,
          native_session_id: nativeId,
          project_id: null,
          title: inferTitleFromMessages(messages),
          cwd: projectDir,
          created_at: startedAt,
          updated_at: startedAt,
          source_path: desc.source_path,
          source_format: desc.source_format,
          message_count: messages.length,
          touched_files: [],
          branch_metadata: {}
        },
        messages,
        warnings
      });
    }

    return parsedSessions;
  }
}
