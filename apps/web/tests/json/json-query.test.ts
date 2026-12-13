import { describe, expect, it } from "vitest";
import { QUERY_PRESETS, runJsonQuery } from "../../src/json/json-query";

const USERS_JSON = JSON.stringify([
  { name: "Alice", age: 30, active: true, dept: "eng" },
  { name: "Bob", age: 25, active: false, dept: "sales" },
  { name: "Carol", age: 28, active: true, dept: "eng" },
]);

describe("json-query", () => {
  it("exports non-empty QUERY_PRESETS covering core operations", () => {
    expect(QUERY_PRESETS.length).toBeGreaterThanOrEqual(5);
    for (const preset of QUERY_PRESETS) {
      expect(preset.label.length).toBeGreaterThan(0);
      expect(preset.snippet.length).toBeGreaterThan(0);
    }
  });

  it("evaluates filter, pick, sort, groupBy, and uniq pipelines", () => {
    const res = runJsonQuery(
      USERS_JSON,
      "filter(.active == true) | pick(.name, .age) | sort(.age)",
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual([
        { name: "Carol", age: 28 },
        { name: "Alice", age: 30 },
      ]);
      expect(res.itemCount).toBe(2);
      expect(res.durationMs).toBeGreaterThanOrEqual(0);
      expect(JSON.parse(res.formatted)).toEqual(res.value);
    }

    const grouped = runJsonQuery(USERS_JSON, "groupBy(.dept)");
    expect(grouped.ok).toBe(true);
    if (grouped.ok) {
      expect(Object.keys(grouped.value as Record<string, unknown>)).toEqual([
        "eng",
        "sales",
      ]);
      expect(grouped.itemCount).toBe(2);
    }

    const uniqRes = runJsonQuery("[1, 2, 2, 3]", "uniq()");
    expect(uniqRes.ok).toBe(true);
    if (uniqRes.ok) {
      expect(uniqRes.value).toEqual([1, 2, 3]);
      expect(uniqRes.itemCount).toBe(3);
    }
  });

  it("returns parsed root when query is empty or whitespace", () => {
    const res = runJsonQuery(USERS_JSON, "   ");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual(JSON.parse(USERS_JSON));
      expect(res.itemCount).toBe(3);
    }
  });

  it("returns { ok: false } without throwing on invalid query or invalid source JSON (Review Focus #4)", () => {
    const badQuery = runJsonQuery(USERS_JSON, "filter(((");
    expect(badQuery.ok).toBe(false);
    if (!badQuery.ok) {
      expect(badQuery.error.length).toBeGreaterThan(0);
      expect(badQuery.durationMs).toBeGreaterThanOrEqual(0);
    }

    const badJson = runJsonQuery("{ broken json", "filter(.a == 1)");
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) {
      expect(badJson.error.length).toBeGreaterThan(0);
    }
  });
});
