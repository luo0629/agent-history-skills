import fs from "node:fs";
import path from "node:path";
import { getDatabaseSync, type DatabaseSync } from "../utils/sqlite.js";
import { CURRENT_SCHEMA_VERSION, DROP_ALL_TABLES_SQL, SCHEMA_DDL } from "./schema.js";
import { logger } from "../utils/logger.js";

export class IndexDatabase {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    const DatabaseSyncCtor = getDatabaseSync();
    this.db = new DatabaseSyncCtor(dbPath);
    this.initialize();
  }

  private initialize(): void {
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (this.dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
    }
    this.db.exec("PRAGMA foreign_keys = ON;");

    const existingVersion = this.readSchemaVersion();
    if (existingVersion !== null && existingVersion !== CURRENT_SCHEMA_VERSION) {
      logger.info(
        `Index schema version changed (${existingVersion} -> ${CURRENT_SCHEMA_VERSION}); rebuilding cache.`
      );
      this.db.exec(DROP_ALL_TABLES_SQL);
    }

    this.db.exec(SCHEMA_DDL);
    this.setMeta("schema_version", CURRENT_SCHEMA_VERSION);
  }

  private readSchemaVersion(): string | null {
    try {
      const table = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
        .get() as { name?: string } | undefined;
      if (!table?.name) return null;
      const row = this.db
        .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
        .get() as { value?: string } | undefined;
      return row?.value ?? null;
    } catch {
      return null;
    }
  }

  getMeta(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(key) as { value?: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      )
      .run(key, value);
  }

  withTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  resetAll(): void {
    this.withTransaction(() => {
      this.db.exec("DELETE FROM dialog_fts;");
      this.db.exec("DELETE FROM sessions;");
      this.db.exec("DELETE FROM indexed_files;");
      this.db.exec("DELETE FROM projects;");
      this.db.exec("DELETE FROM meta WHERE key != 'schema_version';");
    });
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // Ignore close error
    }
  }
}
