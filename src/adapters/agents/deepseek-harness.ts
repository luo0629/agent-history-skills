import os from "node:os";
import path from "node:path";
import { buildFileDescriptor, safeExists, walkFilesSync, type AdapterContext } from "../base.js";
import {
  asRecord, DialogLogAdapter, IncompleteLogError, type DialogTurn, type LogEvent
} from "../archetypes/dialog-log.js";
import type { AgentDetection, ParsedSession, SessionDescriptor } from "../../models/types.js";
import { expandHome } from "../../utils/paths.js";

const LOG_NAME = /^session(?:\.v([1-9]\d*))?\.jsonl(?:\.zstd)?$/;

export class DeepSeekHarnessAdapter extends DialogLogAdapter {
  readonly agentId = "deepseek_harness";
  readonly displayName = "DeepSeek Harness (DSH)";
  readonly maturity = "local_parse" as const;
  private readonly unsupported = new Set<number>();

  getDataRoots(): string[] {
    if (this.customDataDir) return [expandHome(this.customDataDir)];
    const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
    return [path.join(expandHome(home), "sessions")];
  }

  async discoverSessions(): Promise<SessionDescriptor[]> {
    this.unsupported.clear();
    const result: SessionDescriptor[] = [];
    for (const root of this.getDataRoots()) {
      const latest = new Map<string, { file: string; version: number }>();
      for (const file of walkFilesSync(root, {
        maxDepth: 2,
        dirSkip: (name) => name.startsWith("."),
        fileFilter: (_, name) => LOG_NAME.test(name)
      })) {
        if (path.relative(root, file).split(path.sep).length !== 3) continue;
        const dir = path.dirname(file);
        const version = Number(LOG_NAME.exec(path.basename(file))?.[1] ?? 0);
        const prev = latest.get(dir);
        if (!prev || version > prev.version || (version === prev.version && file.endsWith(".zstd"))) {
          latest.set(dir, { file, version });
        }
      }
      // A migration leaves old generations in place. Never index an earlier generation
      // just because the newest one was written by a newer version of DSH.
      for (const [dir, { file, version }] of latest) {
        if (version !== 3 && version !== 4) {
          this.unsupported.add(version);
          continue;
        }
        const desc = buildFileDescriptor(this.agentId, path.basename(dir), file,
          `dsh_v${version}_jsonl${file.endsWith(".zstd") ? "_zstd" : ""}`, { version });
        if (desc) result.push(desc);
      }
    }
    return result;
  }

  override async detect(context?: AdapterContext): Promise<AgentDetection> {
    const status = await super.detect(context);
    if (!status.readable) return status;
    const sqlite = this.getDataRoots().some((root) => safeExists(path.join(root, ".segments", "sessions.sqlite")));
    if (this.unsupported.size || sqlite) {
      status.supported = status.session_files_found > 0;
      status.adapter_status = status.supported ? "partial" : "unsupported_version";
      if (!status.supported) status.diagnostics = [];
      if (this.unsupported.size) status.diagnostics.push(`Unsupported DSH log generation(s): ${[...this.unsupported].join(", ")}; expected v3 or v4.`);
      if (sqlite) status.diagnostics.push("DSH SQLite backend detected; only JSONL files are read and may predate migration.");
    }
    return status;
  }

  async parseDescriptor(desc: SessionDescriptor): Promise<ParsedSession[]> {
    const { events, warnings } = this.readLog(desc);
    const header = events[0]!;
    if (header.type !== "session" || typeof header.id !== "string" || !header.id ||
        header.version !== desc.extra?.version) {
      throw new IncompleteLogError("Invalid DSH session header or mismatched format version");
    }
    const turns: DialogTurn[] = [];
    let title: string | undefined;
    for (const event of events) {
      const data = asRecord(event.data);
      if (!data) continue;
      if (event.type === "session/title" && typeof data.title === "string") {
        title = this.cleanText(data.title);
      } else if (event.type === "user/message" || event.type === "assistant/message") {
        const user = event.type === "user/message";
        const message = user ? data : asRecord(data.message);
        if (!message) continue;
        const role = user ? "user" : "assistant";
        if (message.role && message.role !== role) continue;
        // Compaction checkpoints and plugin reminders can also be user/message.
        // Keep the original dialogue, not synthetic replacements of the model context.
        const kind = asRecord(message.source)?.kind;
        if (kind && kind !== (user ? "user" : "model")) continue;
        turns.push({ role, content: normalizeBlocks(message), time: event.time });
      }
    }
    return this.buildDialog(desc, {
      nativeId: header.id, cwd: header.cwd, title, createdAt: header.createdAt,
      updatedAt: events.findLast((e) => typeof e.time === "number")?.time
    }, turns, warnings);
  }
}

function normalizeBlocks(message: LogEvent): unknown {
  if (!Array.isArray(message.content)) return message.content;
  return message.content.map((block) => block?.type === "tool-call" ? { ...block, type: "tool_call" } : block);
}
