import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QoderAdapter } from "../src/adapters/agents/qoder.js";
import { DeepSeekHarnessAdapter } from "../src/adapters/agents/deepseek-harness.js";
import { createDefaultConfig } from "../src/config.js";
import { AgentHistoryRuntime } from "../src/runtime.js";
import { normalizePath } from "../src/utils/paths.js";

let root: string;
let cwd: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-dialog-"));
  cwd = path.join(root, "workspace");
  fs.mkdirSync(cwd);
  vi.stubEnv("QODER_CONFIG_DIR", path.join(root, "global"));
  vi.stubEnv("QODERCN_CONFIG_DIR", path.join(root, "cn"));
  vi.stubEnv("DSH_HOME", path.join(root, "dsh"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function write(file: string, data: Buffer | string): string {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, data);
  return target;
}

function lines(...events: unknown[]) {
  return events.map((e) => JSON.stringify(e) + "\n").join("");
}

// A single-segment Zstandard frame with one raw block. No native zstd on Node 22.5.
function frame(text: string) {
  const bytes = Buffer.from(text);
  const header = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xa0, 0, 0, 0, 0, 0, 0, 0]);
  header.writeUInt32LE(bytes.length, 5);
  header.writeUIntLE((bytes.length << 3) | 1, 9, 3);
  return Buffer.concat([header, bytes]);
}

function dshHeader(version: number) {
  return { type: "session", id: "d1", cwd, version, createdAt: 1787472000000 };
}

const prompt = { type: "user/message", data: { role: "user", content: [{ type: "text", text: "DSHRequest" }] } };
const answer = {
  type: "assistant/message", time: 1787472001000,
  data: { message: { role: "assistant", content: [
    { type: "thinking", text: "private" }, { type: "text", text: "完成" },
    { type: "tool-call", name: "edit", arguments: '{"path":"foo.ts"}' }
  ] }, stream: [{ text: "duplicate" }] }
};

function runtime() {
  const config = createDefaultConfig();
  config.general.syncDebounceSeconds = 0;
  for (const [id, agent] of Object.entries(config.agents)) {
    agent.enabled = id === "qoder" || id === "deepseek_harness";
  }
  return new AgentHistoryRuntime({ config, dbPath: path.join(root, "history.db") });
}

