import fs from "node:fs";
import { BaseAdapter } from "../base.js";

export type JsonSchemaParser<TResult> = {
  name: string;
  canParse: (data: unknown) => boolean;
  parse: (data: unknown) => TResult;
};

/**
 * Archetype 2: Single/sharded JSON document sessions with multi-version Parser Chain.
 */
export abstract class JsonDocumentBase extends BaseAdapter {
  protected readJsonFile(filePath: string): { data: unknown | null; warning: string | null } {
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      if (!raw.trim()) {
        return { data: null, warning: `Empty JSON file: ${filePath}` };
      }
      return { data: JSON.parse(raw) as unknown, warning: null };
    } catch (err) {
      return {
        data: null,
        warning: `Failed to parse JSON file ${filePath}: ${err instanceof Error ? err.message : String(err)}`
      };
    }
  }

  protected runParserChain<TResult>(
    data: unknown,
    parsers: Array<JsonSchemaParser<TResult>>
  ): { matchedParser: string; result: TResult } | null {
    for (const parser of parsers) {
      if (parser.canParse(data)) {
        return {
          matchedParser: parser.name,
          result: parser.parse(data)
        };
      }
    }
    return null;
  }
}
