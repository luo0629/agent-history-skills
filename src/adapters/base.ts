import fs from "node:fs";
import path from "node:path";
import type {
  AdapterHealthStatus,
  AdapterMaturity,
  AgentConfigEntry,
  AgentDetection,
  Message,
  ParsedSession,
  SessionDescriptor
} from "../models/types.js";
import { stripBinaryPayloads } from "../utils/redaction.js";
import { normalizePath } from "../utils/paths.js";

export interface AdapterContext {
  config?: AgentConfigEntry;
  knownProjectRoots?: string[];
}

export abstract class BaseAdapter {
  abstract readonly agentId: string;
  abstract readonly displayName: string;
  abstract readonly maturity: AdapterMaturity;

  protected customDataDir: string;

  constructor(config?: AgentConfigEntry) {
    this.customDataDir = config?.dataDir?.trim() ?? "";
  }

  abstract getDataRoots(context?: AdapterContext): string[];

  abstract discoverSessions(
    context?: AdapterContext
  ): Promise<SessionDescriptor[]>;

  abstract parseDescriptor(
    desc: SessionDescriptor
  ): Promise<ParsedSession[]>;

  /**
   * Read a single session directly from its original source file/database.
   * Multi-session database adapters (Cursor, OpenCode) override this to query only the requested session in O(1).
   */
  async readSingleSession(
    desc: SessionDescriptor,
    nativeSessionId: string
  ): Promise<ParsedSession | null> {
    const all = await this.parseDescriptor(desc);
    return (
      all.find((p) => p.session.native_session_id === nativeSessionId) ??
      (all.length === 1 ? all[0]! : null)
    );
  }

