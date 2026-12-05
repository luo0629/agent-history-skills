import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const IS_WINDOWS = process.platform === "win32";

export function expandHome(inputPath: string): string {
  if (!inputPath) return "";
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

/**
 * Normalize a filesystem path for consistent cross-platform storage and display:
 * - Resolves ~ and relative segments
 * - Uses forward slashes
 * - On Windows, uppercases drive letter (e.g. D:/Project/Arclight)
 * - Trims trailing slashes (except root like "/" or "D:/")
 */
export function normalizePath(rawPath: string): string {
  if (!rawPath) return "";
  let p = rawPath.trim();
  if (!p) return "";

  if (p.startsWith("file://")) {
    try {
      p = fileURLToPath(p);
    } catch {
      p = decodeURIComponent(p.replace(/^file:\/\/\/?/, ""));
    }
  }

  p = expandHome(p);

  // Handle Git Bash / MSYS style paths like /d/Project/Foo on Windows
  if (IS_WINDOWS && /^\/[a-zA-Z]\//.test(p)) {
    p = `${p[1]!.toUpperCase()}:${p.slice(2)}`;
  }

  // Preserve Windows drive paths cleanly even when running tests/tools on Linux/macOS
  const isWinDrive = /^[a-zA-Z]:[\\/]/.test(p);
  if (isWinDrive && !IS_WINDOWS) {
    p = path.win32.normalize(p).replace(/\\/g, "/");
    p = p[0]!.toUpperCase() + p.slice(1);
    if (p.length > 3) {
      p = p.replace(/\/+$/, "");
    }
    return p;
  }

  // Try resolving realpath if it exists on disk (handles symlinks and canonical casing)
  try {
    if (fs.existsSync(p)) {
      p = fs.realpathSync.native(p);
    } else {
      p = path.resolve(p);
    }
  } catch {
    p = path.resolve(p);
  }

  p = p.replace(/\\/g, "/");

  if (/^[a-z]:\//.test(p)) {
    p = p[0]!.toUpperCase() + p.slice(1);
  }

  // Remove trailing slash unless root ("/" or "D:/")
  if (p.length > 1 && !/^[A-Z]:\/$/.test(p)) {
    p = p.replace(/\/+$/, "");
  }

  return p;
}

/**
 * Comparison key for path equality (case-insensitive on Windows or for Windows drive paths).
 */
export function pathCompareKey(rawPath: string): string {
  const norm = normalizePath(rawPath);
  return IS_WINDOWS || /^[A-Z]:\//.test(norm) ? norm.toLowerCase() : norm;
}

/**
 * Find the enclosing Git root directory (supports standard .git dir and worktree .git file).
 */
export function findGitRoot(startPath: string): {
  gitRoot: string;
  isWorktree: boolean;
  mainRepoRoot: string | null;
  remoteUrls: string[];
} | null {
  let current = normalizePath(startPath);
  if (!current) return null;

  try {
    if (fs.existsSync(current) && fs.statSync(current).isFile()) {
      current = normalizePath(path.dirname(current));
    }
  } catch {
    return null;
  }

  const visited = new Set<string>();
  while (current && !visited.has(current)) {
    visited.add(current);
    const dotGit = path.join(current, ".git");
    if (fs.existsSync(dotGit)) {
      try {
        const stat = fs.statSync(dotGit);
        if (stat.isDirectory()) {
          const remoteUrls = readGitRemotes(path.join(dotGit, "config"));
          return {
            gitRoot: current,
            isWorktree: false,
            mainRepoRoot: null,
            remoteUrls
          };
        }
        if (stat.isFile()) {
          const content = fs.readFileSync(dotGit, "utf8");
          const match = content.match(/^gitdir:\s*(.+)$/m);
          let mainRepoRoot: string | null = null;
          let remoteUrls: string[] = [];
          if (match?.[1]) {
            const gitDir = path.resolve(current, match[1].trim());
            // Worktree gitdir typically looks like <main>/.git/worktrees/<name>
            const commonDirFile = path.join(gitDir, "commondir");
            let commonGitDir = gitDir;
            if (fs.existsSync(commonDirFile)) {
              const rel = fs.readFileSync(commonDirFile, "utf8").trim();
              commonGitDir = path.resolve(gitDir, rel);
            }
            if (path.basename(commonGitDir) === ".git") {
              mainRepoRoot = normalizePath(path.dirname(commonGitDir));
            }
            remoteUrls = readGitRemotes(path.join(commonGitDir, "config"));
          }
          return {
            gitRoot: current,
            isWorktree: true,
            mainRepoRoot,
            remoteUrls
          };
        }
      } catch {
        return {
          gitRoot: current,
          isWorktree: false,
          mainRepoRoot: null,
          remoteUrls: []
        };
      }
    }

    const parent = normalizePath(path.dirname(current));
    if (parent === current) break;
    current = parent;
  }

  return null;
}

function readGitRemotes(configPath: string): string[] {
  try {
    if (!fs.existsSync(configPath)) return [];
    const text = fs.readFileSync(configPath, "utf8");
    const urls: string[] = [];
    const regex = /^\s*url\s*=\s*(.+)$/gm;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      const url = m[1]?.trim();
      if (url && !urls.includes(url)) {
        urls.push(url);
      }
    }
    return urls;
  } catch {
    return [];
  }
}

