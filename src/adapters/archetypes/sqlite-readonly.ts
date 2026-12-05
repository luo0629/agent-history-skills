import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { getDatabaseSync, type DatabaseSync } from "../../utils/sqlite.js";
import { BaseAdapter } from "../base.js";

/**
 * Archetype 3: Read-only SQLite databases (OpenCode, Cursor state.vscdb).
 * Opens source DB strictly read-only; if the host IDE holds an exclusive lock,
 * transparently copies the DB + WAL/SHM to a temporary snapshot directory, reads it, and cleans up.
 */
export abstract class SqliteReadOnlyBase extends BaseAdapter {
  protected withReadOnlyDb<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
    const DatabaseSyncCtor = getDatabaseSync();
    try {
      const db = new DatabaseSyncCtor(dbPath, { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout = 1500;");
        return fn(db);
      } finally {
        db.close();
      }
    } catch (firstErr) {
      // Avoid copying huge (>150MB) IDE databases like ~1GB Cursor state.vscdb to tmpdir
      try {
        const size = fs.statSync(dbPath).size;
        if (size > 150 * 1024 * 1024) {
          throw firstErr;
        }
      } catch {
        throw firstErr;
      }

      // Fallback: copy DB + WAL/SHM to an isolated temp directory and open snapshot read-only
      const tmpDir = path.join(
        os.tmpdir(),
        `agent-history-snap-${crypto.randomBytes(6).toString("hex")}`
      );
      try {
        fs.mkdirSync(tmpDir, { recursive: true });
        const baseName = path.basename(dbPath);
        const snapDbPath = path.join(tmpDir, baseName);
        fs.copyFileSync(dbPath, snapDbPath);

        for (const suffix of ["-wal", "-shm"]) {
          const companion = `${dbPath}${suffix}`;
          if (fs.existsSync(companion)) {
            try {
              fs.copyFileSync(companion, `${snapDbPath}${suffix}`);
            } catch {
              // Ignore optional WAL/SHM copy race
            }
          }
        }

        const snapDb = new DatabaseSyncCtor(snapDbPath, { readOnly: true });
        try {
          return fn(snapDb);
        } finally {
          snapDb.close();
        }
      } catch {
        throw firstErr;
      } finally {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // Ignore temp cleanup failure
        }
      }
    }
  }

  protected getTableNames(db: DatabaseSync): Set<string> {
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    return new Set(rows.map((r) => r.name));
  }
}
