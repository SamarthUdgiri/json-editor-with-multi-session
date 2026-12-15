import { describe, expect, it, vi } from "vitest";
import {
  MAX_SCHEMA_ERRORS,
  buildLineOffsets,
  isSafeRegexPattern,
  offsetToLineColumnIndexed,
  validateWithJsonSchema,
} from "../../src/json/json-schema";
import {
  createSchemaValidationClient,
  validateWithJsonSchemaAsync,
} from "../../src/json/json-schema-worker-client";

const SCHEMA = JSON.stringify(
  {
    type: "object",
    required: ["email", "age"],
    additionalProperties: false,
    properties: {
      email: { type: "string", format: "email" },
      age: { type: "integer", minimum: 0 },
      tags: {
        type: "array",
        items: { type: "string" },
      },
    },
  },
  null,
  2,
);

describe("json-schema", () => {
  it("returns valid: true with zero diagnostics for valid payload", () => {
    const payload = JSON.stringify({
      email: "alice@example.com",
      age: 30,
      tags: ["dev", "json"],
    });
    const res = validateWithJsonSchema(payload, SCHEMA);
    expect(res).toEqual({
      ok: true,
      valid: true,
      diagnostics: [],
    });
  });

  it("maps AJV format, range, array item, and additionalProperties errors to exact source line/column/offsets", () => {
    const payload = [
      "{",
      '  "email": "not-an-email",',
      '  "age": -5,',
      '  "tags": ["ok", 123],',
      '  "extra": true',
      "}",
    ].join("\n");

    const res = validateWithJsonSchema(payload, SCHEMA);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.valid).toBe(false);
    expect(res.diagnostics.length).toBeGreaterThanOrEqual(4);

    const emailDiag = res.diagnostics.find((d) => d.path === "/email");
    expect(emailDiag).toBeDefined();
    expect(emailDiag!.line).toBe(2);
    expect(payload.slice(emailDiag!.from, emailDiag!.to)).toBe('"not-an-email"');
    expect(emailDiag!.column).toBe(payload.split("\n")[1].indexOf('"not-an-email"') + 1);

    const ageDiag = res.diagnostics.find((d) => d.path === "/age");
    expect(ageDiag).toBeDefined();
    expect(ageDiag!.line).toBe(3);
    expect(payload.slice(ageDiag!.from, ageDiag!.to)).toBe("-5");

    const tagDiag = res.diagnostics.find((d) => d.path === "/tags/1");
    expect(tagDiag).toBeDefined();
    expect(tagDiag!.line).toBe(4);
    expect(payload.slice(tagDiag!.from, tagDiag!.to)).toBe("123");

    const extraDiag = res.diagnostics.find((d) => d.path === "/extra");
    expect(extraDiag).toBeDefined();
    expect(extraDiag!.line).toBe(5);
    expect(payload.slice(extraDiag!.from, extraDiag!.to)).toContain("extra");
  });

  it("reports missing required properties anchored to the enclosing object", () => {
    const payload = '{\n  "age": 20\n}';
    const res = validateWithJsonSchema(payload, SCHEMA);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.valid).toBe(false);
    expect(res.diagnostics).toHaveLength(1);
    expect(res.diagnostics[0].path).toBe("/");
    expect(res.diagnostics[0].line).toBe(1);
    expect(res.diagnostics[0].column).toBe(1);
    expect(res.diagnostics[0].message).toContain("email");
  });

  it("returns { ok: false } gracefully for malformed source JSON or invalid schema JSON (Review Focus #4)", () => {
    const badSource = validateWithJsonSchema("{ broken", SCHEMA);
    expect(badSource.ok).toBe(false);

    const badSchemaJson = validateWithJsonSchema("{}", "{ invalid");
    expect(badSchemaJson.ok).toBe(false);

    const badSchemaDef = validateWithJsonSchema("{}", JSON.stringify({ type: 12345 }));
    expect(badSchemaDef.ok).toBe(false);
  });

  it("rejects catastrophic backtracking ReDoS patterns in schema pattern/patternProperties", () => {
    const redosSchema = JSON.stringify({
      type: "object",
      properties: {
        x: { type: "string", pattern: "^(a+)+$" },
      },
    });
    const payload = JSON.stringify({ x: "aaaaaaaaaaaaaaaaaaaaaaaa!" });
    const res = validateWithJsonSchema(payload, redosSchema);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toMatch(/unsafe/i);
    }

    const patternPropsRedos = JSON.stringify({
      type: "object",
      patternProperties: {
        "^(a|a)+$": { type: "string" },
      },
    });
    expect(validateWithJsonSchema('{"aaa":"ok"}', patternPropsRedos).ok).toBe(false);
  });

  it("caps diagnostics at MAX_SCHEMA_ERRORS and maps line/column via O(log N) line index", () => {
    const items = Array.from({ length: 150 }, () => 123);
    const payload = JSON.stringify(items, null, 2);
    const schema = JSON.stringify({
      type: "array",
      items: { type: "string" },
    });

    const res = validateWithJsonSchema(payload, schema);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.valid).toBe(false);
    expect(res.diagnostics).toHaveLength(MAX_SCHEMA_ERRORS);
    expect(res.truncated).toBe(true);

    const offsets = buildLineOffsets(payload);
    expect(offsetToLineColumnIndexed(offsets, payload.length, 0)).toEqual({ line: 1, column: 1 });
    expect(res.diagnostics[0].line).toBe(2);
  });

  it("terminates a hung validation Worker after timeoutMs", async () => {
    const terminate = vi.fn();
    const postMessage = vi.fn();
    const fakeWorker = {
      postMessage,
      terminate,
      onmessage: null,
      onerror: null,
    } as unknown as Worker;

    const res = await validateWithJsonSchemaAsync('{"a":1}', '{"type":"object"}', {
      timeoutMs: 25,
      workerFactory: () => fakeWorker,
    });
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toMatch(/timed out/i);
    }
  });

  it("allows safe non-capturing/named groups with outer quantifiers while blocking nested quantifiers", () => {
    expect(isSafeRegexPattern("^(?:abc)+$")).toBe(true);
    expect(isSafeRegexPattern("^(?<word>[a-z])+$")).toBe(true);
    expect(isSafeRegexPattern("^(?:a+)+$")).toBe(false);
    expect(isSafeRegexPattern("^(?=a+)+$")).toBe(false);
  });

  it("isolates concurrent Split Pane schema validations across separate client instances", async () => {
    const clientA = createSchemaValidationClient();
    const clientB = createSchemaValidationClient();
    const makeWorker = () => {
      const worker = {
        terminate: vi.fn(),
        onmessage: null as ((ev: MessageEvent) => void) | null,
        onerror: null,
        postMessage: vi.fn((data: { id: number }) => {
          setTimeout(() => {
            worker.onmessage?.({
              data: { id: data.id, result: { ok: true, valid: true, diagnostics: [] } },
            } as MessageEvent);
          }, 15);
        }),
      };
      return worker as unknown as Worker;
    };

    const [resA, resB] = await Promise.all([
      clientA.validate('{"a":1}', '{"type":"object"}', { workerFactory: makeWorker }),
      clientB.validate('{"b":2}', '{"type":"object"}', { workerFactory: makeWorker }),
    ]);
    expect(resA).toEqual({ ok: true, valid: true, diagnostics: [] });
    expect(resB).toEqual({ ok: true, valid: true, diagnostics: [] });
    clientA.dispose();
    clientB.dispose();
  });
});
