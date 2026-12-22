import {
  findNodeAtLocation,
  getNodeValue,
  modify,
  parseTree,
  type Edit,
  type FormattingOptions,
  type Node,
  type ParseError,
  type ParseErrorCode,
} from "jsonc-parser";
import * as Y from "yjs";

export type JsonPath = Array<string | number>;

export interface SafeJsonTreeResult {
  root: Node | undefined;
  value: unknown;
  parseErrors: ParseError[];
  valid: boolean;
  error?: string;
}

export const MAX_JSON_DEPTH = 256;

const STRICT_PARSE_OPTIONS = {
  disallowComments: true,
  allowTrailingComma: false,
  allowEmptyContent: false,
} as const;

/**
 * Iterative O(N) nesting depth check so deeply nested payloads (e.g. thousands
 * of `[` brackets) fail fast without triggering V8 call-stack overflow.
 */
export function exceedsMaxJsonDepth(source: string, maxDepth: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === 92 /* \ */) {
        escaped = true;
      } else if (ch === 34 /* " */) {
        inString = false;
      }
      continue;
    }

    if (ch === 34 /* " */) {
      inString = true;
    } else if (ch === 123 /* { */ || ch === 91 /* [ */) {
      depth += 1;
      if (depth > maxDepth) {
        return true;
      }
    } else if (ch === 125 /* } */ || ch === 93 /* ] */) {
      if (depth > 0) {
        depth -= 1;
      }
    }
  }

  return false;
}

/**
 * Fault-tolerantly parses JSON source into a jsonc-parser AST and JS value
 * without throwing on malformed or overly nested input.
 */
export function parseJsonTreeSafe(source: string): SafeJsonTreeResult {
  if (exceedsMaxJsonDepth(source, MAX_JSON_DEPTH)) {
    return {
      root: undefined,
      value: undefined,
      parseErrors: [{ error: 1 as ParseErrorCode, offset: 0, length: 0 }],
      valid: false,
      error: `JSON nesting depth exceeds maximum of ${MAX_JSON_DEPTH}`,
    };
  }

  const parseErrors: ParseError[] = [];
  let root: Node | undefined;
  try {
    root = parseTree(source, parseErrors, STRICT_PARSE_OPTIONS);
  } catch {
    return {
      root: undefined,
      value: undefined,
      parseErrors: [{ error: 1 as ParseErrorCode, offset: 0, length: 0 }],
      valid: false,
      error: "Failed to parse JSON syntax tree",
    };
  }

  if (parseErrors.length === 0 && root !== undefined) {
    try {
      const value: unknown = JSON.parse(source);
      return { root, value, parseErrors, valid: true };
    } catch {
      // Fall through to invalid handling if JSON.parse disagrees.
    }
  }

  let fallbackValue: unknown = undefined;
  if (root !== undefined) {
    try {
      fallbackValue = getNodeValue(root);
    } catch {
      fallbackValue = undefined;
    }
  }

  return {
    root,
    value: fallbackValue,
    parseErrors:
      parseErrors.length > 0 ? parseErrors : [{ error: 1 as ParseErrorCode, offset: 0, length: 0 }],
    valid: false,
  };
}

function detectFormattingOptions(source: string): FormattingOptions {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const tabMatch = /\r?\n(\t+)/.exec(source);
  if (tabMatch) {
    return { tabSize: 2, insertSpaces: false, eol };
  }
  const spaceMatch = /\r?\n( +)\S/.exec(source);
  const spaces = spaceMatch ? spaceMatch[1].length : 2;
  return {
    tabSize: spaces === 4 ? 4 : 2,
    insertSpaces: true,
    eol,
  };
}

function trimEditToMinimalSpan(
  source: string,
  edit: Edit,
): {
  offset: number;
  deleteLength: number;
  insertContent: string;
} {
  const original = source.slice(edit.offset, edit.offset + edit.length);
  const replacement = edit.content;
  const minLen = Math.min(original.length, replacement.length);

  let prefixLen = 0;
  while (
    prefixLen < minLen &&
    original.charCodeAt(prefixLen) === replacement.charCodeAt(prefixLen)
  ) {
    prefixLen++;
  }

  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    original.charCodeAt(original.length - 1 - suffixLen) ===
      replacement.charCodeAt(replacement.length - 1 - suffixLen)
  ) {
    suffixLen++;
  }

  return {
    offset: edit.offset + prefixLen,
    deleteLength: original.length - prefixLen - suffixLen,
    insertContent: replacement.slice(prefixLen, replacement.length - suffixLen),
  };
}

