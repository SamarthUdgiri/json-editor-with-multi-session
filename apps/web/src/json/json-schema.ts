import Ajv, { type ErrorObject } from "ajv";
import type { RegExpEngine } from "ajv/dist/types";
import addFormats from "ajv-formats";
import { findNodeAtLocation, type Node } from "jsonc-parser";
import { parseJsonTreeSafe, type JsonPath } from "./json-patch";

export const MAX_SCHEMA_ERRORS = 100;
export const MAX_SCHEMA_NODES = 2000;
export const MAX_SCHEMA_DEPTH = 64;
export const MAX_REGEX_LENGTH = 2048;

export interface SchemaDiagnostic {
  message: string;
  path: string;
  from: number;
  to: number;
  line: number;
  column: number;
}

export type SchemaValidationResult =
  | { ok: true; valid: boolean; diagnostics: SchemaDiagnostic[]; truncated?: boolean }
  | { ok: false; error: string };

/**
 * Conservative static guard against catastrophic backtracking (ReDoS) in
 * untrusted peer-authored JSON Schema `pattern` / `patternProperties` regexes.
 * Rejects nested quantifiers, quantified groups containing alternations or
 * inner quantifiers, backreferences, and overly long patterns.
 */
export function isSafeRegexPattern(pattern: string): boolean {
  if (pattern.length > MAX_REGEX_LENGTH) {
    return false;
  }

  // Reject numeric backreferences like \1..\9 (non-regular, exponential backtracking risk)
  let inCharClass = false;
  let escaped = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (escaped) {
      if (!inCharClass && ch >= "1" && ch <= "9") {
        return false;
      }
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "[" && !inCharClass) {
      inCharClass = true;
      continue;
    }
    if (ch === "]" && inCharClass) {
      inCharClass = false;
    }
  }

  // Track group stack: whether each group contains a quantifier (*, +, {, ?) or alternation (|).
  // If a group with an inner quantifier or alternation is itself quantified, reject.
  const groupStack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];
  inCharClass = false;
  escaped = false;
  let lastTokenWasGroup = false;
  let lastClosedGroup: { hasQuantifier: boolean; hasAlternation: boolean } | null = null;
  let lastTokenWasQuantifier = false;

  const isQuantifierChar = (c: string): boolean => c === "*" || c === "+" || c === "?";

  const readBraceQuantifierEnd = (idx: number): number => {
    if (pattern[idx] !== "{") return -1;
    let j = idx + 1;
    if (j >= pattern.length || pattern[j] < "0" || pattern[j] > "9") return -1;
    while (j < pattern.length && pattern[j] >= "0" && pattern[j] <= "9") j++;
    if (j < pattern.length && pattern[j] === ",") {
      j++;
      while (j < pattern.length && pattern[j] >= "0" && pattern[j] <= "9") j++;
    }
    if (j < pattern.length && pattern[j] === "}") {
      return j;
    }
    return -1;
  };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (escaped) {
      escaped = false;
      lastTokenWasGroup = false;
      lastClosedGroup = null;
      lastTokenWasQuantifier = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
      }
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      lastTokenWasGroup = false;
      lastClosedGroup = null;
      lastTokenWasQuantifier = false;
      continue;
    }
    if (ch === "(") {
      groupStack.push({ hasQuantifier: false, hasAlternation: false });
      lastTokenWasGroup = false;
      lastClosedGroup = null;
      lastTokenWasQuantifier = false;
      // Group syntax prefix `(?...` (non-capturing `(?:`, lookaround `(?=`, `(?!`, `(?<=`, `(?<!`, named `(?<name>`)
      if (pattern[i + 1] === "?") {
        i += 1;
      }
      continue;
    }
    if (ch === ")") {
      const closed = groupStack.pop() ?? null;
      if (closed && groupStack.length > 0 && closed.hasQuantifier) {
        groupStack[groupStack.length - 1].hasQuantifier = true;
      }
      lastTokenWasGroup = closed !== null;
      lastClosedGroup = closed;
      lastTokenWasQuantifier = false;
      continue;
    }
    if (ch === "|") {
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasAlternation = true;
      }
      lastTokenWasGroup = false;
      lastClosedGroup = null;
      lastTokenWasQuantifier = false;
      continue;
    }

    const braceEnd = ch === "{" ? readBraceQuantifierEnd(i) : -1;
    if (isQuantifierChar(ch) || braceEnd !== -1) {
      // Lazy/possessive modifier `?` immediately after a quantifier is fine
      if (ch === "?" && lastTokenWasQuantifier) {
        lastTokenWasQuantifier = false;
        lastTokenWasGroup = false;
        lastClosedGroup = null;
        continue;
      }
      if (lastTokenWasQuantifier) {
        return false;
      }
      if (lastTokenWasGroup && lastClosedGroup) {
        if (lastClosedGroup.hasQuantifier || lastClosedGroup.hasAlternation) {
          return false;
        }
      }
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasQuantifier = true;
      }
      if (braceEnd !== -1) {
        i = braceEnd;
      }
      lastTokenWasGroup = false;
      lastClosedGroup = null;
      lastTokenWasQuantifier = true;
      continue;
    }

    lastTokenWasGroup = false;
    lastClosedGroup = null;
    lastTokenWasQuantifier = false;
  }

  return true;
}

