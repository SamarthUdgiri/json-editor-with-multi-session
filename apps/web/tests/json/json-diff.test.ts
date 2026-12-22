import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { applyDiffEntryToTarget, compareJsonDocuments } from "../../src/json/json-diff";
import {
  compareJsonDocumentsAsync,
  createJsonDiffClient,
} from "../../src/json/json-diff-worker-client";

describe("json-diff", () => {
  it("reports zero diffs for identical JSON with different whitespace and key order by default", () => {
    const left = '{"b":2,"a":{"y":2,"x":1}}';
    const right = '{\n  "a": {\n    "x": 1,\n    "y": 2\n  },\n  "b": 2\n}';

    const res = compareJsonDocuments(left, right);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.entries).toEqual([]);
      expect(res.delta).toBeUndefined();
    }
  });

  it("detects added, removed, and modified entries across objects and arrays", () => {
    const left = JSON.stringify({
      keep: 1,
      change: "old",
      removeMe: true,
      nested: { a: 1 },
      list: [10, 20, 30],
    });
    const right = JSON.stringify({
      keep: 1,
      change: "new",
      addMe: "hello",
      nested: { a: 2 },
      list: [10, 99, 30, 40],
    });

    const res = compareJsonDocuments(left, right);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: ["change"],
          kind: "modified",
          leftValue: "old",
          rightValue: "new",
        }),
        expect.objectContaining({
          path: ["removeMe"],
          kind: "removed",
          leftValue: true,
          rightValue: undefined,
        }),
        expect.objectContaining({
          path: ["addMe"],
          kind: "added",
          leftValue: undefined,
          rightValue: "hello",
        }),
        expect.objectContaining({
          path: ["nested", "a"],
          kind: "modified",
          leftValue: 1,
          rightValue: 2,
        }),
        expect.objectContaining({
          path: ["list", 1],
          kind: "modified",
          leftValue: 20,
          rightValue: 99,
        }),
        expect.objectContaining({
          path: ["list", 3],
          kind: "added",
          leftValue: undefined,
          rightValue: 40,
        }),
      ]),
    );
  });

  it("applyDiffEntryToTarget patches Y.Text cleanly per path", () => {
    const left = JSON.stringify(
      {
        title: "v1",
        obsolete: true,
        items: ["a", "b"],
      },
      null,
      2,
    );
    const right = JSON.stringify(
      {
        title: "v2",
        author: "alice",
        items: ["a", "c", "d"],
      },
      null,
      2,
    );

    const diff = compareJsonDocuments(left, right);
    expect(diff.ok).toBe(true);
    if (!diff.ok) return;

    const doc = new Y.Doc();
    const target = doc.getText("target");
    target.insert(0, left);

    for (const entry of diff.entries) {
      expect(applyDiffEntryToTarget(target, entry, "diff-apply")).toBe(true);
    }

    expect(JSON.parse(target.toString())).toEqual(JSON.parse(right));
  });

  it("handles multi-element array removals and ignoreKeyOrder: false", () => {
    const leftArr = JSON.stringify([10, 20, 30, 40]);
    const rightArr = JSON.stringify([10, 40]);
    const arrDiff = compareJsonDocuments(leftArr, rightArr);
    expect(arrDiff.ok).toBe(true);
    if (!arrDiff.ok) return;

    const doc = new Y.Doc();
    const ytext = doc.getText("arr");
    ytext.insert(0, leftArr);
    for (const entry of arrDiff.entries) {
      expect(applyDiffEntryToTarget(ytext, entry)).toBe(true);
    }
    expect(JSON.parse(ytext.toString())).toEqual([10, 40]);

    const keyDiff = compareJsonDocuments('{"a":1,"b":2}', '{"b":2,"a":1}', {
      ignoreKeyOrder: false,
    });
    expect(keyDiff.ok).toBe(true);
    if (keyDiff.ok) {
      expect(keyDiff.entries).toHaveLength(1);
      expect(keyDiff.entries[0].kind).toBe("modified");
    }
  });

  it("returns { ok: false } gracefully when either JSON input is invalid (Review Focus #4)", () => {
    expect(compareJsonDocuments("{ bad", "{}").ok).toBe(false);
    expect(compareJsonDocuments("{}", "[ bad").ok).toBe(false);
  });

  it("uses fast linear fallback for 5,000-element disjoint arrays without quadratic LCS OOM", () => {
    const leftArr = Array.from({ length: 5000 }, (_, i) => i * 2);
    const rightArr = Array.from({ length: 5000 }, (_, i) => i * 2 + 1);
    const start = performance.now();
    const res = compareJsonDocuments(JSON.stringify(leftArr), JSON.stringify(rightArr));
    const elapsedMs = performance.now() - start;

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.entries).toHaveLength(5000);
      expect(res.entries[0]).toMatchObject({
        kind: "modified",
        path: [0],
        leftValue: 0,
        rightValue: 1,
      });
    }
    expect(elapsedMs).toBeLessThan(1500);
  });

  it("cancels and terminates hung diff Worker on AbortSignal", async () => {
    const terminate = vi.fn();
    const fakeWorker = {
      postMessage: vi.fn(),
      terminate,
      onmessage: null,
      onerror: null,
    } as unknown as Worker;

    const controller = new AbortController();
    const promise = compareJsonDocumentsAsync("[1]", "[2]", {
      signal: controller.signal,
      workerFactory: () => fakeWorker,
    });
    controller.abort();
    const res = await promise;
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(false);
  });

  it("rejects deeply nested JSON without throwing RangeError and isolates split-pane diff clients", async () => {
    const deep = "[".repeat(5000) + "]".repeat(5000);
    const deepRes = compareJsonDocuments(deep, "[]");
    expect(deepRes.ok).toBe(false);
    if (!deepRes.ok) {
      expect(deepRes.error).toMatch(/depth/i);
    }

    const clientA = createJsonDiffClient();
    const clientB = createJsonDiffClient();
    const makeWorker = () => {
      const worker = {
        terminate: vi.fn(),
        onmessage: null as ((ev: MessageEvent) => void) | null,
        onerror: null,
        postMessage: vi.fn((data: { id: number }) => {
          setTimeout(() => {
            worker.onmessage?.({
              data: { id: data.id, result: { ok: true, entries: [], delta: undefined } },
            } as MessageEvent);
          }, 15);
        }),
      };
      return worker as unknown as Worker;
    };

    const [resA, resB] = await Promise.all([
      clientA.compare("{}", "{}", { workerFactory: makeWorker }),
      clientB.compare("[]", "[]", { workerFactory: makeWorker }),
    ]);
    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
    clientA.dispose();
    clientB.dispose();
  });
});
