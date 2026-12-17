import path from "node:path";
import type { AppConfig, IndexedFileRecord, SessionDescriptor } from "../models/types.js";
import type { IndexDatabase } from "../storage/database.js";
import type { HistoryRepository } from "../storage/repositories.js";
import type { AdapterRegistry } from "./registry.js";
import type { ProjectResolver } from "./project-resolver.js";
import type { BaseAdapter } from "../adapters/base.js";
import { tryAcquireFileLock } from "../utils/file-lock.js";
import { matchesExcludePattern } from "../utils/paths.js";
import { logger } from "../utils/logger.js";

export interface SyncReport {
  skipped: boolean;
  reason?: string;
  scannedFiles: number;
  updatedFiles: number;
  pendingFiles: number;
  deletedFiles: number;
  errorFiles: number;
  durationMs: number;
}

interface PendingTask {
  adapter: BaseAdapter;
  desc: SessionDescriptor;
  sourceKey: string;
}

export class IndexingService {
  private readonly lockPath: string;

  constructor(
    private readonly indexDb: IndexDatabase,
    private readonly repo: HistoryRepository,
    private readonly registry: AdapterRegistry,
    private readonly projectResolver: ProjectResolver,
    private readonly config: AppConfig
  ) {
    this.lockPath =
      indexDb.dbPath === ":memory:"
        ? ""
        : path.join(path.dirname(indexDb.dbPath), "sync.lock");
  }

  /**
   * Perform progressive, newest-first Lazy Sync:
   * - Skips if synced within `syncDebounceSeconds` (unless force=true)
   * - Acquires cross-process atomic lock; if busy, returns immediately so reads never block
   * - Prioritizes newest files across all adapters within `timeBudgetMs` (default 3000ms for MCP queries)
   *   so even multi-GB histories never time out an MCP tool call.
   */
  async sync(
    options: {
      force?: boolean;
      fullRebuild?: boolean;
      agentFilter?: string;
      timeBudgetMs?: number;
    } = {}
  ): Promise<SyncReport> {
    const startMs = Date.now();
    const timeBudgetMs =
      options.timeBudgetMs ?? (options.fullRebuild ? Number.POSITIVE_INFINITY : 3000);

    if (!options.force && !options.fullRebuild) {
      const lastSyncStr = this.indexDb.getMeta("last_sync_epoch_ms");
      const lastSyncMs = lastSyncStr ? Number(lastSyncStr) : 0;
      const debounceMs = this.config.general.syncDebounceSeconds * 1000;
      if (debounceMs > 0 && lastSyncMs > 0 && Date.now() - lastSyncMs < debounceMs) {
        return {
          skipped: true,
          reason: "debounced",
          scannedFiles: 0,
          updatedFiles: 0,
          pendingFiles: 0,
          deletedFiles: 0,
          errorFiles: 0,
          durationMs: Date.now() - startMs
        };
      }
    }

    const lock = this.lockPath ? tryAcquireFileLock(this.lockPath) : { release: () => {} };
    if (!lock) {
      return {
        skipped: true,
        reason: "lock_busy",
        scannedFiles: 0,
        updatedFiles: 0,
        pendingFiles: 0,
        deletedFiles: 0,
        errorFiles: 0,
        durationMs: Date.now() - startMs
      };
    }

    try {
      if (options.fullRebuild && !options.agentFilter) {
        this.indexDb.resetAll();
      }

      const allAdapters = options.agentFilter
        ? [this.registry.get(options.agentFilter)].filter((x): x is BaseAdapter => Boolean(x))
        : this.registry.getAll();

      const primaryAdapters = allAdapters.filter((a) => a.agentId !== "aider");
      const aiderAdapter = allAdapters.find((a) => a.agentId === "aider");

      let scannedFiles = 0;
      let updatedFiles = 0;
      let deletedFiles = 0;
      let errorFiles = 0;

      // Phase 1: fast metadata discovery across all primary adapters + delete vanished files
      const perAdapterPending = new Map<string, PendingTask[]>();
      const knownRootsInitial = this.repo.getAllKnownProjectRoots();

      for (const adapter of primaryAdapters) {
        const res = await this.collectPendingForAdapter(adapter, knownRootsInitial, options.fullRebuild);
        scannedFiles += res.scanned;
        deletedFiles += res.deleted;
        errorFiles += res.errors;
        if (res.pending.length > 0) {
          // Newest first per adapter
          res.pending.sort((a, b) => b.desc.mtime_ms - a.desc.mtime_ms);
          perAdapterPending.set(adapter.agentId, res.pending);
        }
      }

      // Build fair newest-first queue: first take top 3 newest per adapter so every active tool
      // gets its latest sessions indexed immediately, then interleave remaining by mtime DESC.
      const priorityQueue: PendingTask[] = [];
      const restQueue: PendingTask[] = [];
      for (const tasks of perAdapterPending.values()) {
        priorityQueue.push(...tasks.slice(0, 3));
        restQueue.push(...tasks.slice(3));
      }
      priorityQueue.sort((a, b) => b.desc.mtime_ms - a.desc.mtime_ms);
      restQueue.sort((a, b) => b.desc.mtime_ms - a.desc.mtime_ms);

      const orderedTasks = [...priorityQueue, ...restQueue];
      let processedCount = 0;

      for (const task of orderedTasks) {
        if (
          processedCount > 0 &&
          Number.isFinite(timeBudgetMs) &&
          Date.now() - startMs >= timeBudgetMs
        ) {
          break;
        }
        const ok = await this.processPendingTask(task);
        processedCount++;
        if (ok) updatedFiles++;
        else errorFiles++;
      }

      // Phase 2: Aider checks canonical project roots discovered so far
      let aiderPendingCount = 0;
      if (aiderAdapter) {
        const knownRootsAfter = this.repo.getAllKnownProjectRoots();
        const aiderRes = await this.collectPendingForAdapter(aiderAdapter, knownRootsAfter, options.fullRebuild);
        scannedFiles += aiderRes.scanned;
        deletedFiles += aiderRes.deleted;
        errorFiles += aiderRes.errors;
        aiderRes.pending.sort((a, b) => b.desc.mtime_ms - a.desc.mtime_ms);
        for (const task of aiderRes.pending) {
          if (
            Number.isFinite(timeBudgetMs) &&
            Date.now() - startMs >= timeBudgetMs
          ) {
            aiderPendingCount++;
            continue;
          }
          const ok = await this.processPendingTask(task);
          if (ok) updatedFiles++;
          else errorFiles++;
        }
      }

      const pendingFiles = Math.max(0, orderedTasks.length - processedCount) + aiderPendingCount;
      // Checking one agent must not debounce the first query for another agent.
      if (!options.agentFilter) {
        this.indexDb.setMeta("last_sync_epoch_ms", String(Date.now()));
      }

      return {
        skipped: false,
        scannedFiles,
        updatedFiles,
        pendingFiles,
        deletedFiles,
        errorFiles,
        durationMs: Date.now() - startMs
      };
    } finally {
      lock.release();
    }
  }

