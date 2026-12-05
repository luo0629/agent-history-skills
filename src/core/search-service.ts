import type { AppConfig, SearchHit } from "../models/types.js";
import type { HistoryRepository } from "../storage/repositories.js";
import type { IndexingService } from "./indexing-service.js";
import type { ProjectResolver } from "./project-resolver.js";
import { buildFtsQuery } from "../utils/tokenizer.js";
import { redactSecrets } from "../utils/redaction.js";

export interface SearchHistoryParams {
  query: string;
  projectPath?: string;
  agents?: string[];
  roles?: string[];
  limit?: number;
}

export class SearchService {
  constructor(
    private readonly repo: HistoryRepository,
    private readonly indexing: IndexingService,
    private readonly projectResolver: ProjectResolver,
    private readonly config: AppConfig
  ) {}

  async search(params: SearchHistoryParams): Promise<{
    query: string;
    fts_query: string;
    project_id: string | null;
    total_returned: number;
    results: SearchHit[];
  }> {
    await this.indexing.sync();

    const ftsQuery = buildFtsQuery(params.query);
    const projectId = this.projectResolver.resolveQueryProjectId(params.projectPath);

    if (!ftsQuery) {
      return {
        query: params.query,
        fts_query: "",
        project_id: projectId,
        total_returned: 0,
        results: []
      };
    }

    const rawHits = this.repo.searchFts({
      ftsQuery,
      projectId,
      agents: params.agents,
      roles: params.roles,
      limit: params.limit ?? 20
    });

    const shouldRedact = this.config.privacy.redactSecrets;
    const results: SearchHit[] = rawHits.map((hit) => ({
      ...hit,
      session_title: hit.session_title
        ? redactSecrets(hit.session_title, shouldRedact)
        : hit.session_title,
      content: redactSecrets(hit.content, shouldRedact),
      snippet: redactSecrets(hit.snippet, shouldRedact)
    }));

    return {
      query: params.query,
      fts_query: ftsQuery,
      project_id: projectId,
      total_returned: results.length,
      results
    };
  }
}
