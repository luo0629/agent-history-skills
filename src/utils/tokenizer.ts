const zhSegmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;

const CJK_REGEX = /[\u4e00-\u9fff\u3400-\u4dbf]/;
const PURE_CJK_REGEX = /^[\u4e00-\u9fff\u3400-\u4dbf]+$/;

/**
 * Tokenize mixed Chinese, English, and code identifiers (camelCase / snake_case / kebab-case)
 * into space-separated normalized tokens suitable for SQLite FTS5 unicode61.
 */
export function tokenizeForFts(text: string, maxChars = 4000): string {
  if (!text) return "";
  const input = text.length > maxChars ? text.slice(0, maxChars) : text;

  const tokens: string[] = [];
  const push = (t: string) => {
    const lower = t.trim().toLowerCase();
    if (lower.length > 0) {
      tokens.push(lower);
    }
  };

  // 1. Extract code identifiers & ASCII words (supporting camelCase & snake_case splits)
  const asciiMatches = input.match(/[A-Za-z0-9_.-]+/g);
  if (asciiMatches) {
    for (const raw of asciiMatches) {
      const cleaned = raw.replace(/^[._-]+|[._-]+$/g, "");
      if (!cleaned) continue;

      // Keep whole identifier (without dots/dashes stripped) for exact matching
      const flat = cleaned.replace(/[._-]+/g, "");
      if (flat.length >= 2) {
        push(flat);
      }

      // Split on separators (., _, -)
      const sepParts = cleaned.split(/[._-]+/).filter(Boolean);
      for (const part of sepParts) {
        if (part !== flat) push(part);

        // Split camelCase / PascalCase: e.g. ProjectResolver -> Project, Resolver
        const camelParts = part
          .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
          .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
          .split(/\s+/)
          .filter(Boolean);

        if (camelParts.length > 1) {
          for (const cp of camelParts) {
            push(cp);
          }
        }
      }
    }
  }

  // 2. Segment CJK spans using native Intl.Segmenter + sliding bigram & suffix-join fallback
  if (CJK_REGEX.test(input)) {
    const cjkSpans = input.match(/[\u4e00-\u9fff\u3400-\u4dbf]+/g) ?? [];
    for (const span of cjkSpans) {
      if (zhSegmenter) {
        const segWords: string[] = [];
        for (const seg of zhSegmenter.segment(span)) {
          if (!seg.isWordLike) continue;
          const word = seg.segment;
          segWords.push(word);
          push(word);
          // Add 2-gram fallback for 3+ char Chinese words so partial queries match reliably
          if (word.length >= 3 && PURE_CJK_REGEX.test(word)) {
            for (let i = 0; i <= word.length - 2; i++) {
              push(word.slice(i, i + 2));
            }
          }
        }
        // Join a multi-char word with a trailing single-char suffix (e.g., "工作" + "流" -> "工作流")
        for (let i = 0; i < segWords.length - 1; i++) {
          const cur = segWords[i]!;
          const next = segWords[i + 1]!;
          if (cur.length >= 2 && next.length === 1 && cur.length + next.length <= 4) {
            push(cur + next);
          }
        }
      } else {
        // Fallback if Intl.Segmenter unavailable: 2-grams + single chars
        if (span.length === 1) {
          push(span);
        } else {
          for (let i = 0; i <= span.length - 2; i++) {
            push(span.slice(i, i + 2));
          }
        }
      }
    }
  }

  return tokens.join(" ");
}

/**
 * Build a safe SQLite FTS5 MATCH expression from a raw user query string.
 * Avoids syntax errors on quotes, operators, or punctuation.
 */
export function buildFtsQuery(rawQuery: string): string {
  const tokenized = tokenizeForFts(rawQuery);
  if (!tokenized) return "";

  const uniqueTerms = Array.from(
    new Set(
      tokenized
        .split(/\s+/)
        .map((t) => t.replace(/[^a-z0-9\u4e00-\u9fff\u3400-\u4dbf]/gi, ""))
        .filter((t) => t.length > 0)
    )
  ).slice(0, 16);

  if (uniqueTerms.length === 0) return "";

  // Use AND for short focused queries (<= 4 terms); OR for longer descriptive queries to preserve recall
  const quoted = uniqueTerms.map((t) => `"${t}"`);
  if (quoted.length <= 4) {
    return quoted.join(" AND ");
  }
  return quoted.join(" OR ");
}
