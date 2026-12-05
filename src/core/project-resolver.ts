import crypto from "node:crypto";
import path from "node:path";
import type { AppConfig, Session } from "../models/types.js";
import type { HistoryRepository, UpsertProjectInput } from "../storage/repositories.js";
import {
  commonDirectoryPrefix,
  findGitRoot,
  normalizePath,
  pathCompareKey
} from "../utils/paths.js";

export class ProjectResolver {
  private readonly excludedCompareKeys: Set<string>;

  constructor(
    private readonly repo: HistoryRepository,
    config: AppConfig
  ) {
    this.excludedCompareKeys = new Set(
      config.privacy.excludeProjects
        .map((p) => pathCompareKey(p))
        .filter((p) => p.length > 0)
    );
  }

  isExcludedProjectPath(rawPath: string | null | undefined): boolean {
    if (!rawPath || this.excludedCompareKeys.size === 0) return false;
    const key = pathCompareKey(rawPath);
    for (const ex of this.excludedCompareKeys) {
      if (key === ex || key.startsWith(`${ex}/`)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Resolve a session's canonical project identity and persist/update the project table.
   */
  resolveForSession(session: Session): {
    projectId: string | null;
    canonicalRoot: string | null;
    excluded: boolean;
  } {
    let candidatePath = session.cwd ? normalizePath(session.cwd) : null;

    // Fallback: infer from absolute touched file paths if cwd is missing
    if (!candidatePath && session.touched_files.length > 0) {
      const absPaths = session.touched_files.filter((p) => /^([a-zA-Z]:\/|\/)/.test(p));
      if (absPaths.length > 0) {
        candidatePath = commonDirectoryPrefix(absPaths);
      }
    }

    if (!candidatePath) {
      return { projectId: null, canonicalRoot: null, excluded: false };
    }

    if (this.isExcludedProjectPath(candidatePath)) {
      return { projectId: null, canonicalRoot: candidatePath, excluded: true };
    }

    const gitInfo = findGitRoot(candidatePath);
    const canonicalRoot = gitInfo
      ? gitInfo.isWorktree && gitInfo.mainRepoRoot
        ? gitInfo.mainRepoRoot
        : gitInfo.gitRoot
      : candidatePath;

    if (this.isExcludedProjectPath(canonicalRoot)) {
      return { projectId: null, canonicalRoot, excluded: true };
    }

    const compareKey = pathCompareKey(canonicalRoot);
    const existingId = this.repo.findProjectIdByCompareKey(compareKey);
    const projectId = existingId ?? makeProjectId(compareKey);

    const worktreePaths: string[] = [];
    if (gitInfo?.isWorktree && gitInfo.gitRoot !== canonicalRoot) {
      worktreePaths.push(gitInfo.gitRoot);
    }

    const displayName =
      path.basename(canonicalRoot) || canonicalRoot;

    const input: UpsertProjectInput = {
      project_id: projectId,
      display_name: displayName,
      canonical_root_path: canonicalRoot,
      compare_key: compareKey,
      git_remote_urls: gitInfo?.remoteUrls ?? [],
      worktree_paths: worktreePaths
    };
    this.repo.upsertProject(input);

    return { projectId, canonicalRoot, excluded: false };
  }

  /**
   * Resolve an incoming user/MCP `project_path` parameter to a stored `project_id`.
   * Handles subdirectories and git worktrees gracefully.
   */
  resolveQueryProjectId(rawProjectPath?: string | null): string | null {
    if (!rawProjectPath || !rawProjectPath.trim()) return null;

    const norm = normalizePath(rawProjectPath);
    if (!norm) return null;

    // 1. Direct match on normalized path
    const direct = this.repo.findProjectIdByCompareKey(pathCompareKey(norm));
    if (direct) return direct;

    // 2. Match via enclosing Git root or main worktree root
    const gitInfo = findGitRoot(norm);
    if (gitInfo) {
      const target =
        gitInfo.isWorktree && gitInfo.mainRepoRoot
          ? gitInfo.mainRepoRoot
          : gitInfo.gitRoot;
      const byGit = this.repo.findProjectIdByCompareKey(pathCompareKey(target));
      if (byGit) return byGit;
    }

    // 3. Prefix match against known canonical roots (when caller passes a subdirectory)
    const queryKey = pathCompareKey(norm);
    const knownProjects = this.repo.listProjects(false);
    let bestMatch: { id: string; len: number } | null = null;

    for (const p of knownProjects) {
      if (!p.canonical_root_path) continue;
      const rootKey = pathCompareKey(p.canonical_root_path);
      if (
        queryKey === rootKey ||
        queryKey.startsWith(`${rootKey}/`) ||
        p.worktree_paths.some((w) => {
          const wk = pathCompareKey(w);
          return queryKey === wk || queryKey.startsWith(`${wk}/`);
        })
      ) {
        if (!bestMatch || rootKey.length > bestMatch.len) {
          bestMatch = { id: p.project_id, len: rootKey.length };
        }
      }
    }

    if (bestMatch) return bestMatch.id;

    // Return deterministic non-matching ID so callers filtering by an unknown path get 0 results instead of all projects
    return makeProjectId(queryKey);
  }
}

function makeProjectId(compareKey: string): string {
  return `proj_${crypto.createHash("sha1").update(compareKey).digest("hex").slice(0, 12)}`;
}
