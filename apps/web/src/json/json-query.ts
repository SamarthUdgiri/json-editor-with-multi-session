import { jsonquery } from "@jsonquerylang/jsonquery";

export type QueryResult =
  | {
      ok: true;
      value: unknown;
      formatted: string;
      itemCount: number;
      durationMs: number;
    }
  | {
      ok: false;
      error: string;
      durationMs: number;
    };

export const QUERY_PRESETS: Array<{ label: string; snippet: string }> = [
  { label: "Filter", snippet: "filter(.active == true)" },
  { label: "Pick", snippet: "pick(.name, .age)" },
  { label: "Sort", snippet: "sort(.age)" },
  { label: "Map", snippet: "map(.name)" },
  { label: "Group By", snippet: "groupBy(.category)" },
  { label: "Unique", snippet: "uniq()" },
];

function countItems(value: unknown): number {
  if (Array.isArray(value)) {
    return value.length;
  }
  if (value !== null && typeof value === "object") {
    return Object.keys(value).length;
  }
  return value === undefined ? 0 : 1;
}

/**
 * Evaluates a `@jsonquerylang/jsonquery` pipeline against JSON source text.
 * An empty/whitespace query returns the parsed root document.
 * Invalid JSON or invalid queries return `{ ok: false }` without throwing.
 */
export function runJsonQuery(sourceJson: string, query: string): QueryResult {
  const start = performance.now();
  try {
    const data: unknown = JSON.parse(sourceJson);
    const trimmed = query.trim();
    const value = trimmed.length === 0 ? data : jsonquery(data, trimmed);
    const formatted = value === undefined ? "null" : JSON.stringify(value, null, 2);
    const durationMs = Math.max(0, performance.now() - start);
    return {
      ok: true,
      value,
      formatted,
      itemCount: countItems(value),
      durationMs,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      durationMs: Math.max(0, performance.now() - start),
    };
  }
}
