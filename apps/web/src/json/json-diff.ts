import * as jsondiffpatch from "jsondiffpatch";
import * as Y from "yjs";
import {
  deleteAtPath,
  editValueAtPath,
  insertAtPath,
  type JsonPath,
} from "./json-patch";

export interface DiffEntry {
  id: string;
  path: JsonPath;
  kind: "added" | "removed" | "modified";
  leftValue: unknown;
  rightValue: unknown;
}

export type CompareJsonResult =
  | { ok: true; entries: DiffEntry[]; delta: unknown }
  | { ok: false; error: string };

const diffPatcher = jsondiffpatch.create({
  arrays: {
    detectMove: false,
  },
});

function formatEntryId(path: JsonPath, kind: DiffEntry["kind"]): string {
  const pathStr = path.length === 0 ? "$" : path.map(String).join(".");
  return `${kind}:${pathStr}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectDiffEntries(
  delta: unknown,
  left: unknown,
  right: unknown,
  path: JsonPath,
  entries: DiffEntry[],
): void {
  if (delta === undefined) {
    return;
  }

  // Leaf delta tuple: [newValue] | [oldValue, newValue] | [oldValue, 0, 0]
  if (Array.isArray(delta)) {
    if (delta.length === 1) {
      entries.push({
        id: formatEntryId(path, "added"),
        path,
        kind: "added",
        leftValue: undefined,
        rightValue: delta[0],
      });
    } else if (delta.length === 2) {
      entries.push({
        id: formatEntryId(path, "modified"),
        path,
        kind: "modified",
        leftValue: delta[0],
        rightValue: delta[1],
      });
    } else if (delta.length === 3 && delta[1] === 0 && delta[2] === 0) {
      entries.push({
        id: formatEntryId(path, "removed"),
        path,
        kind: "removed",
        leftValue: delta[0],
        rightValue: undefined,
      });
    }
    return;
  }

  if (!isPlainObject(delta)) {
    return;
  }

  // Array delta (`_t: "a"`): emit modifications, then removals (descending index), then additions (ascending index)
  if (delta._t === "a") {
    const leftArr = Array.isArray(left) ? left : [];
    const rightArr = Array.isArray(right) ? right : [];

    const removedMap = new Map<number, unknown>();
    const addedMap = new Map<number, unknown>();
    const nestedKeys: number[] = [];

    for (const [key, subDelta] of Object.entries(delta)) {
      if (key === "_t") continue;
      if (key.startsWith("_")) {
        const idx = Number(key.slice(1));
        if (Number.isInteger(idx) && Array.isArray(subDelta) && subDelta.length === 3) {
          removedMap.set(idx, subDelta[0]);
        }
      } else {
        const idx = Number(key);
        if (!Number.isInteger(idx)) continue;
        if (Array.isArray(subDelta) && subDelta.length === 1) {
          addedMap.set(idx, subDelta[0]);
        } else {
          nestedKeys.push(idx);
        }
      }
    }

    // 1. Nested object/array modifications at matching indices
    nestedKeys.sort((a, b) => a - b);
    for (const idx of nestedKeys) {
      collectDiffEntries(delta[String(idx)], leftArr[idx], rightArr[idx], [...path, idx], entries);
    }

    // 2. Same-index remove + add collapses cleanly into a single "modified" entry
    const replacedIndices: number[] = [];
    for (const idx of addedMap.keys()) {
      if (removedMap.has(idx)) {
        replacedIndices.push(idx);
      }
    }
    replacedIndices.sort((a, b) => a - b);
    for (const idx of replacedIndices) {
      const itemPath = [...path, idx];
      entries.push({
        id: formatEntryId(itemPath, "modified"),
        path: itemPath,
        kind: "modified",
        leftValue: removedMap.get(idx),
        rightValue: addedMap.get(idx),
      });
      removedMap.delete(idx);
      addedMap.delete(idx);
    }

    // 3. Pure removals in descending index order so sequential apply stays index-safe
    const removedIndices = [...removedMap.keys()].sort((a, b) => b - a);
    for (const idx of removedIndices) {
      const itemPath = [...path, idx];
      entries.push({
        id: formatEntryId(itemPath, "removed"),
        path: itemPath,
        kind: "removed",
        leftValue: removedMap.get(idx),
        rightValue: undefined,
      });
    }

    // 4. Pure additions in ascending index order
    const addedIndices = [...addedMap.keys()].sort((a, b) => a - b);
    for (const idx of addedIndices) {
      const itemPath = [...path, idx];
      entries.push({
        id: formatEntryId(itemPath, "added"),
        path: itemPath,
        kind: "added",
        leftValue: undefined,
        rightValue: addedMap.get(idx),
      });
    }
    return;
  }

  // Plain object delta
  const leftObj = isPlainObject(left) ? left : {};
  const rightObj = isPlainObject(right) ? right : {};
  for (const [key, subDelta] of Object.entries(delta)) {
    collectDiffEntries(subDelta, leftObj[key], rightObj[key], [...path, key], entries);
  }
}

function collectKeyOrderDifferences(
  left: unknown,
  right: unknown,
  path: JsonPath,
  entries: DiffEntry[],
  seenIds: Set<string>,
): void {
  if (Array.isArray(left) && Array.isArray(right)) {
    const len = Math.min(left.length, right.length);
    for (let i = 0; i < len; i++) {
      collectKeyOrderDifferences(left[i], right[i], [...path, i], entries, seenIds);
    }
    return;
  }
  if (!isPlainObject(left) || !isPlainObject(right)) {
    return;
  }

  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  const sameKeySet =
    leftKeys.length === rightKeys.length &&
    leftKeys.every((k) => Object.prototype.hasOwnProperty.call(right, k));
  const differentOrder =
    sameKeySet && leftKeys.some((k, idx) => rightKeys[idx] !== k);

  if (differentOrder) {
    const id = formatEntryId(path, "modified");
    if (!seenIds.has(id)) {
      seenIds.add(id);
      entries.push({
        id,
        path,
        kind: "modified",
        leftValue: left,
        rightValue: right,
      });
    }
    return;
  }

  for (const key of leftKeys) {
    if (Object.prototype.hasOwnProperty.call(right, key)) {
      collectKeyOrderDifferences(left[key], right[key], [...path, key], entries, seenIds);
    }
  }
}

/**
 * Semantically compares two JSON strings via jsondiffpatch, ignoring whitespace
 * and (by default) object key order.
 */
export function compareJsonDocuments(
  leftJson: string,
  rightJson: string,
  options?: { ignoreKeyOrder?: boolean },
): CompareJsonResult {
  let leftValue: unknown;
  let rightValue: unknown;
  try {
    leftValue = JSON.parse(leftJson);
    rightValue = JSON.parse(rightJson);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const delta = diffPatcher.diff(leftValue, rightValue);
  const entries: DiffEntry[] = [];
  collectDiffEntries(delta, leftValue, rightValue, [], entries);

  if (options?.ignoreKeyOrder === false) {
    const seenIds = new Set(entries.map((e) => e.id));
    collectKeyOrderDifferences(leftValue, rightValue, [], entries, seenIds);
  }

  return { ok: true, entries, delta };
}

/**
 * Applies a single DiffEntry from `compareJsonDocuments(left, right)` onto `targetYText`
 * (representing `left`) using minimal source-offset Y.Text edits.
 */
export function applyDiffEntryToTarget(
  targetYText: Y.Text,
  entry: DiffEntry,
  origin?: unknown,
): boolean {
  if (entry.kind === "modified") {
    return editValueAtPath(targetYText, entry.path, entry.rightValue, origin);
  }
  if (entry.kind === "added") {
    if (entry.path.length === 0) {
      return editValueAtPath(targetYText, [], entry.rightValue, origin);
    }
    const parentPath = entry.path.slice(0, -1);
    const keyOrIndex = entry.path[entry.path.length - 1];
    return insertAtPath(targetYText, parentPath, keyOrIndex, entry.rightValue, origin);
  }
  if (entry.kind === "removed") {
    if (entry.path.length === 0) {
      return false;
    }
    return deleteAtPath(targetYText, entry.path, origin);
  }
  return false;
}
