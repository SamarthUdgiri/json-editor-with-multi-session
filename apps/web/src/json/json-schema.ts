import Ajv, { type ErrorObject } from "ajv";
import addFormats from "ajv-formats";
import { findNodeAtLocation, type Node } from "jsonc-parser";
import { parseJsonTreeSafe, type JsonPath } from "./json-patch";

export interface SchemaDiagnostic {
  message: string;
  path: string;
  from: number;
  to: number;
  line: number;
  column: number;
}

export type SchemaValidationResult =
  | { ok: true; valid: boolean; diagnostics: SchemaDiagnostic[] }
  | { ok: false; error: string };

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

function offsetToLineColumn(source: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, source.length));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: clamped - lineStart + 1 };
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
      error: "Source document is not valid JSON",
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

  try {
    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    const validate = ajv.compile(schemaObj);
    const valid = Boolean(validate(parsedSource.value));
    if (valid || !validate.errors || validate.errors.length === 0) {
      return { ok: true, valid: true, diagnostics: [] };
    }

    const root = parsedSource.root;
    const diagnostics: SchemaDiagnostic[] = validate.errors.map((err) => {
      const { node, diagnosticPath } = resolveErrorNode(root, err);
      const from = node.offset;
      const to = node.offset + node.length;
      const { line, column } = offsetToLineColumn(sourceJson, from);
      return {
        message: formatErrorMessage(err),
        path: diagnosticPath,
        from,
        to,
        line,
        column,
      };
    });

    return { ok: true, valid: false, diagnostics };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
