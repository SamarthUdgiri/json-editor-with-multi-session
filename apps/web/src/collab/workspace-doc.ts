import * as Y from "yjs";
import { LIMITS } from "@collab-ws/shared";

export type DocKind = "json" | "markdown";

export interface WorkspaceDocumentMeta {
  id: string;
  name: string;
  kind: DocKind;
  order: number;
  createdAt: number;
}

export interface SnapshotDocument {
  id: string;
  name: string;
  kind: DocKind;
  order: number;
  createdAt?: number;
  content: string;
}

export interface SnapshotPayload {
  id: string;
  label: string;
  authorName: string;
  createdAt: number;
  documents: SnapshotDocument[];
}

const DEFAULT_WORKSPACE_NAME = "Untitled Workspace";

const SAMPLE_JSON_CONTENT = `{
  "workspace": "collab-json-md",
  "version": 1,
  "features": [
    { "name": "Code, Tree & Table views", "enabled": true },
    { "name": "Zero-knowledge E2EE", "enabled": true },
    { "name": "Live JSON Query & Schema", "enabled": true }
  ]
}
`;

const SAMPLE_MARKDOWN_CONTENT = `# Welcome to Your Collaborative Workspace

Edit **JSON** and **Markdown** documents in real time with end-to-end encryption.

- [x] Zero-knowledge AES-256-GCM encryption in the browser
- [x] Live Yjs CRDT synchronization
- [ ] Click **Create & Share Live Workspace** to invite collaborators

$$E = mc^2$$
`;

function replaceTextInPlace(ytext: Y.Text, nextText: string): void {
  const prevText = ytext.toString();
  if (prevText === nextText) return;

  let prefixLen = 0;
  const minLen = Math.min(prevText.length, nextText.length);
  while (prefixLen < minLen && prevText.charCodeAt(prefixLen) === nextText.charCodeAt(prefixLen)) {
    prefixLen += 1;
  }

  let prevSuffix = prevText.length;
  let nextSuffix = nextText.length;
  while (
    prevSuffix > prefixLen &&
    nextSuffix > prefixLen &&
    prevText.charCodeAt(prevSuffix - 1) === nextText.charCodeAt(nextSuffix - 1)
  ) {
    prevSuffix -= 1;
    nextSuffix -= 1;
  }

  const deleteCount = prevSuffix - prefixLen;
  if (deleteCount > 0) {
    ytext.delete(prefixLen, deleteCount);
  }
  const insertSlice = nextText.slice(prefixLen, nextSuffix);
  if (insertSlice.length > 0) {
    ytext.insert(prefixLen, insertSlice);
  }
}

/**
 * Typed wrapper around a Y.Doc managing Workspace metadata, schema bindings,
 * up to LIMITS.MAX_DOCUMENTS Documents, and atomic Snapshot export/restore.
 */
export class WorkspaceDoc {
  readonly ydoc: Y.Doc;

  constructor(ydoc: Y.Doc = new Y.Doc()) {
    this.ydoc = ydoc;
  }

  private get metaMap(): Y.Map<unknown> {
    return this.ydoc.getMap<unknown>("meta");
  }

  private get documentsMap(): Y.Map<Y.Map<unknown>> {
    return this.ydoc.getMap<Y.Map<unknown>>("documents");
  }

  private getSchemaBindingsMap(createIfMissing: boolean): Y.Map<string> | null {
    const existing = this.metaMap.get("schemaBindings");
    if (existing instanceof Y.Map) {
      return existing as Y.Map<string>;
    }
    if (!createIfMissing) {
      return null;
    }
    const created = new Y.Map<string>();
    this.metaMap.set("schemaBindings", created);
    return created;
  }

  private createDocMap(
    id: string,
    name: string,
    kind: DocKind,
    order: number,
    createdAt: number,
    initialContent: string,
  ): Y.Map<unknown> {
    const docMap = new Y.Map<unknown>();
    docMap.set("id", id);
    docMap.set("name", name);
    docMap.set("kind", kind);
    docMap.set("order", order);
    docMap.set("createdAt", createdAt);
    const content = new Y.Text();
    if (initialContent.length > 0) {
      content.insert(0, initialContent);
    }
    docMap.set("content", content);
    return docMap;
  }

