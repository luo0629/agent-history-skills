import type { AppConfig } from "./models/types.js";
import type { BaseAdapter } from "./adapters/base.js";
import { loadConfig } from "./config.js";
import { IndexDatabase } from "./storage/database.js";
import { HistoryRepository } from "./storage/repositories.js";
import { AdapterRegistry } from "./core/registry.js";
import { ProjectResolver } from "./core/project-resolver.js";
import { IndexingService } from "./core/indexing-service.js";
import { LiveSessionReader } from "./core/live-reader.js";
import { SearchService } from "./core/search-service.js";
import { SessionService } from "./core/session-service.js";
import { HandoffService } from "./core/handoff-service.js";

export interface RuntimeOptions {
  config?: AppConfig;
  configPath?: string;
  dbPath?: string;
  adapters?: BaseAdapter[];
}

export class AgentHistoryRuntime {
  public readonly config: AppConfig;
  public readonly indexDb: IndexDatabase;
  public readonly repo: HistoryRepository;
  public readonly registry: AdapterRegistry;
  public readonly projectResolver: ProjectResolver;
  public readonly indexing: IndexingService;
  public readonly liveReader: LiveSessionReader;
  public readonly search: SearchService;
  public readonly session: SessionService;
  public readonly handoff: HandoffService;

  constructor(options: RuntimeOptions = {}) {
    this.config = options.config ?? loadConfig(options.configPath);
    const dbPath = options.dbPath ?? this.config.general.databasePath;

    this.indexDb = new IndexDatabase(dbPath);
    this.repo = new HistoryRepository(this.indexDb);
    this.registry = new AdapterRegistry(this.config, options.adapters);
    this.projectResolver = new ProjectResolver(this.repo, this.config);
    this.indexing = new IndexingService(
      this.indexDb,
      this.repo,
      this.registry,
      this.projectResolver,
      this.config
    );
    this.liveReader = new LiveSessionReader(this.registry);
    this.search = new SearchService(
      this.repo,
      this.indexing,
      this.projectResolver,
      this.config
    );
    this.session = new SessionService(
      this.repo,
      this.indexing,
      this.projectResolver,
      this.liveReader,
      this.config
    );
    this.handoff = new HandoffService(
      this.repo,
      this.indexing,
      this.projectResolver,
      this.liveReader,
      this.config
    );
  }

  close(): void {
    this.indexDb.close();
  }
}
