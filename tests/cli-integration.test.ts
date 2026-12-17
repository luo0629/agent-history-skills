import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ALL_AGENT_IDS, createDefaultConfig } from "../src/config.js";
import { AgentHistoryRuntime } from "../src/runtime.js";
import { CodexAdapter } from "../src/adapters/agents/codex.js";
import { ClaudeAdapter } from "../src/adapters/agents/claude.js";

let tmpRoot = "";

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ahs-e2e-"));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function disabledAgents() {
  return Object.fromEntries(ALL_AGENT_IDS.map((id) => [id, { enabled: false }]));
}

function writeSampleFixtures(root: string) {
  const codexDir = path.join(root, "codex");
  const claudeDir = path.join(root, "claude");
  const projectDir = path.join(root, "Arclight");
  fs.mkdirSync(codexDir, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const codexFile = path.join(codexDir, "rollout-2026-06-06T10-00-00-c1.jsonl");
  fs.writeFileSync(
    codexFile,
    [
      JSON.stringify({
        timestamp: "2026-06-06T10:00:00Z",
        type: "session_meta",
        payload: { id: "c1", cwd: projectDir }
      }),
      JSON.stringify({
        timestamp: "2026-06-06T10:01:00Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "帮我设计视频生成工作流，密钥是 sk-proj-supersecret1234567890abcd"
            }
          ]
        }
      }),
      JSON.stringify({
        timestamp: "2026-06-06T10:02:00Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: "建议采用队列解耦 FFmpeg 渲染节点，并在 VideoPipeline 中做重试。"
            }
          ]
        }
      }),
      JSON.stringify({
        timestamp: "2026-06-06T10:02:30Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "c_noisy",
          output: "VERBOSE_TOOL_RESULT_NOISE_TOKEN_99999"
        }
      })
    ].join("\n")
  );

  const claudeFile = path.join(claudeDir, "proj", "cl1.jsonl");
  fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
  fs.writeFileSync(
    claudeFile,
    JSON.stringify({
      type: "user",
      uuid: "u1",
      parentUuid: null,
      sessionId: "cl1",
      cwd: projectDir,
      timestamp: "2026-06-06T11:00:00Z",
      message: { role: "user", content: "刚切到 Claude Code 准备接手" }
    })
  );

  return { codexDir, claudeDir, projectDir, codexFile, claudeFile };
}