  /** Seeds a local scratchpad with sample JSON and Markdown Documents if empty. */
  createInitialScratchpad(): void {
    this.ydoc.transact(() => {
      if (this.documentsMap.size > 0) return;

      if (typeof this.metaMap.get("workspaceName") !== "string") {
        this.metaMap.set("workspaceName", DEFAULT_WORKSPACE_NAME);
      }
      if (typeof this.metaMap.get("createdAt") !== "number") {
        this.metaMap.set("createdAt", Date.now());
      }
      this.getSchemaBindingsMap(true);

      const now = Date.now();
      const jsonId = crypto.randomUUID();
      const mdId = crypto.randomUUID();

      this.documentsMap.set(
        jsonId,
        this.createDocMap(jsonId, "workspace.json", "json", 0, now, SAMPLE_JSON_CONTENT),
      );
      this.documentsMap.set(
        mdId,
        this.createDocMap(mdId, "notes.md", "markdown", 1, now + 1, SAMPLE_MARKDOWN_CONTENT),
      );
    });
  }

  /** Lists all Documents in the Workspace ordered deterministically by `order`. */
  listDocuments(): WorkspaceDocumentMeta[] {
    const list: WorkspaceDocumentMeta[] = [];
    this.documentsMap.forEach((docMap, key) => {
      const id = (docMap.get("id") as string | undefined) ?? key;
      const name = (docMap.get("name") as string | undefined) ?? "untitled";
      const kind = (docMap.get("kind") as DocKind | undefined) ?? "json";
      const order = (docMap.get("order") as number | undefined) ?? 0;
      const createdAt = (docMap.get("createdAt") as number | undefined) ?? 0;
      list.push({ id, name, kind, order, createdAt });
    });

    list.sort((a, b) => {
      if (a.order !== b.order) return a.order - b.order;
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.id.localeCompare(b.id);
    });
    return list;
  }

  /** Returns the collaborative Y.Text backing a Document, or null if absent. */
  getDocumentText(docId: string): Y.Text | null {
    const docMap = this.documentsMap.get(docId);
    if (!docMap) return null;
    const content = docMap.get("content");
    return content instanceof Y.Text ? content : null;
  }

  /** Creates a new Document, enforcing LIMITS.MAX_DOCUMENTS. */
  createDocument(name: string, kind: DocKind, initialContent = ""): string {
    if (this.documentsMap.size >= LIMITS.MAX_DOCUMENTS) {
      throw new Error(`Maximum of ${LIMITS.MAX_DOCUMENTS} documents per workspace reached`);
    }

    const id = crypto.randomUUID();
    const existing = this.listDocuments();
    const maxOrder = existing.reduce((max, doc) => Math.max(max, doc.order), -1);
    const nextOrder = maxOrder + 1;

    this.ydoc.transact(() => {
      const docMap = this.createDocMap(id, name, kind, nextOrder, Date.now(), initialContent);
      this.documentsMap.set(id, docMap);
    });
    return id;
  }

  /** Renames an existing Document. */
  renameDocument(docId: string, name: string): void {
    const docMap = this.documentsMap.get(docId);
    if (!docMap) {
      throw new Error(`Document not found: ${docId}`);
    }
    this.ydoc.transact(() => {
      docMap.set("name", name);
    });
  }

  /** Deletes a Document and removes any schema bindings referencing it. */
  deleteDocument(docId: string): void {
    this.ydoc.transact(() => {
      this.documentsMap.delete(docId);
      const bindings = this.getSchemaBindingsMap(false);
      if (bindings) {
        bindings.delete(docId);
        const toRemove: string[] = [];
        bindings.forEach((schemaId, jsonId) => {
          if (schemaId === docId) {
            toRemove.push(jsonId);
          }
        });
        for (const jsonId of toRemove) {
          bindings.delete(jsonId);
        }
      }
    });
  }

