import fs from "node:fs";
import zlib from "node:zlib";
import { Decompress, decompress as decompressZstd } from "fzstd";
import { BaseAdapter } from "../base.js";

export interface JsonlReadResult {
  records: Array<{ lineNumber: number; data: Record<string, unknown> }>;
  warnings: string[];
  failed?: boolean;
}

/**
 * Archetype 1: Streaming/compressed JSONL event-log sessions.
 * Transparently handles .jsonl, .jsonl.zst / .jsonl.zstd (fzstd), and .jsonl.gz (node:zlib),
 * while tolerating corrupted or half-written trailing lines.
 */
const MAX_SINGLE_JSONL_BYTES = 25 * 1024 * 1024; // 25 MB safety cap for single uncompressed/compressed session file

// DSH appends independent frames. Some native zstd readers stop after the first.
function readZstdFrames(input: Buffer): string {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const decoder = new Decompress((chunk) => {
    bytes += chunk.byteLength;
    if (bytes > 64 * 1024 * 1024) throw new Error("Zstandard output exceeds 64 MiB");
    if (chunk.length) chunks.push(chunk);
  });
  // Bound the number of consecutive frames processed recursively by fzstd.
  const step = 16 * 1024;
  for (let i = 0; i < input.length; i += step) {
    decoder.push(input.subarray(i, i + step), i + step >= input.length);
  }
  return Buffer.concat(chunks, bytes).toString("utf8");
}

export abstract class JsonlStreamBase extends BaseAdapter {
  protected readJsonlFile(filePath: string): JsonlReadResult {
    const warnings: string[] = [];
    const records: Array<{ lineNumber: number; data: Record<string, unknown> }> = [];

    let rawText: string;
    try {
      const stat = fs.statSync(filePath);
      const lower = filePath.toLowerCase();
      if (lower.endsWith(".zst") || lower.endsWith(".zstd")) {
        if (stat.size > 10 * 1024 * 1024) {
          warnings.push(
            `Skipped oversized compressed JSONL (${Math.round(stat.size / 1024 / 1024)}MB): ${filePath}`
          );
          return { records, warnings, failed: true };
        }
        const compressed = fs.readFileSync(filePath);
        rawText = lower.endsWith(".zstd")
          ? readZstdFrames(compressed)
          : Buffer.from(decompressZstd(new Uint8Array(compressed))).toString("utf8");
      } else if (lower.endsWith(".gz")) {
        if (stat.size > 10 * 1024 * 1024) {
          warnings.push(
            `Skipped oversized gzipped JSONL (${Math.round(stat.size / 1024 / 1024)}MB): ${filePath}`
          );
          return { records, warnings, failed: true };
        }
        const compressed = fs.readFileSync(filePath);
        rawText = zlib.gunzipSync(compressed).toString("utf8");
      } else if (stat.size > MAX_SINGLE_JSONL_BYTES) {
        // Read head (initial metadata/prompt) + tail (latest turns) of huge logs
        const fd = fs.openSync(filePath, "r");
        try {
          const headSize = 256 * 1024;
          const tailSize = 4 * 1024 * 1024;
          const headBuf = Buffer.alloc(headSize);
          const tailBuf = Buffer.alloc(tailSize);
          fs.readSync(fd, headBuf, 0, headSize, 0);
          fs.readSync(fd, tailBuf, 0, tailSize, Math.max(0, stat.size - tailSize));
          rawText = `${headBuf.toString("utf8")}\n${tailBuf.toString("utf8")}`;
          warnings.push(
            `Large JSONL (${Math.round(stat.size / 1024 / 1024)}MB) sampled head+tail: ${filePath}`
          );
        } finally {
          fs.closeSync(fd);
        }
      } else {
        rawText = fs.readFileSync(filePath, "utf8");
      }
    } catch (err) {
      warnings.push(
        `Failed to read JSONL file ${filePath}: ${err instanceof Error ? err.message : String(err)}`
      );
      return { records, warnings, failed: true };
    }

    const lines = rawText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          records.push({
            lineNumber: i + 1,
            data: parsed as Record<string, unknown>
          });
        }
      } catch {
        const isLastNonEmpty = i >= lines.length - 2;
        warnings.push(
          isLastNonEmpty
            ? `Skipped incomplete trailing JSONL line ${i + 1} in ${filePath}`
            : `Skipped malformed JSONL line ${i + 1} in ${filePath}`
        );
      }
    }

    return { records, warnings };
  }
}

export interface TreeNode {
  id: string;
  parentId: string | null;
  timestampMs: number;
}

/**
 * Compute branch metadata and assign branch_ids for DAG/Tree sessions (e.g., Pi, Claude Code).
 * Returns the active leaf branch (latest timestamp) and a map from node id -> primary branch leaf id.
 */
export function analyzeConversationTree(nodes: TreeNode[]): {
  activeBranchId: string | null;
  branches: Array<{ branch_id: string; leaf_id: string; length: number }>;
  nodeBranchMap: Map<string, string>;
} {
  if (nodes.length === 0) {
    return { activeBranchId: null, branches: [], nodeBranchMap: new Map() };
  }

  const byId = new Map<string, TreeNode>();
  const childrenCount = new Map<string, number>();

  for (const n of nodes) {
    byId.set(n.id, n);
    if (n.parentId) {
      childrenCount.set(n.parentId, (childrenCount.get(n.parentId) ?? 0) + 1);
    }
  }

  const leaves = nodes
    .filter((n) => !childrenCount.has(n.id))
    .sort((a, b) => b.timestampMs - a.timestampMs);

  const activeBranchId = leaves[0]?.id ?? null;
  const nodeBranchMap = new Map<string, string>();
  const branches: Array<{ branch_id: string; leaf_id: string; length: number }> = [];

  // Process leaves from newest to oldest so active branch claims shared ancestors
  for (const leaf of leaves) {
    let cur: TreeNode | undefined = leaf;
    let length = 0;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      length++;
      if (!nodeBranchMap.has(cur.id)) {
        nodeBranchMap.set(cur.id, leaf.id);
      }
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    branches.push({ branch_id: leaf.id, leaf_id: leaf.id, length });
  }

  return { activeBranchId, branches, nodeBranchMap };
}
