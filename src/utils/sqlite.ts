import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

export type DatabaseSync = DatabaseSyncType;

let cachedCtor: typeof DatabaseSyncType | null = null;

export function getDatabaseSync(): typeof DatabaseSyncType {
  if (cachedCtor) return cachedCtor;
  try {
    const req = createRequire(import.meta.url);
    const mod = req("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };
    cachedCtor = mod.DatabaseSync;
    return cachedCtor;
  } catch (err) {
    throw new Error(
      `agent-history requires Node.js >= 22.5.0 with built-in node:sqlite (current: ${process.version}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}
