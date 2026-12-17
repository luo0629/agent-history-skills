import type { AgentDetection, AppConfig } from "../models/types.js";
import type { AdapterContext, BaseAdapter } from "../adapters/base.js";
import { CodexAdapter } from "../adapters/agents/codex.js";
import { ClaudeAdapter } from "../adapters/agents/claude.js";
import { QoderAdapter } from "../adapters/agents/qoder.js";
import { DeepSeekHarnessAdapter } from "../adapters/agents/deepseek-harness.js";
import { GeminiAdapter } from "../adapters/agents/gemini.js";
import { PiAdapter } from "../adapters/agents/pi.js";
import { OpenCodeAdapter } from "../adapters/agents/opencode.js";
import { AiderAdapter } from "../adapters/agents/aider.js";
import { CopilotCliAdapter } from "../adapters/agents/copilot-cli.js";
import { VsCodeCopilotAdapter } from "../adapters/agents/vscode-copilot.js";
import { CursorAdapter } from "../adapters/agents/cursor.js";
import { AntigravityAdapter } from "../adapters/agents/antigravity.js";
import { ClineAdapter, RooCodeAdapter } from "../adapters/agents/cline.js";
import { KiroAdapter } from "../adapters/agents/kiro.js";
import { AugmentAdapter } from "../adapters/agents/augment.js";
import { WindsurfAdapter } from "../adapters/agents/windsurf.js";
import { UniversalImportAdapter } from "../adapters/agents/universal-import.js";
import type { HistoryRepository } from "../storage/repositories.js";

export class AdapterRegistry {
  private readonly adapters = new Map<string, BaseAdapter>();

  constructor(private readonly config: AppConfig, customAdapters?: BaseAdapter[]) {
    const list = customAdapters ?? this.createDefaultAdapters();
    for (const adapter of list) {
      const cfg = this.config.agents[adapter.agentId];
      if (cfg && cfg.enabled === false) continue;
      this.adapters.set(adapter.agentId, adapter);
    }
  }

  private createDefaultAdapters(): BaseAdapter[] {
    const a = this.config.agents;
    return [
      new CodexAdapter(a.codex),
      new ClaudeAdapter(a.claude),
      new QoderAdapter(a.qoder),
      new DeepSeekHarnessAdapter(a.deepseek_harness),
      new GeminiAdapter(a.gemini),
      new PiAdapter(a.pi),
      new OpenCodeAdapter(a.opencode),
      new AiderAdapter(a.aider),
      new CopilotCliAdapter(a.copilot_cli),
      new VsCodeCopilotAdapter(a.vscode_copilot),
      new CursorAdapter(a.cursor),
      new AntigravityAdapter(a.antigravity),
      new ClineAdapter(a.cline),
      new RooCodeAdapter(a.roo_code),
      new KiroAdapter(a.kiro),
      new AugmentAdapter(a.augment),
      new WindsurfAdapter(a.windsurf),
      new UniversalImportAdapter(a.universal_import)
    ];
  }

  getAll(): BaseAdapter[] {
    return [...this.adapters.values()];
  }

  get(agentId: string): BaseAdapter | undefined {
    return this.adapters.get(agentId);
  }

  async detectAll(
    repo: HistoryRepository,
    agentFilter?: string
  ): Promise<AgentDetection[]> {
    const indexStats = repo.getAgentIndexStats();
    const knownProjectRoots = repo.getAllKnownProjectRoots();
    const context: AdapterContext = { knownProjectRoots };

    const targets = agentFilter
      ? [this.adapters.get(agentFilter)].filter((x): x is BaseAdapter => Boolean(x))
      : this.getAll();

    const detections = await Promise.all(
      targets.map(async (adapter) => {
        const det = await adapter.detect(context);
        const stats = indexStats.get(adapter.agentId);
        if (stats) {
          det.indexed = stats.sessionCount > 0;
          det.last_indexed_at = stats.lastIndexedAt;
          if (stats.errorCount > 0) {
            if (det.adapter_status === "healthy") det.adapter_status = "partial";
            det.diagnostics.push(
              `${stats.errorCount} file(s) had parse errors during the last sync.`
            );
          }
        }
        return det;
      })
    );

    return detections;
  }
}
