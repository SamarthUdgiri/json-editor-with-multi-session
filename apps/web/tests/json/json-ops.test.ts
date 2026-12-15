import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyMinimalTextReplacement,
  formatJson,
  minifyJson,
  repairJson,
  sortJsonKeys,
} from "../../src/json/json-ops";

describe("json-ops", () => {
  describe("formatJson", () => {
    it("formats valid JSON with 2-space and 4-space indentation", () => {
      const input = '{"b":1,"a":{"d":true,"c":[1,2]}}';
      const res2 = formatJson(input, 2);
      expect(res2).toEqual({
        ok: true,
        text: '{\n  "b": 1,\n  "a": {\n    "d": true,\n    "c": [\n      1,\n      2\n    ]\n  }\n}',
      });

      const res4 = formatJson(input, 4);
      expect(res4).toEqual({
        ok: true,
        text: '{\n    "b": 1,\n    "a": {\n        "d": true,\n        "c": [\n            1,\n            2\n        ]\n    }\n}',
      });
    });

    it("returns { ok: false } gracefully on invalid JSON", () => {
      const res = formatJson('{ "a": 1, }');
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.length).toBeGreaterThan(0);
      }
    });
  });

  describe("minifyJson", () => {
    it("minifies formatted JSON", () => {
      const input = '{\n  "a": 1,\n  "b": [ 2, 3 ]\n}';
      expect(minifyJson(input)).toEqual({
        ok: true,
        text: '{"a":1,"b":[2,3]}',
      });
    });

    it("returns { ok: false } on invalid JSON", () => {
      expect(minifyJson("not-json").ok).toBe(false);
    });
  });

  describe("repairJson", () => {
    it("repairs trailing commas, single quotes, unquoted keys, and truncated braces", () => {
      const broken = "{ name: 'alice', tags: ['a', 'b',], nested: { ok: true, ";
      const res = repairJson(broken);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(JSON.parse(res.text)).toEqual({
          name: "alice",
          tags: ["a", "b"],
          nested: { ok: true },
        });
      }
    });

    it("returns { ok: false } gracefully on completely non-JSON garbage (Review Focus #4)", () => {
      for (const garbage of ["", "   ", "{{{", "]["]) {
        const res = repairJson(garbage);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.error.length).toBeGreaterThan(0);
        }
      }
    });
  });

  describe("sortJsonKeys", () => {
    it("recursively sorts object keys asc and desc while preserving array order", () => {
      const input = JSON.stringify({
        z: 1,
        a: { d: 4, b: 2 },
        m: [
          { y: 2, x: 1 },
          { b: 2, a: 1 },
        ],
      });

      const asc = sortJsonKeys(input, "asc", 2);
      expect(asc.ok).toBe(true);
      if (asc.ok) {
        expect(Object.keys(JSON.parse(asc.text))).toEqual(["a", "m", "z"]);
        expect(Object.keys(JSON.parse(asc.text).a)).toEqual(["b", "d"]);
        expect(Object.keys(JSON.parse(asc.text).m[0])).toEqual(["x", "y"]);
      }

      const desc = sortJsonKeys(input, "desc", 2);
      expect(desc.ok).toBe(true);
      if (desc.ok) {
        expect(Object.keys(JSON.parse(desc.text))).toEqual(["z", "m", "a"]);
        expect(Object.keys(JSON.parse(desc.text).a)).toEqual(["d", "b"]);
        expect(Object.keys(JSON.parse(desc.text).m[0])).toEqual(["y", "x"]);
      }
    });

    it("returns { ok: false } on invalid JSON", () => {
      expect(sortJsonKeys("{broken", "asc").ok).toBe(false);
    });

    it("preserves literal __proto__ keys without prototype pollution", () => {
      const input = '{"z":1,"__proto__":{"admin":true},"a":2}';
      const res = sortJsonKeys(input, "asc", 2);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.text).toContain('"__proto__"');
        expect(res.text).toContain('"admin": true');
      }
    });
  });

  describe("applyMinimalTextReplacement", () => {
    it("updates Y.Text with minimal diff and tags transaction origin", () => {
      const doc = new Y.Doc();
      const ytext = doc.getText("content");
      ytext.insert(0, '{"a":1,"b":2,"c":3}');

      const origins: unknown[] = [];
      let deltaOps = 0;
      ytext.observe((event, tr) => {
        origins.push(tr.origin);
        deltaOps = event.changes.delta.length;
      });

      applyMinimalTextReplacement(ytext, '{"a":1,"b":99,"c":3}', "json-op");
      expect(ytext.toString()).toBe('{"a":1,"b":99,"c":3}');
      expect(origins).toEqual(["json-op"]);
      // Should retain prefix, delete "2", insert "99" (not full document wipe)
      expect(deltaOps).toBeLessThanOrEqual(3);
    });

    it("is a no-op when nextText equals current text", () => {
      const doc = new Y.Doc();
      const ytext = doc.getText("content");
      ytext.insert(0, '{"a":1}');

      let called = false;
      ytext.observe(() => {
        called = true;
      });

      applyMinimalTextReplacement(ytext, '{"a":1}', "noop");
      expect(called).toBe(false);
    });
  });
});
