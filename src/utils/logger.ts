import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40
};

class StderrLogger {
  private minLevel: LogLevel =
    (process.env.AGENT_HISTORY_SKILL_LOG_LEVEL as LogLevel | undefined) ?? "warn";
  private logFilePath: string | null = null;

  configure(options: { level?: LogLevel; logToFile?: boolean; dataDir?: string }): void {
    if (options.level && options.level in LEVEL_PRIORITY) {
      this.minLevel = options.level;
    }
    if (options.logToFile) {
      const dir = options.dataDir ?? path.join(os.homedir(), ".agent-history-skill");
      try {
        fs.mkdirSync(dir, { recursive: true });
        this.logFilePath = path.join(dir, "skill.log");
      } catch {
        this.logFilePath = null;
      }
    }
  }

  private emit(level: LogLevel, message: string, meta?: unknown): void {
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[this.minLevel]) {
      return;
    }
    const ts = new Date().toISOString();
    const suffix = meta !== undefined ? ` ${safeSerialize(meta)}` : "";
    const line = `[${ts}] [${level.toUpperCase()}] ${message}${suffix}\n`;

    // Strictly write to stderr only; stdout is reserved for STDIO MCP JSON-RPC.
    process.stderr.write(line);

    if (this.logFilePath) {
      try {
        fs.appendFileSync(this.logFilePath, line, "utf8");
      } catch {
        // Ignore file logging failure.
      }
    }
  }

  debug(message: string, meta?: unknown): void {
    this.emit("debug", message, meta);
  }

  info(message: string, meta?: unknown): void {
    this.emit("info", message, meta);
  }

  warn(message: string, meta?: unknown): void {
    this.emit("warn", message, meta);
  }

  error(message: string, meta?: unknown): void {
    this.emit("error", message, meta);
  }
}

function safeSerialize(value: unknown): string {
  if (value instanceof Error) {
    return `${value.name}: ${value.message}`;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export const logger = new StderrLogger();