  private async collectPendingForAdapter(
    adapter: BaseAdapter,
    knownProjectRoots: string[],
    reparse = false
  ): Promise<{ scanned: number; deleted: number; errors: number; pending: PendingTask[] }> {
    let scanned = 0;
    let deleted = 0;
    const pending: PendingTask[] = [];

    let descriptors: SessionDescriptor[];
    try {
      descriptors = await adapter.discoverSessions({ knownProjectRoots });
    } catch (err) {
      logger.warn(`Adapter ${adapter.agentId} discovery failed`, err);
      return { scanned: 0, deleted: 0, errors: 1, pending };
    }

    const existingMap = this.repo.getIndexedFilesByAgent(adapter.agentId);
    const seenKeys = new Set<string>();

    for (const desc of descriptors) {
      if (matchesExcludePattern(desc.source_path, this.config.privacy.excludePatterns)) {
        continue;
      }
      scanned++;
      const sourceKey = `${adapter.agentId}:${desc.source_path}`;
      seenKeys.add(sourceKey);

      const prev = existingMap.get(sourceKey);
      const unchanged =
        prev &&
        prev.status === "ok" &&
        prev.file_size === desc.file_size &&
        Math.abs(prev.mtime_ms - desc.mtime_ms) < 1;

      if (reparse || !unchanged) {
        pending.push({ adapter, desc, sourceKey });
      }
    }

    for (const [sourceKey] of existingMap.entries()) {
      if (!seenKeys.has(sourceKey)) {
        this.repo.deleteIndexedFile(sourceKey);
        deleted++;
      }
    }

    return { scanned, deleted, errors: 0, pending };
  }

  private async processPendingTask(task: PendingTask): Promise<boolean> {
    const { adapter, desc, sourceKey } = task;
    try {
      const parsedList = await adapter.parseDescriptor(desc);
      const readySessions = [];
      const sessionIds: string[] = [];

      for (const parsed of parsedList) {
        const resolved = this.projectResolver.resolveForSession(parsed.session);
        if (resolved.excluded) continue;
        parsed.session.project_id = resolved.projectId;
        if (!parsed.session.cwd && resolved.canonicalRoot) {
          parsed.session.cwd = resolved.canonicalRoot;
        }
        readySessions.push({ session: parsed.session, messages: parsed.messages });
        sessionIds.push(parsed.session.id);
      }

      const record: IndexedFileRecord = {
        source_key: sourceKey,
        agent_id: adapter.agentId,
        source_path: desc.source_path,
        file_size: desc.file_size,
        mtime_ms: desc.mtime_ms,
        session_ids: sessionIds,
        status: "ok",
        error_message: null,
        indexed_at: new Date().toISOString()
      };

      this.repo.saveIndexedFileSessions(record, desc.extra ?? {}, readySessions);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`Failed to parse ${desc.source_path} (${adapter.agentId}): ${msg}`);
      const errRecord: IndexedFileRecord = {
        source_key: sourceKey,
        agent_id: adapter.agentId,
        source_path: desc.source_path,
        file_size: desc.file_size,
        mtime_ms: desc.mtime_ms,
        session_ids: [],
        status: "error",
        error_message: msg,
        indexed_at: new Date().toISOString()
      };
      this.repo.saveIndexedFileSessions(errRecord, desc.extra ?? {}, []);
      return false;
    }
  }
}
