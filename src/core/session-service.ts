import type { AppConfig, Message, Project, Session } from "../models/types.js";
import type { HistoryRepository } from "../storage/repositories.js";
import type { IndexingService } from "./indexing-service.js";
import type { ProjectResolver } from "./project-resolver.js";
import type { LiveSessionReader } from "./live-reader.js";
import { redactSecrets } from "../utils/redaction.js";

export class SessionService {
  constructor(
    private readonly repo: HistoryRepository,
    private readonly indexing: IndexingService,
    private readonly projectResolver: ProjectResolver,
    private readonly liveReader: LiveSessionReader,
    private readonly config: AppConfig
  ) {}

  async listProjects(includeUnknown = false): Promise<Project[]> {
    await this.indexing.sync();
    return this.repo.listProjects(includeUnknown);
  }

  async listSessions(params: {
    projectPath?: string;
    agents?: string[];
    sort?: "updated_desc" | "updated_asc" | "created_desc";
    limit?: number;
    offset?: number;
  }): Promise<{ project_id: string | null; sessions: Session[] }> {
    await this.indexing.sync();
    const projectId = this.projectResolver.resolveQueryProjectId(params.projectPath);
    const shouldRedact = this.config.privacy.redactSecrets;
    const sessions = this.repo
      .listSessions({
        projectId,
        agents: params.agents,
        sort: params.sort ?? "updated_desc",
        limit: params.limit ?? 30,
        offset: params.offset ?? 0
      })
      .map((s) => ({
        ...s,
        title: s.title ? redactSecrets(s.title, shouldRedact) : s.title
      }));
    return { project_id: projectId, sessions };
  }

  /**
   * Look up the session catalog card by ID, then read pure dialog messages live
   * directly from the original agent session file on disk.
   */
  async readSession(params: {
    agent?: string;
    sessionId: string;
    branchId?: string;
    includeToolCalls?: boolean;
    offset?: number;
    limit?: number;
  }): Promise<{
    session: Session | null;
    total_messages: number;
    offset: number;
    limit: number;
    has_more: boolean;
    messages: Message[];
  }> {
    await this.indexing.sync();
    const record = this.repo.getSessionRecord(params.agent, params.sessionId);
    const offset = Math.max(params.offset ?? 0, 0);
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 500);

    if (!record) {
      return {
        session: null,
        total_messages: 0,
        offset,
        limit,
        has_more: false,
        messages: []
      };
    }

    const { session, messages: rawMessages, total } =
      await this.liveReader.readSessionMessages(record, {
        branchId: params.branchId,
        includeToolCalls: params.includeToolCalls ?? false,
        offset,
        limit
      });

    const shouldRedact = this.config.privacy.redactSecrets;
    const redactedSession = {
      ...session,
      title: session.title ? redactSecrets(session.title, shouldRedact) : session.title
    };
    const messages = rawMessages.map((m) => ({
      ...m,
      content: redactSecrets(m.content, shouldRedact)
    }));

    return {
      session: redactedSession,
      total_messages: total,
      offset,
      limit,
      has_more: offset + messages.length < total,
      messages
    };
  }
}
