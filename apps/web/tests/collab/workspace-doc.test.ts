import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { LIMITS } from "@collab-ws/shared";
import { WorkspaceDoc } from "../../src/collab/workspace-doc";

describe("WorkspaceDoc", () => {
  it("creates initial scratchpad with valid JSON and Markdown documents", () => {
    const ws = new WorkspaceDoc();
    ws.createInitialScratchpad();

    expect(ws.getWorkspaceName()).toBe("Untitled Workspace");
    const docs = ws.listDocuments();
    expect(docs.length).toBeGreaterThanOrEqual(2);
    const jsonDoc = docs.find((d) => d.kind === "json");
    const mdDoc = docs.find((d) => d.kind === "markdown");
    expect(jsonDoc).toBeDefined();
    expect(mdDoc).toBeDefined();

    const jsonText = ws.getDocumentText(jsonDoc!.id)?.toString() ?? "";
    expect(() => JSON.parse(jsonText)).not.toThrow();
    const mdText = ws.getDocumentText(mdDoc!.id)?.toString() ?? "";
    expect(mdText.length).toBeGreaterThan(0);

    // Calling again when docs already exist is a no-op
    const countBefore = ws.listDocuments().length;
    ws.createInitialScratchpad();
    expect(ws.listDocuments().length).toBe(countBefore);
  });

  it("creates, lists, renames, and deletes documents while updating workspace name", () => {
    const ws = new WorkspaceDoc();
    ws.setWorkspaceName("API Specs");
    expect(ws.getWorkspaceName()).toBe("API Specs");

    const id1 = ws.createDocument("schema.json", "json", '{"type":"object"}');
    const id2 = ws.createDocument("guide.md", "markdown", "# Guide\n");

    expect(ws.listDocuments().map((d) => d.name)).toEqual(["schema.json", "guide.md"]);
    expect(ws.getDocumentText(id1)?.toString()).toBe('{"type":"object"}');
    expect(ws.getDocumentText(id2)?.toString()).toBe("# Guide\n");
    expect(ws.getDocumentText("non-existent")).toBeNull();

    ws.renameDocument(id1, "user.schema.json");
    expect(ws.listDocuments().find((d) => d.id === id1)?.name).toBe("user.schema.json");

    ws.deleteDocument(id1);
    expect(ws.listDocuments().map((d) => d.id)).toEqual([id2]);
    expect(ws.getDocumentText(id1)).toBeNull();
  });

  it(`enforces the max ${LIMITS.MAX_DOCUMENTS} document limit`, () => {
    const ws = new WorkspaceDoc();
    const ids: string[] = [];
    for (let i = 0; i < LIMITS.MAX_DOCUMENTS; i++) {
      ids.push(ws.createDocument(`doc-${i}.json`, "json", "{}"));
    }
    expect(ws.listDocuments()).toHaveLength(LIMITS.MAX_DOCUMENTS);
    expect(() => ws.createDocument("overflow.json", "json", "{}")).toThrow(/25|limit|maximum/i);

    ws.deleteDocument(ids[0]);
    expect(() => ws.createDocument("replacement.json", "json", "{}")).not.toThrow();
    expect(ws.listDocuments()).toHaveLength(LIMITS.MAX_DOCUMENTS);
  });

  it("manages schema bindings and cleans them up on document deletion", () => {
    const ws = new WorkspaceDoc();
    const dataId = ws.createDocument("data.json", "json", '{"a":1}');
    const schemaId = ws.createDocument("schema.json", "json", '{"type":"object"}');

    expect(ws.getSchemaDocId(dataId)).toBeNull();
    ws.bindSchema(dataId, schemaId);
    expect(ws.getSchemaDocId(dataId)).toBe(schemaId);

    ws.bindSchema(dataId, null);
    expect(ws.getSchemaDocId(dataId)).toBeNull();

    ws.bindSchema(dataId, schemaId);
    ws.deleteDocument(schemaId);
    expect(ws.getSchemaDocId(dataId)).toBeNull();
  });

  it("exports and restores snapshots inside a single ydoc.transact() and converges across synced Y.Docs", () => {
    const docA = new WorkspaceDoc();
    const docB = new WorkspaceDoc();

    docA.ydoc.on("update", (update) => {
      Y.applyUpdate(docB.ydoc, update);
    });
    docB.ydoc.on("update", (update) => {
      Y.applyUpdate(docA.ydoc, update);
    });

    const jsonId = docA.createDocument("config.json", "json", '{"v":1}');
    const mdId = docA.createDocument("notes.md", "markdown", "# v1\n");

    const snap = docA.exportSnapshot("Baseline v1", "Alice");
    expect(snap.label).toBe("Baseline v1");
    expect(snap.authorName).toBe("Alice");
    expect(snap.documents).toHaveLength(2);

    // Mutate after snapshot: edit one doc, delete another, add a third
    const jsonText = docA.getDocumentText(jsonId)!;
    jsonText.delete(0, jsonText.length);
    jsonText.insert(0, '{"v":2,"extra":true}');
    docA.deleteDocument(mdId);
    const tempId = docA.createDocument("temp.json", "json", "{}");

    expect(docB.listDocuments().map((d) => d.id)).toEqual([jsonId, tempId]);
    expect(docB.getDocumentText(mdId)).toBeNull();

    // Restore snapshot and count transactions/updates emitted
    let updateCount = 0;
    const countListener = () => {
      updateCount += 1;
    };
    docA.ydoc.on("update", countListener);
    docA.restoreSnapshot(snap);
    docA.ydoc.off("update", countListener);

    expect(updateCount).toBe(1);

    // Existing Y.Text reference stays intact and updated
    expect(docA.getDocumentText(jsonId)).toBe(jsonText);
    expect(docA.getDocumentText(jsonId)?.toString()).toBe('{"v":1}');
    expect(docA.getDocumentText(mdId)?.toString()).toBe("# v1\n");
    expect(docA.getDocumentText(tempId)).toBeNull();

    // Second synced Y.Doc converges identically
    expect(docB.listDocuments().map((d) => ({ id: d.id, name: d.name, kind: d.kind }))).toEqual(
      docA.listDocuments().map((d) => ({ id: d.id, name: d.name, kind: d.kind })),
    );
    expect(docB.getDocumentText(jsonId)?.toString()).toBe('{"v":1}');
    expect(docB.getDocumentText(mdId)?.toString()).toBe("# v1\n");
    expect(docB.getDocumentText(tempId)).toBeNull();
  });
});