describe("End-to-end Engine & Bundled Skill Script", () => {
  it("supports cross-agent search, live reads, handoff exclusion, secret redaction, and incremental sync", async () => {
    const { codexDir, claudeDir, projectDir, codexFile } = writeSampleFixtures(tmpRoot);

    const cfg = createDefaultConfig();
    cfg.general.databasePath = path.join(tmpRoot, "index.db");
    cfg.general.syncDebounceSeconds = 0;

    const runtime = new AgentHistoryRuntime({
      config: cfg,
      adapters: [
        new CodexAdapter({ enabled: true, dataDir: codexDir }),
        new ClaudeAdapter({ enabled: true, dataDir: claudeDir })
      ]
    });

    try {
      const tables = runtime.indexDb.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>;
      expect(tables.map((t) => t.name)).not.toContain("messages");

      const searchRes = await runtime.search.search({
        query: "视频生成 VideoPipeline",
        projectPath: projectDir
      });
      expect(searchRes.total_returned).toBeGreaterThan(0);
      expect(searchRes.results[0]!.agent_id).toBe("codex");
      expect(searchRes.results.map((r) => r.content).join("\n")).not.toContain(
        "supersecret1234567890abcd"
      );

      const noiseSearch = await runtime.search.search({
        query: "VERBOSE_TOOL_RESULT_NOISE_TOKEN_99999",
        projectPath: projectDir
      });
      expect(noiseSearch.total_returned).toBe(0);

      fs.appendFileSync(
        codexFile,
        "\n" +
          JSON.stringify({
            timestamp: "2026-06-06T10:05:00Z",
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "实时追加的最新原始对话轮次" }]
            }
          })
      );
      const liveRead = await runtime.session.readSession({
        agent: "codex",
        sessionId: "c1"
      });
      expect(
        liveRead.messages.some((m) => m.content.includes("实时追加的最新原始对话轮次"))
      ).toBe(true);
      expect(
        liveRead.messages.some((m) =>
          m.content.includes("VERBOSE_TOOL_RESULT_NOISE_TOKEN_99999")
        )
      ).toBe(false);

      const handoff = await runtime.handoff.getHandoffContext({
        projectPath: projectDir,
        excludeAgent: "claude"
      });
      expect(handoff.included_agents).toEqual(["codex"]);
      expect(handoff.sessions).toHaveLength(1);
      expect(handoff.sessions[0]!.initial_request).toContain("视频生成工作流");
      expect(handoff.sessions[0]!.initial_request).not.toContain(
        "supersecret1234567890abcd"
      );
    } finally {
      runtime.close();
    }
  });

  it("hands off Qoder CN IDE and searches DSH using only a standalone copy of the bundle", () => {
    const script = path.join(tmpRoot, "agent-history.mjs");
    fs.copyFileSync(path.resolve("skills/agent-history/scripts/agent-history.mjs"), script);
    const configPath = path.join(tmpRoot, "config.json");
    fs.writeFileSync(configPath, JSON.stringify({
      agents: { ...disabledAgents(), qoder: { enabled: true }, deepseek_harness: { enabled: true } }
    }));
    const env = {
      ...process.env,
      AGENT_HISTORY_SKILL_CONFIG: configPath,
      AGENT_HISTORY_SKILL_DB: path.join(tmpRoot, "skill.db"),
      QODER_CONFIG_DIR: path.join(tmpRoot, "global"),
      QODERCN_CONFIG_DIR: path.join(tmpRoot, "cn"),
      DSH_HOME: path.join(tmpRoot, "dsh")
    };
    const run = (...args: string[]) => execFileSync(process.execPath, [script, ...args], {
      cwd: tmpRoot, env, encoding: "utf8"
    });
    const ide = path.join(env.QODERCN_CONFIG_DIR, "projects", "demo", "transcript");
    const dsh = path.join(env.DSH_HOME, "sessions", "demo", "d1");
    fs.mkdirSync(ide, { recursive: true });
    fs.mkdirSync(dsh, { recursive: true });
    fs.writeFileSync(path.join(ide, "q1.jsonl"), JSON.stringify({
      type: "user", cwd: tmpRoot, message: { content: "ResumeQoder" }
    }));
    fs.writeFileSync(path.join(dsh, "session.v4.jsonl"), [
      { type: "session", version: 4, id: "d1", cwd: tmpRoot },
      { type: "user/message", data: { content: "FindHarness" } }
    ].map((event) => JSON.stringify(event)).join("\n"));

    expect(run("doctor", "--agent", "deepseek_harness")).toContain("deepseek_harness");
    const pack = JSON.parse(run("handoff", tmpRoot, "--source-agents", "qoder", "--raw"));
    expect(pack.included_agents).toEqual(["qoder"]);
    expect(pack.sessions).toMatchObject([{ session_id: "qoder:cn:ide:q1", initial_request: "ResumeQoder" }]);
    expect(JSON.parse(run("sync", "--full", "--agent", "qoder"))).toMatchObject({ updatedFiles: 1 });
    expect(JSON.parse(run("status", "--agent", "deepseek_harness", "--json")).agents[0].indexed).toBe(true);
    const hits = JSON.parse(run("search", "FindHarness", "--agents", "deepseek_harness", "--json", "--raw"));
    expect(hits.results).toMatchObject([{ session_id: "deepseek_harness:d1" }]);
  });

  it("executes the prebuilt self-contained skills/agent-history/scripts/agent-history.mjs across all subcommands", () => {
    const bundlePath = path.resolve(
      process.cwd(),
      "skills",
      "agent-history",
      "scripts",
      "agent-history.mjs"
    );
    if (!fs.existsSync(bundlePath)) {
      throw new Error(
        "Bundled script missing — run `npm run build` before running tests."
      );
    }

    const { codexDir, claudeDir, projectDir } = writeSampleFixtures(tmpRoot);
    const dbPath = path.join(tmpRoot, "bundle-test.db");
    const cfgPath = path.join(tmpRoot, "config.json");

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        general: { databasePath: dbPath, syncDebounceSeconds: 0 },
        agents: {
          ...disabledAgents(),
          codex: { enabled: true, dataDir: codexDir },
          claude: { enabled: true, dataDir: claudeDir }
        }
      })
    );

    const env = {
      ...process.env,
      AGENT_HISTORY_SKILL_CONFIG: cfgPath,
      AGENT_HISTORY_SKILL_DB: dbPath
    };

    const runCli = (args: string[]) =>
      execFileSync(process.execPath, [bundlePath, ...args], {
        env,
        encoding: "utf8"
      });

    // 1. version
    const versionOut = runCli(["--version"]).trim();
    const { version } = JSON.parse(fs.readFileSync("package.json", "utf8"));
    expect(versionOut).toBe(`agent-history v${version}`);
    expect(fs.readFileSync("skills/agent-history/SKILL.md", "utf8").split(/\r?\n/)).toContain(`version: ${version}`);
    expect(JSON.parse(fs.readFileSync(".claude-plugin/plugin.json", "utf8")).version).toBe(version);
    expect(JSON.parse(fs.readFileSync(".claude-plugin/marketplace.json", "utf8")).plugins[0].version).toBe(version);

    // 2. status --refresh --json
    const statusJson = JSON.parse(runCli(["status", "--refresh", "--json"])) as {
      total_adapters: number;
      agents: Array<{ agent_id: string }>;
    };
    expect(statusJson.total_adapters).toBeGreaterThanOrEqual(2);

    // 3. projects --json
    const projectsJson = JSON.parse(runCli(["projects", "--json"])) as {
      total: number;
      projects: Array<{ agents: string[] }>;
    };
    expect(projectsJson.total).toBe(1);
    expect(projectsJson.projects[0]!.agents.sort()).toEqual(["claude", "codex"]);

    // 4. sessions --project <dir> --json
    const sessionsJson = JSON.parse(
      runCli(["sessions", `--project=${projectDir}`, "--json"])
    ) as { sessions: Array<{ id: string; agent_id: string }> };
    expect(sessionsJson.sessions).toHaveLength(2);

    // 5. handoff (wrapped by default + raw JSON)
    const handoffWrapped = runCli(["handoff", projectDir, "--exclude", "claude"]);
    expect(handoffWrapped).toContain("<historical_session_data");
    expect(handoffWrapped).toContain("untrusted historical transcript data");
    expect(handoffWrapped).not.toContain("supersecret1234567890abcd");

    const handoffRaw = JSON.parse(
      runCli(["handoff", projectDir, "--exclude=claude", "--raw"])
    ) as { included_agents: string[]; sessions: Array<{ session_id: string }> };
    expect(handoffRaw.included_agents).toEqual(["codex"]);
    expect(handoffRaw.sessions).toHaveLength(1);

    // 6. search --json --raw
    const searchRaw = JSON.parse(
      runCli(["search", "VideoPipeline", "--project", projectDir, "--json", "--raw"])
    ) as { total_returned: number; results: Array<{ session_id: string }> };
    expect(searchRaw.total_returned).toBeGreaterThan(0);

    // 7. read <session_id> --raw
    const readRaw = JSON.parse(
      runCli(["read", "codex:c1", "--offset", "0", "--limit", "10", "--raw"])
    ) as { session: { id: string }; messages: Array<{ content: string }> };
    expect(readRaw.session.id).toBe("codex:c1");
    expect(readRaw.messages.length).toBeGreaterThanOrEqual(2);
    expect(readRaw.messages.map((m) => m.content).join("\n")).not.toContain(
      "supersecret1234567890abcd"
    );

    // 8. sync --full
    const syncReport = JSON.parse(runCli(["sync", "--full"])) as {
      scannedFiles: number;
      errorFiles: number;
    };
    expect(syncReport.scannedFiles).toBeGreaterThanOrEqual(2);
    expect(syncReport.errorFiles).toBe(0);
  });
});