const safeRegExpEngine: RegExpEngine = Object.assign(
  (pattern: string, flags: string): RegExp => {
    if (!isSafeRegexPattern(pattern)) {
      throw new Error(`Unsafe regular expression pattern rejected: ${pattern.slice(0, 64)}`);
    }
    return new RegExp(pattern, flags);
  },
  { code: "new RegExp" },
);

function validateSchemaSafety(schemaObj: unknown): string | null {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: schemaObj, depth: 0 }];
  let visited = 0;

  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > MAX_SCHEMA_DEPTH) {
      return `JSON Schema exceeds maximum depth of ${MAX_SCHEMA_DEPTH}`;
    }
    visited += 1;
    if (visited > MAX_SCHEMA_NODES) {
      return `JSON Schema exceeds maximum node count of ${MAX_SCHEMA_NODES}`;
    }
    if (node === null || typeof node !== "object") {
      continue;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        stack.push({ node: node[i], depth: depth + 1 });
      }
      continue;
    }

    const record = node as Record<string, unknown>;
    if (typeof record.pattern === "string" && !isSafeRegexPattern(record.pattern)) {
      return `Unsafe regex pattern in schema: "${record.pattern.slice(0, 64)}"`;
    }
    if (
      record.patternProperties !== null &&
      typeof record.patternProperties === "object" &&
      !Array.isArray(record.patternProperties)
    ) {
      for (const patKey of Object.keys(record.patternProperties as Record<string, unknown>)) {
        if (!isSafeRegexPattern(patKey)) {
          return `Unsafe regex pattern in patternProperties: "${patKey.slice(0, 64)}"`;
        }
      }
    }

    for (const val of Object.values(record)) {
      if (val !== null && typeof val === "object") {
        stack.push({ node: val, depth: depth + 1 });
      }
    }
  }

  return null;
}

function decodePointerSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

function encodePointerSegment(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

function pointerToAstPath(root: Node, pointer: string): JsonPath {
  if (!pointer || pointer === "/") {
    return [];
  }
  const rawSegments = pointer.slice(1).split("/").map(decodePointerSegment);
  const path: JsonPath = [];
  let cursor: Node | undefined = root;

  for (const seg of rawSegments) {
    if (cursor?.type === "array" && /^\d+$/.test(seg)) {
      const idx = Number(seg);
      path.push(idx);
      cursor = findNodeAtLocation(cursor, [idx]);
    } else {
      path.push(seg);
      cursor = cursor ? findNodeAtLocation(cursor, [seg]) : undefined;
    }
  }
  return path;
}

/** Builds O(N) newline offset index so line/column lookup is O(log N) per error. */
export function buildLineOffsets(source: string): number[] {
  const offsets = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

export function offsetToLineColumnIndexed(
  lineOffsets: readonly number[],
  sourceLength: number,
  offset: number,
): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, sourceLength));
  let lo = 0;
  let hi = lineOffsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineOffsets[mid] <= clamped) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIdx = Math.max(0, hi);
  return {
    line: lineIdx + 1,
    column: clamped - lineOffsets[lineIdx] + 1,
  };
}

