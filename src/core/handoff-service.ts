import type {
  AppConfig,
  HandoffContext,
  HandoffSessionSummary,
  Message
} from "../models/types.js";
import type { HistoryRepository } from "../storage/repositories.js";
import type { IndexingService } from "./indexing-service.js";
import type { ProjectResolver } from "./project-resolver.js";
import type { LiveSessionReader } from "./live-reader.js";
import { normalizePath } from "../utils/paths.js";
import { redactSecrets, truncateText } from "../utils/redaction.js";

export interface GetHandoffParams {
  projectPath: string;
  excludeAgent?: string;
  sourceAgents?: string[];
  maxSessions?: number;
  maxContextChars?: number;
}

export class HandoffService {
  constructor(
    private readonly repo: HistoryRepository,
    private readonly indexing: IndexingService,
    private readonly projectResolver: ProjectResolver,
    private readonly liveReader: LiveSessionReader,
    private readonly config: AppConfig
  ) {}

  /**
   * Locate the latest 1..N sessions for this project in other agents via the lightweight
   * project-tag catalog, then read pure user/assistant dialog live from their original files.
   */
  async getHandoffContext(params: GetHandoffParams): Promise<HandoffContext> {
    await this.indexing.sync();

    const normalizedProjectPath = normalizePath(params.projectPath);
    const projectId = this.projectResolver.resolveQueryProjectId(params.projectPath);
    const excludeAgents = params.excludeAgent ? [params.excludeAgent] : [];
    const maxSessions = Math.min(Math.max(params.maxSessions ?? 3, 1), 10);
    const budgetChars = Math.min(
      Math.max(params.maxContextChars ?? this.config.general.maxContextChars, 1000),
      100_000
    );

    const sessionRecords = this.repo.listSessionRecords({
      projectId,
      agents: params.sourceAgents,
      excludeAgents,
      sort: "updated_desc",
      limit: maxSessions
    });

    const shouldRedact = this.config.privacy.redactSecrets;
    const summaries: HandoffSessionSummary[] = [];
    const includedAgents = new Set<string>();
    let usedChars = 0;
    let truncated = false;

    const perSessionBudget = Math.max(
      Math.floor(budgetChars / Math.max(sessionRecords.length, 1)),
      1500
    );

    for (const rec of sessionRecords) {
      if (usedChars >= budgetChars) {
        truncated = true;
        break;
      }

      const activeBranch =
        typeof rec.session.branch_metadata?.active_branch_id === "string"
          ? rec.session.branch_metadata.active_branch_id
          : undefined;

      // Read pure dialog live from the original file (no tool_result noise)
      const live = await this.liveReader.readSessionMessages(rec, {
        branchId: activeBranch,
        includeToolCalls: false,
        offset: 0,
        limit: 400
      });

      const ses = live.session;
      const coreMsgs = live.messages;
      if (coreMsgs.length === 0) continue;

      includedAgents.add(ses.agent_id);

      const firstUser = coreMsgs.find(
        (m) => m.role === "user" && m.message_type === "text" && m.content.trim().length > 0
      );
      const initialRequest = firstUser
        ? truncateText(redactSecrets(firstUser.content, shouldRedact), 1200)
        : null;

      const sessionBudget = Math.min(perSessionBudget, budgetChars - usedChars);
      let sessionChars = (initialRequest?.length ?? 0) + (ses.title?.length ?? 0) + 200;

      const selected: Message[] = [];
      for (let i = coreMsgs.length - 1; i >= 0; i--) {
        const m = coreMsgs[i]!;
        if (firstUser && m.id === firstUser.id) continue;

        const text = truncateText(redactSecrets(m.content, shouldRedact), 2200);
        if (sessionChars + text.length > sessionBudget && selected.length >= 2) {
          truncated = true;
          break;
        }
        selected.push({ ...m, content: text });
        sessionChars += text.length;
      }

      selected.reverse();

      const keptCount = selected.length + (firstUser ? 1 : 0);
      const omittedMiddle = Math.max(0, coreMsgs.length - keptCount);
      if (omittedMiddle > 0) truncated = true;

      usedChars += sessionChars;

      summaries.push({
        session_id: ses.id,
        native_session_id: ses.native_session_id,
        agent_id: ses.agent_id,
        title: ses.title ? redactSecrets(ses.title, shouldRedact) : ses.title,
        created_at: ses.created_at,
        updated_at: ses.updated_at,
        source_path: ses.source_path,
        message_count: live.total,
        touched_files: ses.touched_files.slice(0, 30),
        initial_request: initialRequest,
        recent_messages: selected.map((m) => ({
          message_id: m.id,
          seq: m.seq,
          role: m.role,
          message_type: m.message_type,
          tool_name: m.tool_name,
          timestamp: m.timestamp,
          content: m.content
        })),
        omitted_middle_messages: omittedMiddle
      });
    }

    return {
      project_id: projectId,
      project_path: normalizedProjectPath,
      excluded_agents: excludeAgents,
      included_agents: [...includedAgents].sort(),
      sessions: summaries,
      total_chars: usedChars,
      truncated,
      read_hint:
        "Dialog turns above were read live from each tool's original session files (tool_result omitted). Run `read <session_id> --agent <agent> --offset <n> --limit <n>` for omitted middle turns."
    };
  }
}