describe("Qoder international and CN", () => {
  it("discovers both IDE and CLI layouts independently and avoids subagent/cache files", async () => {
    for (const home of ["global", "cn"]) {
      const project = `${home}/projects/repo`;
      write(`${project}/transcript/same.jsonl`, lines(
        { type: "session_meta", sessionId: "same", data: { content: { mode: "agent" } } },
        { type: "user", uuid: "1", cwd, message: { content: "IDE" } },
        { type: "progress", uuid: "2", data: { text: "noise" } },
        { type: "user", uuid: "3", message: { content: [{ type: "tool_result", content: "noise" }] } },
        { type: "assistant", uuid: "4", message: { content: [{ type: "text", text: "reply" }] } }
      ));
      write(`${project}/same.jsonl`, lines({ type: "user", sessionId: "same", cwd, message: { content: "CLI" } }));
      write(`${project}/same/subagents/sub.jsonl`, "{}");
      write(`${project}/memory/notes.jsonl`, "{}");
    }
    const app = runtime();
    try {
      const { sessions } = await app.session.listSessions({ projectPath: cwd });
      expect(new Set(sessions.map((s) => s.id)).size).toBe(4);
      expect(sessions.filter((s) => s.source_format === "qoder_ide_jsonl")).toHaveLength(2);
      for (const s of sessions) {
        const live = await app.session.readSession({ sessionId: s.id });
        expect(live.messages.map((m) => m.content)).toEqual(s.title === "IDE" ? ["IDE", "reply"] : ["CLI"]);
      }
      const custom = new QoderAdapter({ enabled: true, dataDir: path.join(root, "cn/projects") });
      expect(await custom.discoverSessions()).toHaveLength(2);
    } finally { app.close(); }
  });

  it("follows the selected leaf through attachment and tool nodes, not the latest reply", async () => {
    write("cn/projects/repo/q.jsonl", lines(
      { type: "user", uuid: "u", sessionId: "q", cwd, message: { content: "Question" } },
      { type: "user", uuid: "m", parentUuid: "u", isMeta: true, message: { content: "reminder" } },
      { type: "user", uuid: "s", parentUuid: "m", isCompactSummary: true, message: { content: "summary" } },
      { type: "attachment", uuid: "a", parentUuid: "s", attachment: "not dialog" },
      { type: "assistant", uuid: "b", parentUuid: "a", message: { content: [
        { type: "thinking", thinking: "hidden" }, { type: "tool_use", name: "edit", input: { file_path: "a.ts" } },
        { type: "tool_use", name: "mcp__agent-history__read_session", input: { path: "noise" } }
      ] } },
      { type: "user", uuid: "c", parentUuid: "b", message: { content: [{ type: "tool_result", content: "noise" }] } },
      { type: "assistant", uuid: "d", parentUuid: "c", message: { content: "Selected" } },
      { type: "attachment", uuid: "e", parentUuid: "d" },
      { type: "assistant", uuid: "other", parentUuid: "u", message: { content: "abandoned" } },
      { type: "active-leaf", leafUuid: "other" }, { type: "active-leaf", leafUuid: "e" }
    ) + '{"type":');
    const adapter = new QoderAdapter();
    const [desc] = await adapter.discoverSessions();
    const [parsed] = await adapter.parseDescriptor(desc!);
    expect(parsed!.session).toMatchObject({ native_session_id: "q", cwd: normalizePath(cwd),
      touched_files: ["a.ts"], branch_metadata: { active_branch_id: "e" } });
    expect(parsed!.messages.map((m) => m.content)).toEqual(["Question", '{"file_path":"a.ts"}', "Selected"]);
    expect(parsed!.warnings).toHaveLength(1);
  });

  it("hands off the new leaf even during sync debounce and beyond the first 400 turns", async () => {
    const file = write("global/projects/repo/q.jsonl", lines(
      { type: "user", uuid: "u", cwd, message: { content: "Question" } },
      { type: "active-leaf", leafUuid: "u" }
    ));
    const app = runtime();
    try {
      app.config.general.syncDebounceSeconds = 60;
      await app.indexing.sync();
      fs.appendFileSync(file, lines(...Array.from({ length: 410 }, (_, i) => ({
        type: "assistant", uuid: `a${i}`, parentUuid: i ? `a${i - 1}` : "u",
        message: { content: `Answer ${i}` }
      })), { type: "active-leaf", leafUuid: "a409" }));
      const pack = await app.handoff.getHandoffContext({ projectPath: cwd, maxContextChars: 1000 });
      expect(pack.sessions[0]!.initial_request).toBe("Question");
      expect(pack.sessions[0]!.recent_messages.at(-1)!.content).toBe("Answer 409");
      expect(pack.sessions[0]!.omitted_middle_messages).toBeGreaterThan(0);
      const page = await app.session.readSession({ sessionId: "qoder:q", limit: 2 });
      expect(page.messages).toHaveLength(2);
      expect(page.has_more).toBe(true);
    } finally { app.close(); }
  });

  it("rejects a cyclic active path rather than merging unrelated branches", async () => {
    write("global/projects/repo/q.jsonl", lines(
      { type: "user", uuid: "loop", parentUuid: "loop", message: { content: "bad" } },
      { type: "active-leaf", leafUuid: "loop" }
    ));
    const adapter = new QoderAdapter();
    const [desc] = await adapter.discoverSessions();
    await expect(adapter.parseDescriptor(desc!)).rejects.toThrow(/cycle/i);
  });
});