function resolveErrorNode(
  root: Node,
  err: ErrorObject,
): { node: Node; diagnosticPath: string } {
  const basePath = pointerToAstPath(root, err.instancePath);

  if (err.keyword === "additionalProperties") {
    const extraProp = (err.params as { additionalProperty?: unknown }).additionalProperty;
    if (typeof extraProp === "string") {
      const propValueNode = findNodeAtLocation(root, [...basePath, extraProp]);
      const propKeyNode = propValueNode?.parent?.children?.[0];
      const diagnosticPath = `${err.instancePath}/${encodePointerSegment(extraProp)}`;
      if (propKeyNode) {
        return { node: propKeyNode, diagnosticPath };
      }
      if (propValueNode) {
        return { node: propValueNode, diagnosticPath };
      }
    }
  }

  const targetNode =
    (basePath.length > 0 ? findNodeAtLocation(root, basePath) : root) ?? root;
  return {
    node: targetNode,
    diagnosticPath: err.instancePath || "/",
  };
}

function formatErrorMessage(err: ErrorObject): string {
  const base = err.message ?? "Schema validation failed";
  if (err.keyword === "additionalProperties") {
    const extra = (err.params as { additionalProperty?: unknown }).additionalProperty;
    if (typeof extra === "string") {
      return `${base}: "${extra}"`;
    }
  }
  return base;
}

/**
 * Validates `sourceJson` against `schemaJson` via AJV + ajv-formats and maps
 * errors to source offsets and 1-based line/column positions using jsonc-parser.
 */
export function validateWithJsonSchema(
  sourceJson: string,
  schemaJson: string,
): SchemaValidationResult {
  const parsedSource = parseJsonTreeSafe(sourceJson);
  if (!parsedSource.valid || !parsedSource.root) {
    return {
      ok: false,
      error: parsedSource.error ?? "Source document is not valid JSON",
    };
  }

  let schemaObj: unknown;
  try {
    schemaObj = JSON.parse(schemaJson);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid schema JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (
    typeof schemaObj !== "boolean" &&
    (typeof schemaObj !== "object" || schemaObj === null || Array.isArray(schemaObj))
  ) {
    return {
      ok: false,
      error: "JSON Schema must be an object or boolean",
    };
  }

  const safetyError = validateSchemaSafety(schemaObj);
  if (safetyError) {
    return {
      ok: false,
      error: safetyError,
    };
  }

  try {
    const ajv = new Ajv({
      allErrors: true,
      strict: false,
      code: { regExp: safeRegExpEngine },
    });
    addFormats(ajv);
    const validate = ajv.compile(schemaObj);
    const valid = Boolean(validate(parsedSource.value));
    if (valid || !validate.errors || validate.errors.length === 0) {
      return { ok: true, valid: true, diagnostics: [] };
    }

    const root = parsedSource.root;
    const lineOffsets = buildLineOffsets(sourceJson);
    const totalErrors = validate.errors.length;
    const cappedErrors =
      totalErrors > MAX_SCHEMA_ERRORS
        ? validate.errors.slice(0, MAX_SCHEMA_ERRORS)
        : validate.errors;

    const diagnostics: SchemaDiagnostic[] = cappedErrors.map((err) => {
      const { node, diagnosticPath } = resolveErrorNode(root, err);
      const from = node.offset;
      const to = node.offset + node.length;
      const { line, column } = offsetToLineColumnIndexed(lineOffsets, sourceJson.length, from);
      return {
        message: formatErrorMessage(err),
        path: diagnosticPath,
        from,
        to,
        line,
        column,
      };
    });

    return {
      ok: true,
      valid: false,
      diagnostics,
      ...(totalErrors > MAX_SCHEMA_ERRORS ? { truncated: true } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
