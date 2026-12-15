import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  deleteAtPath,
  editValueAtPath,
  insertAtPath,
  parseJsonTreeSafe,
  renameKeyAtPath,
} from "../../src/json/json-patch";

const SAMPLE = JSON.stringify(
  {
    meta: {
      author: "alice",
      version: 1,
    },
    items: [
      { name: "widget", price: 10 },
      { name: "gadget", price: 25 },
    ],
  },
  null,
  2,
);

describe("json-patch", () => {
  describe("parseJsonTreeSafe", () => {
    it("parses valid JSON cleanly", () => {
      const res = parseJsonTreeSafe(SAMPLE);
      expect(res.valid).toBe(true);
      expect(res.parseErrors).toHaveLength(0);
      expect(res.root).toBeDefined();
      expect((res.value as { meta: { author: string } }).meta.author).toBe("alice");
    });

    it("returns valid: false without throwing on broken JSON (Review Focus #4)", () => {
      const res = parseJsonTreeSafe('{ "a": 1, "b": [ }');
      expect(res.valid).toBe(false);
      expect(res.parseErrors.length).toBeGreaterThan(0);
    });

    it("treats empty string as invalid without throwing", () => {
      const res = parseJsonTreeSafe("");
      expect(res.valid).toBe(false);
      expect(res.root).toBeUndefined();
    });

    it("returns valid: false without throwing RangeError on deeply nested JSON (5000 brackets)", () => {
      const deep = "[".repeat(5000) + "]".repeat(5000);
      const res = parseJsonTreeSafe(deep);
      expect(res.valid).toBe(false);
      expect(res.root).toBeUndefined();
      expect(res.error).toMatch(/depth/i);
    });
  });

  describe("CRDT minimal source-offset edits", () => {
    it("editValueAtPath mutates only the targeted value span", () => {
      const doc = new Y.Doc();
      const ytext = doc.getText("doc");
      ytext.insert(0, SAMPLE);

      let totalDeleted = 0;
      let totalInserted = 0;
      ytext.observe((event) => {
        for (const op of event.changes.delta) {
          if (op.delete) totalDeleted += op.delete;
          if (typeof op.insert === "string") totalInserted += op.insert.length;
        }
      });

      const ok = editValueAtPath(ytext, ["items", 0, "price"], 42, "tree");
      expect(ok).toBe(true);
      expect(JSON.parse(ytext.toString()).items[0].price).toBe(42);
      // Only "10" -> "42" should change, nowhere near full document length
      expect(totalDeleted).toBeLessThanOrEqual(4);
      expect(totalInserted).toBeLessThanOrEqual(4);
    });

    it("renameKeyAtPath renames an object key in place without touching its value", () => {
      const doc = new Y.Doc();
      const ytext = doc.getText("doc");
      ytext.insert(0, SAMPLE);

      const ok = renameKeyAtPath(ytext, ["meta", "author"], "maintainer", "tree");
      expect(ok).toBe(true);
      const parsed = JSON.parse(ytext.toString());
      expect(parsed.meta.maintainer).toBe("alice");
      expect("author" in parsed.meta).toBe(false);
      expect(Object.keys(parsed.meta)).toEqual(["maintainer", "version"]);
    });

    it("renameKeyAtPath returns false if target key already exists on sibling", () => {
      const doc = new Y.Doc();
      const ytext = doc.getText("doc");
      ytext.insert(0, SAMPLE);

      expect(renameKeyAtPath(ytext, ["meta", "author"], "version")).toBe(false);
      expect(ytext.toString()).toBe(SAMPLE);
    });

    it("insertAtPath adds object properties and array elements", () => {
      const doc = new Y.Doc();
      const ytext = doc.getText("doc");
      ytext.insert(0, SAMPLE);

      expect(insertAtPath(ytext, ["meta"], "license", "MIT")).toBe(true);
      expect(insertAtPath(ytext, ["items"], 1, { name: "mid", price: 15 })).toBe(true);

      const parsed = JSON.parse(ytext.toString());
      expect(parsed.meta.license).toBe("MIT");
      expect(parsed.items).toHaveLength(3);
      expect(parsed.items[1]).toEqual({ name: "mid", price: 15 });
    });

    it("deleteAtPath removes object properties and array items", () => {
      const doc = new Y.Doc();
      const ytext = doc.getText("doc");
      ytext.insert(0, SAMPLE);

      expect(deleteAtPath(ytext, ["meta", "version"])).toBe(true);
      expect(deleteAtPath(ytext, ["items", 0])).toBe(true);

      const parsed = JSON.parse(ytext.toString());
      expect(parsed.meta).toEqual({ author: "alice" });
      expect(parsed.items).toEqual([{ name: "gadget", price: 25 }]);
    });

    it("merges concurrent Code-view edit to meta.author and Tree-view edit to items[0].price cleanly", () => {
      const docA = new Y.Doc();
      const docB = new Y.Doc();
      const textA = docA.getText("doc");
      const textB = docB.getText("doc");

      textA.insert(0, SAMPLE);
      Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));

      // Capture concurrent updates before syncing
      const updatesFromA: Uint8Array[] = [];
      const updatesFromB: Uint8Array[] = [];
      docA.on("update", (u: Uint8Array) => updatesFromA.push(u));
      docB.on("update", (u: Uint8Array) => updatesFromB.push(u));

      // Client A simulates Code view typing at meta.author ("alice" -> "bob")
      const authorOffset = textA.toString().indexOf('"alice"');
      docA.transact(() => {
        textA.delete(authorOffset + 1, 5);
        textA.insert(authorOffset + 1, "bob");
      }, "code");

      // Client B uses Tree view editValueAtPath on items[0].price (10 -> 99)
      const ok = editValueAtPath(textB, ["items", 0, "price"], 99, "tree");
      expect(ok).toBe(true);

      // Sync both ways
      for (const u of updatesFromA) Y.applyUpdate(docB, u);
      for (const u of updatesFromB) Y.applyUpdate(docA, u);

      expect(textA.toString()).toBe(textB.toString());
      const finalObj = JSON.parse(textA.toString());
      expect(finalObj.meta.author).toBe("bob");
      expect(finalObj.items[0].price).toBe(99);
    });

    it("returns false without throwing or mutating Y.Text when JSON is broken (Review Focus #4)", () => {
      const doc = new Y.Doc();
      const ytext = doc.getText("doc");
      const broken = '{ "meta": { "author": "alice", }, "items": [';
      ytext.insert(0, broken);

      expect(editValueAtPath(ytext, ["meta", "author"], "bob")).toBe(false);
      expect(renameKeyAtPath(ytext, ["meta", "author"], "owner")).toBe(false);
      expect(insertAtPath(ytext, ["meta"], "x", 1)).toBe(false);
      expect(deleteAtPath(ytext, ["meta", "author"])).toBe(false);
      expect(ytext.toString()).toBe(broken);
    });
  });
});