  /**
   * Detect installation, data availability, readability, and adapter support.
   */
  async detect(context?: AdapterContext): Promise<AgentDetection> {
    const roots = this.getDataRoots(context);
    const existingRoots = roots.filter((r) => safeExists(r));
    const readableRoots = existingRoots.filter((r) => isReadable(r));

    let descriptors: SessionDescriptor[] = [];
    const diagnostics: string[] = [];

    if (readableRoots.length > 0) {
      try {
        descriptors = await this.discoverSessions(context);
      } catch (err) {
        diagnostics.push(
          `Discovery error: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    const installed = existingRoots.length > 0 || this.checkInstalledFallback();
    const dataFound = descriptors.length > 0 || existingRoots.length > 0;
    const readable = readableRoots.length > 0;
    const supported = this.maturity !== "import_only" ? readable : false;

    let adapterStatus: AdapterHealthStatus = "not_found";
    if (diagnostics.length > 0) {
      adapterStatus = "error";
    } else if (existingRoots.length === 0 && !installed) {
      adapterStatus = "not_found";
    } else if (existingRoots.length > 0 && !readable) {
      adapterStatus = "error";
      diagnostics.push("Data directory exists but is not readable.");
    } else if (descriptors.length > 0) {
      adapterStatus = "healthy";
    } else if (installed) {
      adapterStatus = "partial";
      diagnostics.push("Agent directory detected, but no session files were found yet.");
    }

    return {
      agent_id: this.agentId,
      display_name: this.displayName,
      maturity: this.maturity,
      installed,
      data_found: dataFound,
      readable,
      supported,
      indexed: false,
      adapter_status: adapterStatus,
      data_roots: existingRoots.map((r) => normalizePath(r)),
      session_files_found: descriptors.length,
      last_indexed_at: null,
      diagnostics
    };
  }

  protected checkInstalledFallback(): boolean {
    return false;
  }

  protected makeSessionId(nativeSessionId: string): string {
    return `${this.agentId}:${nativeSessionId}`;
  }

  protected makeMessageId(nativeSessionId: string, nativeMsgId: string | number): string {
    return `${this.agentId}:${nativeSessionId}:${nativeMsgId}`;
  }

  protected cleanText(raw: string): string {
    return stripBinaryPayloads(raw).trim();
  }
}

export function safeExists(targetPath: string): boolean {
  try {
    return fs.existsSync(targetPath);
  } catch {
    return false;
  }
}

export function isReadable(targetPath: string): boolean {
  try {
    fs.accessSync(targetPath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export interface WalkOptions {
  maxDepth?: number;
  fileFilter?: (filePath: string, name: string) => boolean;
  dirSkip?: (dirName: string) => boolean;
}

const DEFAULT_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".sandbox-secrets",
  "cache",
  "crashes",
  "bin",
  "lib"
]);

export function walkFilesSync(rootDir: string, options: WalkOptions = {}): string[] {
  const results: string[] = [];
  if (!safeExists(rootDir)) return results;

  const maxDepth = options.maxDepth ?? 8;
  const skip = options.dirSkip ?? ((name: string) => DEFAULT_SKIP_DIRS.has(name));

  function walk(dir: string, depth: number): void {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip(entry.name)) {
          walk(fullPath, depth + 1);
        }
      } else if (entry.isFile()) {
        // Security blacklist: never touch credential/auth files
        const lower = entry.name.toLowerCase();
        if (
          lower === ".env" ||
          lower.includes("auth.json") ||
          lower.includes("oauth") ||
          lower.includes("secret") ||
          lower.includes("credential")
        ) {
          continue;
        }
        if (!options.fileFilter || options.fileFilter(fullPath, entry.name)) {
          results.push(fullPath);
        }
      }
    }
  }

  walk(rootDir, 0);
  return results;
}

export function buildFileDescriptor(
  agentId: string,
  nativeSessionId: string,
  filePath: string,
  sourceFormat: string,
  extra?: Record<string, unknown>
): SessionDescriptor | null {
  try {
    const stat = fs.statSync(filePath);
    return {
      agent_id: agentId,
      native_session_id: nativeSessionId,
      source_path: normalizePath(filePath),
      source_format: sourceFormat,
      file_size: stat.size,
      mtime_ms: stat.mtimeMs,
      extra
    };
  } catch {
    return null;
  }
}

/**
 * Extract a concise title from the first meaningful user text message.
 */
export function inferTitleFromMessages(messages: Message[]): string | null {
  for (const m of messages) {
    if (m.role === "user" && m.message_type === "text" && m.content.trim().length > 0) {
      const firstLine = m.content.trim().split(/\r?\n/)[0] ?? "";
      const cleaned = firstLine.replace(/\s+/g, " ").trim();
      if (cleaned.length > 0) {
        return cleaned.length > 100 ? `${cleaned.slice(0, 97)}...` : cleaned;
      }
    }
  }
  return null;
}

/**
 * Heuristically extract local file paths touched by a tool invocation's arguments.
 */
const FILE_ARG_KEYS = new Set([
  "path",
  "file",
  "file_path",
  "filepath",
  "target_file",
  "targetfile",
  "filename",
  "file_name",
  "absolute_path",
  "cwd",
  "directory"
]);

export function extractFilePathsFromArgs(args: unknown, out: Set<string>): void {
  if (!args) return;
  if (typeof args === "string") {
    // Check if args is a JSON string
    if (args.trim().startsWith("{")) {
      try {
        extractFilePathsFromArgs(JSON.parse(args), out);
        return;
      } catch {
        // Fall through
      }
    }
    // Extract unified diff / apply_patch file headers
    const patchMatches = args.matchAll(/(?:\*\*\* (?:Update|Add|Delete) File:|\+\+\+ b\/)\s*(.+)/g);
    for (const m of patchMatches) {
      const candidate = m[1]?.trim();
      if (candidate && candidate !== "/dev/null") {
        out.add(candidate.replace(/\\/g, "/"));
      }
    }
    return;
  }

  if (Array.isArray(args)) {
    for (const item of args) {
      extractFilePathsFromArgs(item, out);
    }
    return;
  }

  if (typeof args === "object") {
    for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
      if (typeof v === "string" && FILE_ARG_KEYS.has(k.toLowerCase())) {
        const trimmed = v.trim();
        if (trimmed && trimmed.length < 300 && !trimmed.includes("\n")) {
          out.add(trimmed.replace(/\\/g, "/"));
        }
      } else if (v && typeof v === "object") {
        extractFilePathsFromArgs(v, out);
      }
    }
  }
}

/**
 * Flatten Anthropic/OpenAI/Gemini style content (string or array of blocks) into plain text + tool items.
 */
export interface ExtractedContent {
  texts: string[];
  toolCalls: Array<{ name: string; input: unknown; id?: string }>;
  toolResults: Array<{ toolName?: string; output: string; toolUseId?: string }>;
}

export function extractContentBlocks(content: unknown): ExtractedContent {
  const result: ExtractedContent = { texts: [], toolCalls: [], toolResults: [] };
  if (content === null || content === undefined) return result;

  if (typeof content === "string") {
    if (content.trim()) result.texts.push(content);
    return result;
  }

  if (!Array.isArray(content)) {
    if (typeof content === "object") {
      const obj = content as Record<string, unknown>;
      if (typeof obj.text === "string" && obj.text.trim()) {
        result.texts.push(obj.text);
      } else if (typeof obj.content === "string" && obj.content.trim()) {
        result.texts.push(obj.content);
      }
    }
    return result;
  }

  for (const item of content) {
    if (typeof item === "string") {
      if (item.trim()) result.texts.push(item);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const block = item as Record<string, unknown>;
    const type = String(block.type ?? "").toLowerCase();

    if (
      type === "text" ||
      type === "input_text" ||
      type === "output_text" ||
      (!type && typeof block.text === "string")
    ) {
      const txt = typeof block.text === "string" ? block.text : "";
      if (txt.trim()) result.texts.push(txt);
    } else if (type === "code" && typeof block.text === "string") {
      const lang = typeof block.language === "string" ? block.language : "";
      result.texts.push(`\`\`\`${lang}\n${block.text}\n\`\`\``);
    } else if (
      type === "tool_use" ||
      type === "tool_call" ||
      type === "function_call" ||
      block.functionCall
    ) {
      const fnObj = (block.functionCall as Record<string, unknown> | undefined) ?? block;
      const name = String(fnObj.name ?? fnObj.toolName ?? fnObj.tool ?? "unknown_tool");
      const input = fnObj.input ?? fnObj.arguments ?? fnObj.args ?? {};
      result.toolCalls.push({
        name,
        input,
        id: typeof block.id === "string" ? block.id : undefined
      });
    } else if (
      type === "tool_result" ||
      type === "function_call_output" ||
      block.functionResponse
    ) {
      const frObj = (block.functionResponse as Record<string, unknown> | undefined) ?? block;
      const rawOut = frObj.content ?? frObj.output ?? frObj.response ?? frObj.result ?? "";
      const outStr =
        typeof rawOut === "string"
          ? rawOut
          : Array.isArray(rawOut)
            ? rawOut
                .map((x) =>
                  typeof x === "string"
                    ? x
                    : typeof (x as Record<string, unknown>)?.text === "string"
                      ? String((x as Record<string, unknown>).text)
                      : JSON.stringify(x)
                )
                .join("\n")
            : JSON.stringify(rawOut);
      result.toolResults.push({
        toolName: typeof frObj.name === "string" ? frObj.name : undefined,
        output: outStr,
        toolUseId: typeof block.tool_use_id === "string" ? block.tool_use_id : undefined
      });
    }
  }

  return result;
}
