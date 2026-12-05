/**
 * Parse various timestamp representations (ISO string, Unix seconds, Unix ms, Date)
 * into a canonical ISO-8601 UTC string, or null if invalid.
 */
export function toIsoTimestamp(value: unknown): string | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    // Heuristic: < 1e11 means seconds, >= 1e11 means milliseconds
    const ms = value < 1e11 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;

    // Pure numeric string
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      return toIsoTimestamp(Number(trimmed));
    }

    // Handle Codex filename-like timestamps: 2026-06-06T21-14-09
    const dashTime = trimmed.replace(
      /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})(.*)$/,
      "$1:$2:$3$4"
    );

    const d = new Date(dashTime);
    if (!Number.isNaN(d.getTime())) {
      return d.toISOString();
    }
  }

  return null;
}

export function toEpochMs(value: unknown): number | null {
  const iso = toIsoTimestamp(value);
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}
