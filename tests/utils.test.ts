import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildFtsQuery, tokenizeForFts } from "../src/utils/tokenizer.js";
import {
  isSelfMcpTool,
  redactSecrets,
  stripBinaryPayloads,
  wrapHistoricalData
} from "../src/utils/redaction.js";
import {
  commonDirectoryPrefix,
  decodeEncodedProjectDir,
  matchesExcludePattern,
  normalizePath,
  pathCompareKey
} from "../src/utils/paths.js";
import { tryAcquireFileLock } from "../src/utils/file-lock.js";
import { toIsoTimestamp } from "../src/utils/timestamps.js";

describe("tokenizer (Chinese + English + code identifiers)", () => {
  it("segments Chinese phrases and splits camelCase / snake_case identifiers", () => {
    const tokens = tokenizeForFts(
      "继续实现视频生成工作流 ProjectResolver get_handoff_context"
    );
    expect(tokens).toContain("视频");
    expect(tokens).toContain("工作流");
    expect(tokens).toContain("project");
    expect(tokens).toContain("resolver");
    expect(tokens).toContain("handoff");
    expect(tokens).toContain("context");
  });

  it("builds safe FTS5 queries without syntax errors on punctuation", () => {
    const q1 = buildFtsQuery('LangGraph "多 Agent" 架构设计!!');
    expect(q1).toContain('"langgraph"');
    expect(q1).toContain('"agent"');
    expect(q1).not.toContain("!!");
  });
});

describe("redaction & self-pollution protection", () => {
  it("masks API keys, GitHub tokens, Bearer tokens, and DB passwords", () => {
    const sample = [
      "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "token: ghp_1234567890abcdefghijklmnopqrstuvwx",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload",
      "postgres://admin:supersecretpass@localhost:5432/app"
    ].join("\n");

    const redacted = redactSecrets(sample, true);
    expect(redacted).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
    expect(redacted).not.toContain("supersecretpass");
    expect(redacted).toContain("****");
  });

  it("strips large base64 data URIs", () => {
    const fakeImg = `data:image/png;base64,${"A".repeat(200)}`;
    expect(stripBinaryPayloads(fakeImg)).toBe("[omitted base64 media]");
  });

  it("detects self history tool calls to prevent recursion", () => {
    expect(isSelfMcpTool("get_handoff_context")).toBe(true);
    expect(isSelfMcpTool("mcp__agent-history__search_history")).toBe(true);
    expect(isSelfMcpTool("read_file")).toBe(false);
  });

  it("wraps untrusted historical data with provenance attributes", () => {
    const wrapped = wrapHistoricalData("hello", {
      source: "codex",
      sessionId: "codex:123"
    });
    expect(wrapped).toContain('<historical_session_data source="codex" session_id="codex:123">');
    expect(wrapped).toContain("</historical_session_data>");
  });
});

describe("paths, timestamps, and file locks", () => {
  it("normalizes Windows/POSIX paths and computes common directory prefix", () => {
    const prefix = commonDirectoryPrefix([
      "D:/Project/Arclight/src/a.ts",
      "D:/Project/Arclight/src/sub/b.ts"
    ]);
    expect(prefix?.toLowerCase()).toContain("arclight/src");
    expect(pathCompareKey("D:\\Project\\Arclight\\")).toBe(
      pathCompareKey("d:/project/arclight")
    );
    expect(normalizePath("file:///D:/Project/Test")).toContain("Project/Test");
  });

  it("decodes encoded Claude/Pi directory names", () => {
    const decoded = decodeEncodedProjectDir("--D--Project-DemoApp--");
    expect(decoded).toBeTruthy();
    expect(matchesExcludePattern("/repo/.env", ["*.env"])).toBe(true);
    expect(matchesExcludePattern("/repo/index.ts", ["*.env"])).toBe(false);
  });

  it("parses ISO, seconds, milliseconds, and dash timestamps", () => {
    expect(toIsoTimestamp(1718000000)).toBe("2024-06-10T06:13:20.000Z");
    expect(toIsoTimestamp(1718000000000)).toBe("2024-06-10T06:13:20.000Z");
    expect(toIsoTimestamp("2026-06-06T21-14-09Z")).toBe("2026-06-06T21:14:09.000Z");
  });

  it("acquires and releases cross-process atomic file lock", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ah-lock-"));
    const lockFile = path.join(tmp, "sync.lock");
    try {
      const h1 = tryAcquireFileLock(lockFile);
      expect(h1).not.toBeNull();
      const h2 = tryAcquireFileLock(lockFile);
      expect(h2).toBeNull();
      h1!.release();
      const h3 = tryAcquireFileLock(lockFile);
      expect(h3).not.toBeNull();
      h3!.release();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
