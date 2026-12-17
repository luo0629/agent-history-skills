import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "./models/types.js";
import { expandHome } from "./utils/paths.js";
import { logger } from "./utils/logger.js";

export const ALL_AGENT_IDS = [
  "codex",
  "claude",
  "qoder",
  "deepseek_harness",
  "gemini",
  "pi",
  "opencode",
  "aider",
  "copilot_cli",
  "vscode_copilot",
  "cursor",
  "antigravity",
  "cline",
  "roo_code",
  "kiro",
  "augment",
  "windsurf",
  "universal_import"
] as const;

export function getDefaultConfigPath(): string {
  return (
    process.env.AGENT_HISTORY_SKILL_CONFIG ??
    path.join(os.homedir(), ".agent-history-skill", "config.json")
  );
}

export function createDefaultConfig(): AppConfig {
  const agents: Record<string, { enabled: boolean; dataDir: string }> = {};
  for (const id of ALL_AGENT_IDS) {
    agents[id] = {
      enabled: true,
      dataDir: id === "universal_import" ? "~/.agent-history-skill/imports" : ""
    };
  }
  return {
    general: {
      databasePath: "~/.agent-history-skill/index.db",
      autoDiscover: true,
      readOnlySources: true,
      syncDebounceSeconds: 3,
      maxContextChars: 20000,
      maxToolResultIndexChars: 1500
    },
    agents,
    privacy: {
      redactSecrets: true,
      excludeProjects: [],
      excludePatterns: ["*.env", "*secret*", "*credential*"]
    }
  };
}

export function loadConfig(configPath = getDefaultConfigPath()): AppConfig {
  const defaults = createDefaultConfig();
  const resolvedPath = expandHome(configPath);

  if (!fs.existsSync(resolvedPath)) {
    return resolveConfigPaths(defaults);
  }

  try {
    const raw = fs.readFileSync(resolvedPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const validated = validateConfig(parsed, defaults);
    return resolveConfigPaths(validated);
  } catch (err) {
    logger.warn(`Failed to parse config at ${resolvedPath}; falling back to defaults`, err);
    return resolveConfigPaths(defaults);
  }
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function clampNumber(val: unknown, fallback: number, min: number, max: number, integer = false): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  const n = integer ? Math.trunc(val) : val;
  return Math.min(Math.max(n, min), max);
}

function validateConfig(input: unknown, defaults: AppConfig): AppConfig {
  if (!isRecord(input)) {
    throw new Error("Config root must be a JSON object");
  }

  const rawGeneral = isRecord(input.general) ? input.general : {};
  const general: AppConfig["general"] = {
    databasePath:
      typeof rawGeneral.databasePath === "string" && rawGeneral.databasePath.trim()
        ? rawGeneral.databasePath
        : defaults.general.databasePath,
    autoDiscover:
      typeof rawGeneral.autoDiscover === "boolean"
        ? rawGeneral.autoDiscover
        : defaults.general.autoDiscover,
    readOnlySources:
      typeof rawGeneral.readOnlySources === "boolean"
        ? rawGeneral.readOnlySources
        : defaults.general.readOnlySources,
    syncDebounceSeconds: clampNumber(
      rawGeneral.syncDebounceSeconds,
      defaults.general.syncDebounceSeconds,
      0,
      3600
    ),
    maxContextChars: clampNumber(
      rawGeneral.maxContextChars,
      defaults.general.maxContextChars,
      1000,
      200000,
      true
    ),
    maxToolResultIndexChars: clampNumber(
      rawGeneral.maxToolResultIndexChars,
      defaults.general.maxToolResultIndexChars,
      0,
      50000,
      true
    )
  };

  const agents: AppConfig["agents"] = { ...defaults.agents };
  if (isRecord(input.agents)) {
    for (const [id, entry] of Object.entries(input.agents)) {
      if (!isRecord(entry)) continue;
      const base = defaults.agents[id] ?? { enabled: true, dataDir: "" };
      agents[id] = {
        enabled: typeof entry.enabled === "boolean" ? entry.enabled : base.enabled,
        dataDir: typeof entry.dataDir === "string" ? entry.dataDir : base.dataDir
      };
    }
  }

  const rawPrivacy = isRecord(input.privacy) ? input.privacy : {};
  const privacy: AppConfig["privacy"] = {
    redactSecrets:
      typeof rawPrivacy.redactSecrets === "boolean"
        ? rawPrivacy.redactSecrets
        : defaults.privacy.redactSecrets,
    excludeProjects: Array.isArray(rawPrivacy.excludeProjects)
      ? rawPrivacy.excludeProjects.filter((v): v is string => typeof v === "string")
      : defaults.privacy.excludeProjects,
    excludePatterns: Array.isArray(rawPrivacy.excludePatterns)
      ? rawPrivacy.excludePatterns.filter((v): v is string => typeof v === "string")
      : defaults.privacy.excludePatterns
  };

  return { general, agents, privacy };
}

function resolveConfigPaths(cfg: AppConfig): AppConfig {
  const dbPath =
    process.env.AGENT_HISTORY_SKILL_DB ?? expandHome(cfg.general.databasePath);
  const agents: AppConfig["agents"] = {};
  for (const [id, entry] of Object.entries(cfg.agents)) {
    agents[id] = {
      enabled: entry.enabled,
      // Empty string means auto-discover; never interpret as current working directory.
      dataDir: entry.dataDir.trim() ? expandHome(entry.dataDir.trim()) : ""
    };
  }
  return {
    ...cfg,
    general: {
      ...cfg.general,
      databasePath: dbPath
    },
    agents
  };
}
