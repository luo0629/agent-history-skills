import fs from "node:fs";
import { BaseAdapter } from "../base.js";

export interface MarkdownFrontmatter {
  attributes: Record<string, string>;
  body: string;
}

/**
 * Archetype 4: Markdown & text chat transcript sessions (Aider, Windsurf exports, Universal Import).
 */
export abstract class MarkdownChatBase extends BaseAdapter {
  protected readTextFile(filePath: string): { text: string | null; warning: string | null } {
    try {
      return { text: fs.readFileSync(filePath, "utf8"), warning: null };
    } catch (err) {
      return {
        text: null,
        warning: `Failed to read text file ${filePath}: ${err instanceof Error ? err.message : String(err)}`
      };
    }
  }

  /**
   * Parse optional simple YAML frontmatter (--- ... ---) at the top of a Markdown file.
   */
  protected parseFrontmatter(text: string): MarkdownFrontmatter {
    const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    if (!match?.[1]) {
      return { attributes: {}, body: text };
    }

    const attributes: Record<string, string> = {};
    for (const line of match[1].split(/\r?\n/)) {
      const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.+)$/);
      if (kv?.[1] && kv[2]) {
        attributes[kv[1].trim().toLowerCase()] = kv[2]
          .trim()
          .replace(/^["']|["']$/g, "");
      }
    }

    return {
      attributes,
      body: text.slice(match[0].length)
    };
  }
}
