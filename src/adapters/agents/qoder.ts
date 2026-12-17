import os from "node:os";
import path from "node:path";
import { buildFileDescriptor, walkFilesSync } from "../base.js";
import {
  asRecord, DialogLogAdapter, IncompleteLogError, type DialogTurn, type LogEvent
} from "../archetypes/dialog-log.js";
import type { ParsedSession, SessionDescriptor } from "../../models/types.js";
import { expandHome, normalizePath } from "../../utils/paths.js";

export class QoderAdapter extends DialogLogAdapter {
  readonly agentId = "qoder";
  readonly displayName = "Qoder IDE / CLI (Global & CN)";
  readonly maturity = "local_parse" as const;

  getDataRoots(): string[] {
    if (this.customDataDir) return [expandHome(this.customDataDir)];
    const homes = [
      process.env.QODER_CONFIG_DIR || path.join(os.homedir(), ".qoder"),
      process.env.QODERCN_CONFIG_DIR || path.join(os.homedir(), ".qoder-cn")
    ];
    return [...new Set(homes.map((home) => normalizePath(path.join(expandHome(home), "projects"))))];
  }

  async discoverSessions(): Promise<SessionDescriptor[]> {
    const result: SessionDescriptor[] = [];
    for (const [index, root] of this.getDataRoots().entries()) {
      const files = walkFilesSync(root, {
        maxDepth: 2,
        dirSkip: (name) => name.startsWith(".") || name === "subagents" || name === "memory",
        fileFilter: (file, name) => {
          if (!name.endsWith(".jsonl")) return false;
          const parts = path.relative(root, file).split(path.sep);
          return parts.length === 2 || (parts.length === 3 && parts[1] === "transcript");
        }
      });
      for (const file of files) {
        const ide = path.relative(root, file).split(path.sep).length === 3;
        const desc = buildFileDescriptor(this.agentId, path.basename(file, ".jsonl"), file,
          ide ? "qoder_ide_jsonl" : "qoder_cli_jsonl", { cn: index === 1 });
        if (desc) result.push(desc);
      }
    }
    return result;
  }

  async parseDescriptor(desc: SessionDescriptor): Promise<ParsedSession[]> {
    const { events, warnings } = this.readLog(desc);
    const { path: active, leaf } = activePath(events, warnings);
    const turns: DialogTurn[] = [];
    for (const event of active) {
      if (event.type !== "user" && event.type !== "assistant") continue;
      if (event.isMeta || event.isCompactSummary || event.isApiErrorMessage) continue;
      const message = asRecord(event.message);
      if (!message || (message.role && message.role !== event.type)) continue;
      const input = event.type === "user" ? asRecord(event.humanInput)?.text : undefined;
      turns.push({
        role: event.type,
        content: typeof input === "string" && input.trim() ? input : message.content,
        time: event.timestamp,
        parentId: typeof event.parentUuid === "string" ? event.parentUuid : undefined
      });
    }
    const id = events.find((e) => typeof e.sessionId === "string" && e.sessionId)?.sessionId;
    const cwd = active.find((e) => typeof e.cwd === "string" && e.cwd)?.cwd
      ?? events.find((e) => e.type === "session_meta")?.cwd;
    const namespace = (desc.extra?.cn ? "cn:" : "") + (desc.source_format === "qoder_ide_jsonl" ? "ide:" : "");
    return this.buildDialog(desc, {
      nativeId: typeof id === "string" ? id : desc.native_session_id, namespace, cwd, leaf,
      createdAt: active.find((e) => e.timestamp)?.timestamp,
      updatedAt: events.findLast((e) => e.type === "active-leaf" && e.leafUuid === leaf)?.timestamp
    }, turns, warnings);
  }
}

function activePath(events: LogEvent[], warnings: string[]): { path: LogEvent[]; leaf?: string } {
  // IDE transcripts are chronological and can have UUIDs but no parent edges.
  if (!events.some((e) => e.type === "active-leaf" || (typeof e.parentUuid === "string" && e.parentUuid))) {
    return { path: events };
  }
  const nodes = new Map<string, LogEvent>();
  let leaf: string | undefined;
  for (const event of events) {
    // Attachments, system and tool nodes can all be ancestors of the visible answer.
    if (typeof event.uuid === "string") nodes.set(event.uuid, event);
    if (event.type === "active-leaf" && typeof event.leafUuid === "string") leaf = event.leafUuid;
  }
  if (!leaf) {
    leaf = [...nodes.keys()].at(-1);
    warnings.push("No active-leaf marker; using last recorded node");
  }
  if (!leaf || !nodes.has(leaf)) throw new IncompleteLogError("Missing Qoder activity leaf");
  const chain: LogEvent[] = [];
  const seen = new Set<string>();
  let id: unknown = leaf;
  while (typeof id === "string" && id) {
    if (seen.has(id)) throw new IncompleteLogError("Cycle in Qoder message chain");
    seen.add(id);
    const node = nodes.get(id);
    if (!node) {
      warnings.push("Missing Qoder ancestor; only the connected tail is available");
      break;
    }
    chain.push(node);
    id = node.parentUuid;
  }
  return { path: chain.reverse(), leaf };
}
