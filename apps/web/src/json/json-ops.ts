import { jsonrepair } from "jsonrepair";
import * as Y from "yjs";

export type JsonTransformResult =
  | { ok: true; text: string }
  | { ok: false; error: string };

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortValueKeys(value: unknown, direction: "asc" | "desc"): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortValueKeys(item, direction));
  }
  if (!isPlainObject(value)) {
    return value;
  }

  const keys = Object.keys(value).sort((a, b) => {
    const cmp = a < b ? -1 : a > b ? 1 : 0;
    return direction === "asc" ? cmp : -cmp;
  });

  const sorted = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    sorted[key] = sortValueKeys(value[key], direction);
  }
  return sorted;
}

/** Pretty-prints valid JSON using 2 or 4 spaces of indentation. */
export function formatJson(source: string, indent: 2 | 4 = 2): JsonTransformResult {
  try {
    const parsed: unknown = JSON.parse(source);
    return { ok: true, text: JSON.stringify(parsed, null, indent) };
  } catch (err) {
    return { ok: false, error: getErrorMessage(err) };
  }
}

/** Minifies valid JSON by stripping insignificant whitespace. */
export function minifyJson(source: string): JsonTransformResult {
  try {
    const parsed: unknown = JSON.parse(source);
    return { ok: true, text: JSON.stringify(parsed) };
  } catch (err) {
    return { ok: false, error: getErrorMessage(err) };
  }
}

/** Attempts non-destructive syntax repair on malformed JSON using jsonrepair. */
export function repairJson(source: string): JsonTransformResult {
  try {
    const repaired = jsonrepair(source);
    JSON.parse(repaired);
    return { ok: true, text: repaired };
  } catch (err) {
    return { ok: false, error: getErrorMessage(err) };
  }
}

/** Recursively sorts object keys ascending or descending while preserving array order. */
export function sortJsonKeys(
  source: string,
  direction: "asc" | "desc",
  indent: 2 | 4 = 2,
): JsonTransformResult {
  try {
    const parsed: unknown = JSON.parse(source);
    const sorted = sortValueKeys(parsed, direction);
    return { ok: true, text: JSON.stringify(sorted, null, indent) };
  } catch (err) {
    return { ok: false, error: getErrorMessage(err) };
  }
}

/**
 * Replaces the content of a Y.Text with nextText using a minimal common-prefix/suffix
 * delete+insert inside a single Yjs transaction so unaffected spans stay intact.
 */
export function applyMinimalTextReplacement(
  ytext: Y.Text,
  nextText: string,
  origin?: unknown,
): void {
  const prevText = ytext.toString();
  if (prevText === nextText) {
    return;
  }

  const minLen = Math.min(prevText.length, nextText.length);
  let prefixLen = 0;
  while (prefixLen < minLen && prevText.charCodeAt(prefixLen) === nextText.charCodeAt(prefixLen)) {
    prefixLen++;
  }

  let suffixLen = 0;
  const maxSuffixLen = minLen - prefixLen;
  while (
    suffixLen < maxSuffixLen &&
    prevText.charCodeAt(prevText.length - 1 - suffixLen) ===
      nextText.charCodeAt(nextText.length - 1 - suffixLen)
  ) {
    suffixLen++;
  }

  const deleteLen = prevText.length - prefixLen - suffixLen;
  const insertStr = nextText.slice(prefixLen, nextText.length - suffixLen);

  const apply = (): void => {
    if (deleteLen > 0) {
      ytext.delete(prefixLen, deleteLen);
    }
    if (insertStr.length > 0) {
      ytext.insert(prefixLen, insertStr);
    }
  };

  if (ytext.doc) {
    ytext.doc.transact(apply, origin);
  } else {
    apply();
  }
}
