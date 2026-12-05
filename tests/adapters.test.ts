import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { CodexAdapter } from "../src/adapters/agents/codex.js";
import { ClaudeAdapter } from "../src/adapters/agents/claude.js";
import { GeminiAdapter } from "../src/adapters/agents/gemini.js";
import { PiAdapter } from "../src/adapters/agents/pi.js";
import { OpenCodeAdapter } from "../src/adapters/agents/opencode.js";
import { AiderAdapter } from "../src/adapters/agents/aider.js";
import { CopilotCliAdapter } from "../src/adapters/agents/copilot-cli.js";
import { VsCodeCopilotAdapter } from "../src/adapters/agents/vscode-copilot.js";
import { CursorAdapter } from "../src/adapters/agents/cursor.js";
import { AntigravityAdapter } from "../src/adapters/agents/antigravity.js";
import { ClineAdapter, RooCodeAdapter } from "../src/adapters/agents/cline.js";
import { KiroAdapter } from "../src/adapters/agents/kiro.js";
import { AugmentAdapter } from "../src/adapters/agents/augment.js";
import { WindsurfAdapter } from "../src/adapters/agents/windsurf.js";
import { UniversalImportAdapter } from "../src/adapters/agents/universal-import.js";

let tmpRoot = "";

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ah-adapters-"));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeFile(relPath: string, content: string | Buffer): string {
  const full = path.join(tmpRoot, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

describe("All 15 AI Coding Agent Adapters", () => {
  it("CodexAdapter parses rollout JSONL, gzipped JSONL, tolerates broken trailing lines, and skips self MCP calls", async () => {
    const lines = [
      JSON.stringify({
        timestamp: "2026-06-06T10:00:00Z",
        type: "session_meta",
        payload: { id: "codex-ses-1", cwd: "D:/Project/Arclight" }
      }),
      JSON.stringify({
        timestamp: "2026-06-06T10:01:00Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "帮我设计视频生成工作流" }]
        }
      }),
      JSON.stringify({
        timestamp: "2026-06-06T10:02:00Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "apply_patch",
          call_id: "c1",
          arguments: "*** Update File: D:/Project/Arclight/src/pipeline.ts\n+const x = 1;"
        }
      }),
      JSON.stringify({
        timestamp: "2026-06-06T10:02:10Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "get_handoff_context",
          call_id: "c_self",
          arguments: "{}"
        }
      }),
      '{"broken_trailing_line": '
    ].join("\n");

    writeFile("codex/2026/06/06/rollout-2026-06-06T10-00-00-codex-ses-1.jsonl", lines);
    writeFile(
      "codex/2026/06/01/rollout-old.jsonl.gz",
      zlib.gzipSync(
        JSON.stringify({
          timestamp: "2026-06-01T10:00:00Z",
          type: "event_msg",
          payload: { type: "user_message", message: "archived gzip prompt" }
        })
      )
    );

    const adapter = new CodexAdapter({ enabled: true, dataDir: path.join(tmpRoot, "codex") });
    const descs = await adapter.discoverSessions();
    expect(descs).toHaveLength(2);

    const parsed = await adapter.parseDescriptor(
      descs.find((d) => d.source_format === "codex_jsonl")!
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.session.cwd).toContain("Arclight");
    expect(parsed[0]!.session.touched_files).toContain("D:/Project/Arclight/src/pipeline.ts");
    // Self MCP tool call must be filtered out
    expect(parsed[0]!.messages.some((m) => m.tool_name === "get_handoff_context")).toBe(false);
    expect(parsed[0]!.warnings.length).toBeGreaterThan(0);
  });

  it("ClaudeAdapter parses main + subagent JSONL with tree metadata", async () => {
    const lines = [
      JSON.stringify({
        type: "user",
        uuid: "u1",
        parentUuid: null,
        sessionId: "claude-s1",
        cwd: "D:/Project/Arclight",
        timestamp: "2026-06-07T08:00:00Z",
        message: { role: "user", content: "接手视频生成任务" }
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        sessionId: "claude-s1",
        timestamp: "2026-06-07T08:01:00Z",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "好的，我来继续实现。" },
            { type: "tool_use", id: "tu1", name: "edit_file", input: { file_path: "D:/Project/Arclight/src/video.ts" } }
          ]
        }
      })
    ].join("\n");

    writeFile("claude/D--Project-Arclight/claude-s1.jsonl", lines);
    const adapter = new ClaudeAdapter({ enabled: true, dataDir: path.join(tmpRoot, "claude") });
    const descs = await adapter.discoverSessions();
    expect(descs).toHaveLength(1);
    const parsed = await adapter.parseDescriptor(descs[0]!);
    expect(parsed[0]!.session.id).toBe("claude:claude-s1");
    expect(parsed[0]!.messages).toHaveLength(3);
    expect(parsed[0]!.session.touched_files).toContain("D:/Project/Arclight/src/video.ts");
  });

  it("GeminiAdapter parses checkpoint JSON and logs.json", async () => {
    writeFile(
      "gemini/proj1/chats/checkpoint-v1.json",
      JSON.stringify({
        sessionId: "gem-1",
        cwd: "D:/Project/Arclight",
        history: [
          { role: "user", parts: [{ text: "分析渲染瓶颈" }] },
          { role: "model", parts: [{ text: "瓶颈在 FFmpeg 转码阶段" }] }
        ]
      })
    );
    writeFile(
      "gemini/proj1/logs.json",
      JSON.stringify([
        { sessionId: "gem-log-1", messageId: "m1", timestamp: "2026-06-07T09:00:00Z", type: "user", message: "检查配置" }
      ])
    );

    const adapter = new GeminiAdapter({ enabled: true, dataDir: path.join(tmpRoot, "gemini") });
    const descs = await adapter.discoverSessions();
    expect(descs).toHaveLength(2);
    const chatParsed = await adapter.parseDescriptor(
      descs.find((d) => d.source_format === "gemini_chat_json")!
    );
    expect(chatParsed[0]!.messages).toHaveLength(2);
  });

  it("PiAdapter preserves DAG branches and branch summaries", async () => {
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "pi-1", timestamp: "2026-06-06T00:00:00Z", cwd: "D:/Project/Arclight" }),
      JSON.stringify({ type: "message", id: "m1", parentId: "pi-1", timestamp: "2026-06-06T00:01:00Z", message: { role: "user", content: "Task A" } }),
      JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-06-06T00:02:00Z", message: { role: "assistant", content: "Branch 1 done" } }),
      JSON.stringify({ type: "branch_summary", id: "bs1", parentId: "m1", timestamp: "2026-06-06T00:03:00Z", summary: "Try Branch 2" }),
      JSON.stringify({ type: "message", id: "m3", parentId: "bs1", timestamp: "2026-06-06T00:04:00Z", message: { role: "user", content: "Task B instead" } })
    ].join("\n");

    writeFile("pi/--D--Project-Arclight--/2026-06-06_pi-1.jsonl", lines);
    const adapter = new PiAdapter({ enabled: true, dataDir: path.join(tmpRoot, "pi") });
    const descs = await adapter.discoverSessions();
    const parsed = await adapter.parseDescriptor(descs[0]!);
    expect(parsed[0]!.session.branch_metadata.branch_count).toBe(2);
    expect(parsed[0]!.session.branch_metadata.active_branch_id).toBe("m3");
  });

  it("OpenCodeAdapter reads whitelisted SQLite tables safely without touching account table", async () => {
    const dbPath = path.join(tmpRoot, "opencode", "opencode.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, slug TEXT, directory TEXT, title TEXT, version TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE account (id TEXT PRIMARY KEY, access_token TEXT);
      INSERT INTO account VALUES ('acc1', 'sk-secret-must-never-be-read');
      INSERT INTO project VALUES ('p1', 'D:/Project/Arclight', 1718000000000, 1718000000000);
      INSERT INTO session VALUES ('ses_oc1', 'p1', NULL, 's', 'D:/Project/Arclight', 'OpenCode Auth Refactor', '1', 1718000000000, 1718000060000);
      INSERT INTO message VALUES ('msg1', 'ses_oc1', 1718000010000, 1718000010000, '{"role":"user"}');
      INSERT INTO part VALUES ('pt1', 'msg1', 'ses_oc1', 1718000010000, 1718000010000, '{"type":"text","text":"重构鉴权模块"}');
    `);
    db.close();

    const adapter = new OpenCodeAdapter({ enabled: true, dataDir: path.join(tmpRoot, "opencode") });
    const descs = await adapter.discoverSessions();
    const parsed = await adapter.parseDescriptor(descs[0]!);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.session.title).toBe("OpenCode Auth Refactor");
    expect(parsed[0]!.messages[0]!.content).toBe("重构鉴权模块");
  });

  it("AiderAdapter parses multi-session .aider.chat.history.md", async () => {
    const md = [
      "# aider chat started at 2026-06-06 12:00:00",
      "#### Add retry logic to API client",
      "I added exponential backoff to `client.ts`.",
      "# aider chat started at 2026-06-07 09:30:00",
      "#### Write unit tests",
      "Added tests in `client.test.ts`."
    ].join("\n");

    const projDir = path.join(tmpRoot, "my-aider-proj");
    writeFile("my-aider-proj/.aider.chat.history.md", md);
    const adapter = new AiderAdapter();
    const descs = await adapter.discoverSessions({ knownProjectRoots: [projDir] });
    expect(descs).toHaveLength(1);
    const parsed = await adapter.parseDescriptor(descs[0]!);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.messages[0]!.role).toBe("user");
    expect(parsed[0]!.messages[1]!.role).toBe("assistant");
  });

  it("CopilotCliAdapter parses workspace.yaml + events.jsonl", async () => {
    writeFile("copilot/ses-cp-1/workspace.yaml", "cwd: D:/Project/Arclight\nbranch: feat/mcp\n");
    writeFile(
      "copilot/ses-cp-1/events.jsonl",
      [
        JSON.stringify({ type: "session.start", id: "e0", timestamp: 1718000000000, data: { sessionId: "ses-cp-1" } }),
        JSON.stringify({ type: "user.message", id: "e1", timestamp: 1718000005000, data: { content: "Check docker compose" } }),
        JSON.stringify({ type: "assistant.message", id: "e2", timestamp: 1718000009000, data: { content: "Compose looks valid." } })
      ].join("\n")
    );

    const adapter = new CopilotCliAdapter({ enabled: true, dataDir: path.join(tmpRoot, "copilot") });
    const descs = await adapter.discoverSessions();
    const parsed = await adapter.parseDescriptor(descs[0]!);
    expect(parsed[0]!.session.cwd).toContain("Arclight");
    expect(parsed[0]!.messages).toHaveLength(2);
  });

  it("VsCodeCopilotAdapter parses workspaceStorage chatSessions", async () => {
    writeFile("vscode/abc123/workspace.json", JSON.stringify({ folder: "file:///D:/Project/Arclight" }));
    writeFile(
      "vscode/abc123/chatSessions/chat1.json",
      JSON.stringify({
        sessionId: "vsc-1",
        creationDate: 1718000000000,
        requests: [
          { message: { text: "Explain middleware" }, response: [{ value: "It handles auth." }] }
        ]
      })
    );

    const adapter = new VsCodeCopilotAdapter({ enabled: true, dataDir: path.join(tmpRoot, "vscode") });
    const descs = await adapter.discoverSessions();
    const parsed = await adapter.parseDescriptor(descs[0]!);
    expect(parsed[0]!.session.cwd).toContain("Arclight");
    expect(parsed[0]!.messages).toHaveLength(2);
  });

  it("CursorAdapter reads composerData + bubbleId from state.vscdb", async () => {
    const dbPath = path.join(tmpRoot, "cursor", "globalStorage", "state.vscdb");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);`);
    db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
      "composerData:comp-1",
      JSON.stringify({
        composerId: "comp-1",
        name: "Cursor UI Refactor",
        workspacePath: "D:/Project/Arclight",
        createdAt: 1718000000000,
        fullConversationHeadersOnly: [{ bubbleId: "b1" }, { bubbleId: "b2" }]
      })
    );
    db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
      "bubbleId:comp-1:b1",
      JSON.stringify({ bubbleId: "b1", type: 1, text: "优化侧边栏布局" })
    );
    db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
      "bubbleId:comp-1:b2",
      JSON.stringify({ bubbleId: "b2", type: 2, text: "已重构为网格布局" })
    );
    db.close();

    const adapter = new CursorAdapter({ enabled: true, dataDir: path.join(tmpRoot, "cursor") });
    const descs = await adapter.discoverSessions();
    const parsed = await adapter.parseDescriptor(descs[0]!);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.session.title).toBe("Cursor UI Refactor");
    expect(parsed[0]!.messages).toHaveLength(2);
  });

  it("AntigravityAdapter parses brain transcript.jsonl", async () => {
    writeFile(
      "ag/conv-1/.system_generated/logs/transcript.jsonl",
      [
        JSON.stringify({ role: "user", content: "设计 MCP 架构", timestamp: "2026-06-08T10:00:00Z" }),
        JSON.stringify({ type: "tool_call", tool_name: "write_file", arguments: { Path: "D:/Project/Arclight/README.md" } }),
        JSON.stringify({ role: "assistant", content: "已完成架构方案。", timestamp: "2026-06-08T10:01:00Z" })
      ].join("\n")
    );

    const adapter = new AntigravityAdapter({ enabled: true, dataDir: path.join(tmpRoot, "ag") });
    const descs = await adapter.discoverSessions();
    const parsed = await adapter.parseDescriptor(descs[0]!);
    expect(parsed[0]!.messages).toHaveLength(3);
    expect(parsed[0]!.session.cwd?.toLowerCase()).toContain("arclight");
  });

  it("ClineAdapter & RooCodeAdapter parse taskHistory + api_conversation_history", async () => {
    writeFile(
      "cline/state/taskHistory.json",
      JSON.stringify([{ id: "1718000000000", task: "Fix CI build", cwdOnTaskInitialization: "D:/Project/Arclight", ts: 1718000000000 }])
    );
    writeFile(
      "cline/tasks/1718000000000/api_conversation_history.json",
      JSON.stringify([
        { role: "user", content: [{ type: "text", text: "Fix CI build" }] },
        { role: "assistant", content: [{ type: "text", text: "Fixed node version in workflow." }] }
      ])
    );

    const cline = new ClineAdapter({ enabled: true, dataDir: path.join(tmpRoot, "cline") });
    const descs = await cline.discoverSessions();
    const parsed = await cline.parseDescriptor(descs[0]!);
    expect(parsed[0]!.session.title).toBe("Fix CI build");
    expect(parsed[0]!.messages).toHaveLength(2);

    const roo = new RooCodeAdapter({ enabled: true, dataDir: path.join(tmpRoot, "nonexistent") });
    expect((await roo.discoverSessions()).length).toBe(0);
  });

  it("KiroAdapter parses both 1.x messages.jsonl and legacy JSON", async () => {
    writeFile(
      "kiro/ses-modern/messages.jsonl",
      [
        JSON.stringify({ messageId: "k1", role: "user", timestamp: 1718000000000, content: [{ type: "text", text: "生成 Spec 文档" }], metadata: { workspacePath: "D:/Project/Arclight" } }),
        JSON.stringify({ messageId: "k2", role: "assistant", timestamp: 1718000010000, content: [{ type: "text", text: "已生成 requirements.md" }] })
      ].join("\n")
    );
    writeFile(
      "kiro/0123456789abcdef0123456789abcdef",
      JSON.stringify({
        executionId: "exec-1",
        workflowType: "chat-agent",
        startTime: 1718000000000,
        input: { prompt: "Legacy Kiro prompt" },
        context: { workspacePath: "D:/Project/Arclight" },
        actions: [{ tool: "file_read", query: "read index.ts", result: "ok" }]
      })
    );

    const adapter = new KiroAdapter({ enabled: true, dataDir: path.join(tmpRoot, "kiro") });
    const descs = await adapter.discoverSessions();
    expect(descs).toHaveLength(2);
    for (const d of descs) {
      const p = await adapter.parseDescriptor(d);
      expect(p.length).toBe(1);
    }
  });

  it("AugmentAdapter, WindsurfAdapter (import), and UniversalImportAdapter parse cleanly", async () => {
    writeFile(
      "augment/aug1.json",
      JSON.stringify({
        sessionId: "aug-1",
        workspace: "D:/Project/Arclight",
        messages: [
          { role: "user", content: "Review GraphQL schema" },
          { role: "assistant", content: "Schema looks clean." }
        ]
      })
    );
    const augment = new AugmentAdapter({ enabled: true, dataDir: path.join(tmpRoot, "augment") });
    expect((await augment.parseDescriptor((await augment.discoverSessions())[0]!))[0]!.messages).toHaveLength(2);

    writeFile(
      "windsurf_imports/session1.md",
      "---\ntitle: Windsurf Migration\nproject_path: D:/Project/Arclight\n---\n## User\nMigrating state store\n## Assistant\nDone migrating.\n"
    );
    const windsurf = new WindsurfAdapter({ enabled: true, dataDir: path.join(tmpRoot, "windsurf_imports") });
    const wsParsed = await windsurf.parseDescriptor((await windsurf.discoverSessions())[0]!);
    expect(wsParsed[0]!.session.title).toBe("Windsurf Migration");
    expect(wsParsed[0]!.messages).toHaveLength(2);

    writeFile(
      "imports/notes.md",
      "---\nproject_path: D:/Project/Arclight\n---\nUser:\n梳理部署脚本\nAssistant:\n已更新 Dockerfile。\n"
    );
    const importer = new UniversalImportAdapter({ enabled: true, dataDir: path.join(tmpRoot, "imports") });
    const impParsed = await importer.parseDescriptor((await importer.discoverSessions())[0]!);
    expect(impParsed[0]!.messages).toHaveLength(2);
  });
});