  /** Returns the Workspace display name. */
  getWorkspaceName(): string {
    const name = this.metaMap.get("workspaceName");
    return typeof name === "string" && name.length > 0 ? name : DEFAULT_WORKSPACE_NAME;
  }

  /** Updates the Workspace display name. */
  setWorkspaceName(name: string): void {
    this.ydoc.transact(() => {
      this.metaMap.set("workspaceName", name);
    });
  }

  /** Binds (or unbinds with null) a JSON Schema Document to a JSON Document. */
  bindSchema(jsonDocId: string, schemaDocId: string | null): void {
    this.ydoc.transact(() => {
      const bindings = this.getSchemaBindingsMap(true)!;
      if (schemaDocId === null) {
        bindings.delete(jsonDocId);
      } else {
        bindings.set(jsonDocId, schemaDocId);
      }
    });
  }

  /** Returns the bound Schema Document ID for a JSON Document, or null if unbound. */
  getSchemaDocId(jsonDocId: string): string | null {
    const bindings = this.getSchemaBindingsMap(false);
    if (!bindings) return null;
    return bindings.get(jsonDocId) ?? null;
  }

  /** Captures a point-in-time Snapshot of all Documents in the Workspace. */
  exportSnapshot(label: string, authorName: string): SnapshotPayload {
    const docs = this.listDocuments();
    return {
      id: crypto.randomUUID(),
      label,
      authorName,
      createdAt: Date.now(),
      documents: docs.map((meta) => ({
        id: meta.id,
        name: meta.name,
        kind: meta.kind,
        order: meta.order,
        createdAt: meta.createdAt,
        content: this.getDocumentText(meta.id)?.toString() ?? "",
      })),
    };
  }

  /**
   * Restores a Snapshot inside a single ydoc.transact() so existing Y.Text
   * instances update in place, deleted Documents are recreated, and synced peers converge.
   */
  restoreSnapshot(snapshot: SnapshotPayload): void {
    if (snapshot.documents.length > LIMITS.MAX_DOCUMENTS) {
      throw new Error(
        `Snapshot exceeds maximum of ${LIMITS.MAX_DOCUMENTS} documents (${snapshot.documents.length})`,
      );
    }

    this.ydoc.transact(() => {
      const targetIds = new Set(snapshot.documents.map((d) => d.id));

      const toDelete: string[] = [];
      this.documentsMap.forEach((_docMap, docId) => {
        if (!targetIds.has(docId)) {
          toDelete.push(docId);
        }
      });
      for (const docId of toDelete) {
        this.documentsMap.delete(docId);
      }

      const bindings = this.getSchemaBindingsMap(false);
      if (bindings) {
        const staleBindings: string[] = [];
        bindings.forEach((schemaId, jsonId) => {
          if (!targetIds.has(jsonId) || !targetIds.has(schemaId)) {
            staleBindings.push(jsonId);
          }
        });
        for (const jsonId of staleBindings) {
          bindings.delete(jsonId);
        }
      }

      for (const snapDoc of snapshot.documents) {
        const existing = this.documentsMap.get(snapDoc.id);
        if (existing) {
          existing.set("id", snapDoc.id);
          existing.set("name", snapDoc.name);
          existing.set("kind", snapDoc.kind);
          existing.set("order", snapDoc.order);
          if (typeof snapDoc.createdAt === "number") {
            existing.set("createdAt", snapDoc.createdAt);
          }
          const existingText = existing.get("content");
          if (existingText instanceof Y.Text) {
            replaceTextInPlace(existingText, snapDoc.content);
          } else {
            const text = new Y.Text();
            if (snapDoc.content.length > 0) {
              text.insert(0, snapDoc.content);
            }
            existing.set("content", text);
          }
        } else {
          const recreated = this.createDocMap(
            snapDoc.id,
            snapDoc.name,
            snapDoc.kind,
            snapDoc.order,
            snapDoc.createdAt ?? snapshot.createdAt,
            snapDoc.content,
          );
          this.documentsMap.set(snapDoc.id, recreated);
        }
      }
    });
  }
}