/**
 * Decode Claude Code / Pi encoded directory names by validating segments against the real filesystem.
 * Examples:
 * - Claude Windows: "C--Users-nefli-Documents-Code-SQLAgent"
 * - Claude POSIX:   "-Users-alice-projects-my-app"
 * - Pi Windows:     "--D--Project-Arclight-Arclight--"
 * - Pi POSIX:       "--Users-alice-my-app--"
 */
export function decodeEncodedProjectDir(encodedName: string): string | null {
  let cleaned = encodedName.trim();
  if (!cleaned) return null;

  // Strip Pi leading/trailing "--"
  if (cleaned.startsWith("--") && cleaned.endsWith("--") && cleaned.length > 4) {
    cleaned = cleaned.slice(2, -2);
  }

  let rootPrefix = "";
  let rest = "";

  // Windows drive pattern: "D--Project-Arclight"
  const winMatch = cleaned.match(/^([a-zA-Z])--(.*)$/);
  if (winMatch) {
    rootPrefix = `${winMatch[1]!.toUpperCase()}:/`;
    rest = winMatch[2] ?? "";
  } else if (cleaned.startsWith("-")) {
    rootPrefix = "/";
    rest = cleaned.slice(1);
  } else {
    return null;
  }

  if (!rest) {
    return rootPrefix;
  }

  const tokens = rest.split("-").filter((t) => t.length > 0);
  // Try DFS matching actual directories on disk so hyphenated folder names (e.g. "my-app") resolve accurately.
  const matched = resolveTokensOnDisk(rootPrefix, tokens, 0);
  if (matched) {
    return normalizePath(matched);
  }

  // Fallback: direct join (best-effort when folder no longer exists on disk)
  return normalizePath(rootPrefix + tokens.join("/"));
}

function resolveTokensOnDisk(
  currentDir: string,
  tokens: string[],
  index: number
): string | null {
  if (index >= tokens.length) {
    return fs.existsSync(currentDir) ? currentDir : null;
  }
  if (!fs.existsSync(currentDir)) {
    return null;
  }

  // Try longest hyphen-joined segment first (e.g. "my-cool-app" before "my")
  const maxJoin = Math.min(tokens.length - index, 6);
  for (let len = maxJoin; len >= 1; len--) {
    const candidate = tokens.slice(index, index + len).join("-");
    const nextPath = path.join(currentDir, candidate);
    if (fs.existsSync(nextPath)) {
      const deeper = resolveTokensOnDisk(nextPath, tokens, index + len);
      if (deeper) return deeper;
    }
    // Also try underscore variant (some encoders turn _ into -)
    if (len > 1) {
      const underscoreCandidate = tokens.slice(index, index + len).join("_");
      const nextUnderscore = path.join(currentDir, underscoreCandidate);
      if (fs.existsSync(nextUnderscore)) {
        const deeper = resolveTokensOnDisk(nextUnderscore, tokens, index + len);
        if (deeper) return deeper;
      }
    }
  }
  return null;
}

/**
 * Check if a file path matches any simple glob/wildcard exclusion pattern.
 */
export function matchesExcludePattern(targetPath: string, patterns: string[]): boolean {
  if (!patterns.length) return false;
  const normalized = targetPath.replace(/\\/g, "/").toLowerCase();
  const base = path.basename(normalized);
  for (const rawPattern of patterns) {
    const pat = rawPattern.trim().toLowerCase();
    if (!pat) continue;
    const regexStr =
      "^" +
      pat
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".") +
      "$";
    const re = new RegExp(regexStr);
    if (re.test(base) || re.test(normalized)) {
      return true;
    }
  }
  return false;
}

/**
 * Get OS-specific application data directories (Windows AppData/LocalAppData, macOS App Support, Linux ~/.config).
 */
export function getAppDataDir(): string {
  if (process.platform === "win32") {
    return process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support");
  }
  return process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
}

export function getLocalDataDir(): string {
  if (process.platform === "win32") {
    return process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support");
  }
  return process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share");
}

/**
 * Find the longest common directory prefix of multiple absolute file paths.
 */
export function commonDirectoryPrefix(paths: string[]): string | null {
  const normalized = paths
    .map((p) => normalizePath(p))
    .filter((p) => p.length > 0);
  if (normalized.length === 0) return null;

  const splitLists = normalized.map((p) => p.split("/"));
  const first = splitLists[0]!;
  const common: string[] = [];

  for (let i = 0; i < first.length; i++) {
    const seg = first[i]!;
    const cmp = IS_WINDOWS ? seg.toLowerCase() : seg;
    if (
      splitLists.every((parts) => {
        const candidate = parts[i];
        if (candidate === undefined) return false;
        return (IS_WINDOWS ? candidate.toLowerCase() : candidate) === cmp;
      })
    ) {
      common.push(seg);
    } else {
      break;
    }
  }

  if (common.length <= 1) return null;
  let result = common.join("/");
  if (result.length === 2 && /^[A-Z]:$/.test(result)) {
    return null;
  }
  try {
    if (fs.existsSync(result)) {
      if (fs.statSync(result).isFile()) {
        result = normalizePath(path.dirname(result));
      }
    } else if (path.extname(result).length > 0 && path.extname(result).length <= 8) {
      result = normalizePath(path.dirname(result));
    }
  } catch {
    // Keep prefix as-is
  }
  return result;
}