function applyJsonEditsToYText(
  ytext: Y.Text,
  source: string,
  edits: Edit[],
  origin?: unknown,
): boolean {
  if (edits.length === 0) {
    return true;
  }

  // Apply from highest offset to lowest so earlier offsets stay valid.
  const ordered = [...edits].sort((a, b) => b.offset - a.offset);
  const minimalEdits = ordered.map((edit) => trimEditToMinimalSpan(source, edit));
  if (minimalEdits.every((e) => e.deleteLength === 0 && e.insertContent.length === 0)) {
    return true;
  }

  const apply = (): void => {
    for (const { offset, deleteLength, insertContent } of minimalEdits) {
      if (deleteLength > 0) {
        ytext.delete(offset, deleteLength);
      }
      if (insertContent.length > 0) {
        ytext.insert(offset, insertContent);
      }
    }
  };

  if (ytext.doc) {
    ytext.doc.transact(apply, origin);
  } else {
    apply();
  }
  return true;
}

/**
 * Edits an existing JSON value at `path` via minimal source-offset Y.Text mutations.
 * Returns false without modifying `ytext` if JSON is malformed or path is missing.
 */
export function editValueAtPath(
  ytext: Y.Text,
  path: JsonPath,
  newValue: unknown,
  origin?: unknown,
): boolean {
  if (newValue === undefined) {
    return false;
  }
  const source = ytext.toString();
  const parsed = parseJsonTreeSafe(source);
  if (!parsed.valid || !parsed.root) {
    return false;
  }
  if (path.length > 0 && findNodeAtLocation(parsed.root, path) === undefined) {
    return false;
  }

  try {
    const edits = modify(source, path, newValue, {
      formattingOptions: detectFormattingOptions(source),
    });
    return applyJsonEditsToYText(ytext, source, edits, origin);
  } catch {
    return false;
  }
}

/**
 * Renames an object property key at `path` in-place via minimal source-offset edit
 * without touching the property's value span.
 */
export function renameKeyAtPath(
  ytext: Y.Text,
  path: JsonPath,
  newKey: string,
  origin?: unknown,
): boolean {
  if (path.length === 0 || typeof path[path.length - 1] !== "string") {
    return false;
  }

  const source = ytext.toString();
  const parsed = parseJsonTreeSafe(source);
  if (!parsed.valid || !parsed.root) {
    return false;
  }

  const valueNode = findNodeAtLocation(parsed.root, path);
  const propNode = valueNode?.parent;
  if (
    !propNode ||
    propNode.type !== "property" ||
    !propNode.children ||
    propNode.children.length < 2
  ) {
    return false;
  }

  const keyNode = propNode.children[0];
  if (keyNode.value === newKey) {
    return true;
  }

  // Prevent creating duplicate keys within the same object.
  const parentObj = propNode.parent;
  if (parentObj?.type === "object" && parentObj.children) {
    const hasCollision = parentObj.children.some(
      (sibling) => sibling !== propNode && sibling.children?.[0]?.value === newKey,
    );
    if (hasCollision) {
      return false;
    }
  }

  const edit: Edit = {
    offset: keyNode.offset,
    length: keyNode.length,
    content: JSON.stringify(newKey),
  };
  return applyJsonEditsToYText(ytext, source, [edit], origin);
}

/**
 * Inserts a property into an object or an element into an array at `parentPath`
 * using minimal source-offset Y.Text edits.
 */
export function insertAtPath(
  ytext: Y.Text,
  parentPath: JsonPath,
  keyOrIndex: string | number,
  value: unknown,
  origin?: unknown,
): boolean {
  if (value === undefined) {
    return false;
  }

  const source = ytext.toString();
  const parsed = parseJsonTreeSafe(source);
  if (!parsed.valid || !parsed.root) {
    return false;
  }

  const parentNode =
    parentPath.length === 0 ? parsed.root : findNodeAtLocation(parsed.root, parentPath);
  if (!parentNode) {
    return false;
  }

  if (parentNode.type === "object") {
    if (typeof keyOrIndex !== "string") {
      return false;
    }
  } else if (parentNode.type === "array") {
    if (typeof keyOrIndex !== "number" || !Number.isInteger(keyOrIndex) || keyOrIndex < -1) {
      return false;
    }
  } else {
    return false;
  }

  try {
    const edits = modify(source, [...parentPath, keyOrIndex], value, {
      isArrayInsertion: parentNode.type === "array",
      formattingOptions: detectFormattingOptions(source),
    });
    return applyJsonEditsToYText(ytext, source, edits, origin);
  } catch {
    return false;
  }
}

/**
 * Deletes an object property or array element at `path` via minimal source-offset
 * Y.Text mutations.
 */
export function deleteAtPath(ytext: Y.Text, path: JsonPath, origin?: unknown): boolean {
  if (path.length === 0) {
    return false;
  }

  const source = ytext.toString();
  const parsed = parseJsonTreeSafe(source);
  if (!parsed.valid || !parsed.root) {
    return false;
  }

  if (findNodeAtLocation(parsed.root, path) === undefined) {
    return false;
  }

  try {
    const edits = modify(source, path, undefined, {
      formattingOptions: detectFormattingOptions(source),
    });
    return applyJsonEditsToYText(ytext, source, edits, origin);
  } catch {
    return false;
  }
}
