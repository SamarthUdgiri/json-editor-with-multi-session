import { describe, expect, it } from "vitest";
import { validateWithJsonSchema } from "../../src/json/json-schema";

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
});