describe("DeepSeek Harness local logs", () => {
  const folder = "dsh/sessions/repo/d1";
  it("uses only the highest generation and reads all frames without stream or checkpoint noise", async () => {
    write(`${folder}/session.v4.jsonl.zstd`, Buffer.concat([
      frame(lines(dshHeader(4))), frame(lines(prompt)),
      frame(lines({ type: "session/title", data: { title: "DSH title" } },
        { type: "system/message", data: { content: "hidden" } },
        { type: "user/message", data: { source: { kind: "compaction" }, content: "checkpoint" } },
        { type: "tool/message", data: { content: "noise" } }, answer))
    ]));
    write(`${folder}/session.v3.jsonl`, lines(dshHeader(3), prompt));
    write(`${folder}/unrelated.jsonl`, "{}");
    const adapter = new DeepSeekHarnessAdapter();
    const files = await adapter.discoverSessions();
    expect(files).toHaveLength(1);
    const [parsed] = await adapter.parseDescriptor(files[0]!);
    expect(parsed!.session).toMatchObject({ id: "deepseek_harness:d1", title: "DSH title",
      cwd: normalizePath(cwd), touched_files: ["foo.ts"], updated_at: new Date(answer.time).toISOString() });
    expect(parsed!.messages.map((m) => m.content)).toEqual(["DSHRequest", "完成", '{"path":"foo.ts"}']);
    expect(parsed!.warnings).toEqual([]);
    write(`${folder}/session.v10.jsonl`, lines(dshHeader(10)));
    expect(await adapter.discoverSessions()).toEqual([]);
    expect(await adapter.detect()).toMatchObject({ adapter_status: "unsupported_version", supported: false });
  });

  it("keeps the catalog on a torn frame, retries and sees appended turns", async () => {
    const prefix = frame(lines(dshHeader(4), prompt));
    const tail = frame(lines(answer));
    const file = write(`${folder}/session.v4.jsonl.zstd`, prefix);
    const app = runtime();
    try {
      expect((await app.indexing.sync()).updatedFiles).toBe(1);
      fs.appendFileSync(file, tail.subarray(0, 14));
      expect((await app.indexing.sync()).errorFiles).toBe(1);
      expect(app.repo.getSessionRecord("deepseek_harness", "d1")).not.toBeNull();
      expect((await app.registry.detectAll(app.repo, "deepseek_harness"))[0]?.adapter_status).toBe("partial");
      fs.appendFileSync(file, tail.subarray(14));
      const live = await app.session.readSession({ sessionId: "deepseek_harness:d1" });
      expect(live.messages.map((m) => m.content)).toEqual(["DSHRequest", "完成"]);
      expect((await app.indexing.sync()).updatedFiles).toBe(0);
    } finally { app.close(); }
  });

  it("supports project-scoped search, redaction, handoff, upgrades and deletion", async () => {
    const file = write(`${folder}/session.v3.jsonl`, lines(dshHeader(3), prompt, answer));
    write("global/projects/repo/q.jsonl", lines(
      { type: "user", sessionId: "q", cwd, message: { content: "QoderRequest sk-supersecret1234567890abcd" } },
      { type: "assistant", message: { content: "QoderReply" } }
    ));
    write("global/projects/other/o.jsonl", lines({ type: "user", cwd: root, message: { content: "QoderRequest" } }));
    const app = runtime();
    try {
      const search = await app.search.search({ query: "QoderRequest", projectPath: cwd, agents: ["qoder"] });
      expect(search.total_returned).toBe(1);
      expect(search.results[0]!.content).not.toContain("supersecret1234567890abcd");
      const filtered = await app.handoff.getHandoffContext({ projectPath: cwd, excludeAgent: "qoder" });
      expect(filtered.included_agents).toEqual(["deepseek_harness"]);
      expect(filtered.sessions[0]!.initial_request).toBe("DSHRequest");
      const fromQoder = await app.handoff.getHandoffContext({ projectPath: cwd, sourceAgents: ["qoder"] });
      expect(fromQoder.sessions).toHaveLength(1);
      expect(fromQoder.sessions[0]!.recent_messages[0]!.content).toBe("QoderReply");
      const v4 = write(`${folder}/session.v4.jsonl`, lines(dshHeader(4), prompt, answer));
      expect((await app.search.search({ query: "DSHRequest" })).total_returned).toBe(1);
      expect(app.repo.getSessionRecord("deepseek_harness", "d1")!.session.source_path).toBe(normalizePath(v4));
      fs.unlinkSync(v4);
      fs.unlinkSync(file);
      expect((await app.search.search({ query: "DSHRequest" })).total_returned).toBe(0);
    } finally { app.close(); }
  });
});
