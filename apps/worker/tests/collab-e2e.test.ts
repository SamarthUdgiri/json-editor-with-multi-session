/// <reference types="@cloudflare/vitest-plugin/types" />
import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { encodeClientUpdate, type ServerControlMessage } from "@collab-ws/shared";
import {
  decryptFrame,
  encryptFrame,
  generateWorkspaceSecrets,
  parseShareFragment,
} from "../../web/src/crypto/e2ee";
import { WorkspaceDoc } from "../../web/src/collab/workspace-doc";
import { E2EESyncProvider } from "../../web/src/collab/sync-provider";
import type { EncryptedIdbStore, LocalWorkspaceRecord } from "../../web/src/storage/encrypted-idb";

/**
 * In-memory AES-256-GCM encrypted replacement for IndexedDB inside `workerd`
 * (where `globalThis.indexedDB` is not present). Plaintext bytes are encrypted
 * on write and decrypted on read using the real E2EE helpers.
 */
class InMemoryEncryptedStore {
  private readonly records = new Map<
    string,
    {
      lastSyncedSeq: number;
      checkpointSeq: number;
      encryptedCheckpoint: Uint8Array | null;
      encryptedOutbox: Uint8Array[];
      updatedAt: number;
    }
  >();

  async open(): Promise<void> {}
  close(): void {}

  async load(workspaceId: string, aesKeyBytes: Uint8Array): Promise<LocalWorkspaceRecord> {
    const raw = this.records.get(workspaceId);
    if (!raw) {
      return {
        lastSyncedSeq: 0,
        checkpointSeq: 0,
        checkpoint: null,
        outbox: [],
        updatedAt: 0,
      };
    }

    const checkpoint = raw.encryptedCheckpoint
      ? await decryptFrame(aesKeyBytes, workspaceId, "checkpoint", raw.encryptedCheckpoint)
      : null;

    const outbox: Uint8Array[] = [];
    for (const item of raw.encryptedOutbox) {
      outbox.push(await decryptFrame(aesKeyBytes, workspaceId, "update", item));
    }

    return {
      lastSyncedSeq: raw.lastSyncedSeq,
      checkpointSeq: raw.encryptedCheckpoint ? raw.checkpointSeq : 0,
      checkpoint,
      outbox,
      updatedAt: raw.updatedAt,
    };
  }

  async saveCheckpoint(
    workspaceId: string,
    aesKeyBytes: Uint8Array,
    seq: number,
    fullState: Uint8Array,
  ): Promise<void> {
    const encryptedCheckpoint = await encryptFrame(
      aesKeyBytes,
      workspaceId,
      "checkpoint",
      fullState,
    );
    const existing = this.records.get(workspaceId);
    this.records.set(workspaceId, {
      lastSyncedSeq: Math.max(existing?.lastSyncedSeq ?? 0, seq),
      checkpointSeq: Math.max(existing?.checkpointSeq ?? 0, seq),
      encryptedCheckpoint,
      encryptedOutbox: existing?.encryptedOutbox ?? [],
      updatedAt: Date.now(),
    });
  }

  async appendOutbox(
    workspaceId: string,
    aesKeyBytes: Uint8Array,
    update: Uint8Array,
  ): Promise<void> {
    const encryptedUpdate = await encryptFrame(aesKeyBytes, workspaceId, "update", update);
    const existing = this.records.get(workspaceId);
    this.records.set(workspaceId, {
      lastSyncedSeq: existing?.lastSyncedSeq ?? 0,
      checkpointSeq: existing?.checkpointSeq ?? 0,
      encryptedCheckpoint: existing?.encryptedCheckpoint ?? null,
      encryptedOutbox: [...(existing?.encryptedOutbox ?? []), encryptedUpdate],
      updatedAt: Date.now(),
    });
  }

  async markSynced(
    workspaceId: string,
    seq: number,
    clearOutboxCount?: number,
    checkpoint?: { aesKeyBytes: Uint8Array; fullState: Uint8Array },
  ): Promise<void> {
    const encryptedCheckpoint = checkpoint
      ? await encryptFrame(checkpoint.aesKeyBytes, workspaceId, "checkpoint", checkpoint.fullState)
      : undefined;
    const existing = this.records.get(workspaceId);
    const existingOutbox = existing?.encryptedOutbox ?? [];
    const remainingOutbox =
      clearOutboxCount === undefined ? [] : existingOutbox.slice(Math.max(0, clearOutboxCount));

    this.records.set(workspaceId, {
      lastSyncedSeq: Math.max(existing?.lastSyncedSeq ?? 0, seq),
      checkpointSeq: encryptedCheckpoint
        ? Math.max(existing?.checkpointSeq ?? 0, seq)
        : (existing?.checkpointSeq ?? 0),
      encryptedCheckpoint: encryptedCheckpoint ?? existing?.encryptedCheckpoint ?? null,
      encryptedOutbox: remainingOutbox,
      updatedAt: Date.now(),
    });
  }

  async clearWorkspace(workspaceId: string): Promise<void> {
    this.records.delete(workspaceId);
  }
}

/**
 * Adapts `SELF.fetch(..., { headers: { Upgrade: "websocket" } })` to the
 * browser-compatible `WebSocket` interface consumed by `E2EESyncProvider`.
 */
class WorkerdWebSocketAdapter {
  binaryType: BinaryType = "arraybuffer";
  readyState = 0;

  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;

  private cfWs: WebSocket | null = null;
  private closedBeforeOpen = false;
  private closeFired = false;

  constructor(url: string) {
    const httpUrl = url.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
    void this.openUpgrade(httpUrl);
  }

  private async openUpgrade(httpUrl: string): Promise<void> {
    try {
      const res = await SELF.fetch(httpUrl, {
        headers: { Upgrade: "websocket" },
      });
      if (res.status !== 101 || !res.webSocket) {
        this.readyState = 3;
        this.onerror?.({} as Event);
        this.emitClose(1006, `Unexpected upgrade status ${res.status}`);
        return;
      }

      const ws = res.webSocket;
      if (this.closedBeforeOpen) {
        try {
          ws.close(1000, "closed before open");
        } catch {
          // ignore
        }
        this.readyState = 3;
        this.emitClose(1000, "closed before open");
        return;
      }

      ws.accept();
      ws.addEventListener("message", (event) => {
        this.onmessage?.({ data: event.data } as MessageEvent);
      });
      ws.addEventListener("close", (event) => {
        this.readyState = 3;
        this.emitClose(event.code, event.reason);
      });
      ws.addEventListener("error", () => {
        this.onerror?.({} as Event);
      });

      this.cfWs = ws;
      this.readyState = 1;
      this.onopen?.({} as Event);
    } catch {
      this.readyState = 3;
      this.onerror?.({} as Event);
      this.emitClose(1006, "WebSocket upgrade failed");
    }
  }

  private emitClose(code: number, reason: string): void {
    if (this.closeFired) return;
    this.closeFired = true;
    this.onclose?.({ code, reason } as CloseEvent);
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (!this.cfWs || this.readyState !== 1) {
      throw new Error("WebSocket is not open");
    }
    this.cfWs.send(data);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    if (!this.cfWs) {
      this.closedBeforeOpen = true;
      return;
    }
    try {
      this.cfWs.close(code, reason);
    } catch {
      // ignore if already closed
    }
    this.emitClose(code, reason);
  }
}

async function waitForCondition(
  predicate: () => boolean,
  description: string,
  timeoutMs = 1500,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

const activeProviders: E2EESyncProvider[] = [];
const activeDocs: WorkspaceDoc[] = [];

afterEach(() => {
  while (activeProviders.length > 0) {
    activeProviders.pop()!.destroy();
  }
  while (activeDocs.length > 0) {
    activeDocs.pop()!.ydoc.destroy();
  }
});

describe("End-to-end encrypted multi-client collaboration (workerd)", () => {
  it("supports Editor -> Viewer E2EE convergence, read-only guard, offline replay, and Snapshot save/restore", async () => {
    // 1. Client A generates E2EE secrets and creates the workspace via POST /api/workspaces
    const editorSecrets = await generateWorkspaceSecrets();
    const createRes = await SELF.fetch("https://example.com/api/workspaces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceId: editorSecrets.workspaceId,
        readTokenHash: editorSecrets.readTokenHash,
        editTokenHash: editorSecrets.editTokenHash,
      }),
    });
    expect(createRes.status).toBe(201);
    expect(await createRes.json()).toEqual({ ok: true });

    const wsUrl = `wss://example.com/api/workspaces/${editorSecrets.workspaceId}/ws`;
    const wsFactory = (url: string) => new WorkerdWebSocketAdapter(url) as unknown as WebSocket;

    // 2. Client A connects as Editor (#k + #e) and edits JSON & Markdown documents
    const parsedEditorSecrets = await parseShareFragment(
      `/w/${editorSecrets.workspaceId}`,
      `#k=${editorSecrets.aesKeyBase64Url}&e=${editorSecrets.editToken}`,
    );
    expect(parsedEditorSecrets).not.toBeNull();
    expect(parsedEditorSecrets!.role).toBe("editor");

    const docA = new WorkspaceDoc();
    docA.createInitialScratchpad();
    activeDocs.push(docA);

    const storeA = new InMemoryEncryptedStore();
    const providerA = new E2EESyncProvider({
      workspaceDoc: docA,
      secrets: parsedEditorSecrets!,
      idbStore: storeA as unknown as EncryptedIdbStore,
      wsFactory,
      wsUrl,
    });
    activeProviders.push(providerA);

    await providerA.connect();
    await providerA.flushNow();

    const docsA = docA.listDocuments();
    const jsonDocMetaA = docsA.find((d) => d.kind === "json")!;
    const mdDocMetaA = docsA.find((d) => d.kind === "markdown")!;
    expect(jsonDocMetaA).toBeDefined();
    expect(mdDocMetaA).toBeDefined();

    const jsonTextA = docA.getDocumentText(jsonDocMetaA.id)!;
    const mdTextA = docA.getDocumentText(mdDocMetaA.id)!;

    const initialJson = '{"title":"E2EE Live","count":1}';
    const initialMd = "# Live Notes\n\nSynced via **AES-256-GCM**.\n";
    docA.ydoc.transact(() => {
      jsonTextA.delete(0, jsonTextA.length);
      jsonTextA.insert(0, initialJson);
      mdTextA.delete(0, mdTextA.length);
      mdTextA.insert(0, initialMd);
    });
    await providerA.flushNow();

    // 3. Client B joins via Viewer link (#k only), decrypts, and converges identically
    const viewerSecrets = await parseShareFragment(
      `/w/${editorSecrets.workspaceId}`,
      `#k=${editorSecrets.aesKeyBase64Url}`,
    );
    expect(viewerSecrets).not.toBeNull();
    expect(viewerSecrets!.role).toBe("viewer");
    expect(viewerSecrets!.editToken).toBeUndefined();

    const docB = new WorkspaceDoc();
    activeDocs.push(docB);

    const storeB = new InMemoryEncryptedStore();
    const providerB = new E2EESyncProvider({
      workspaceDoc: docB,
      secrets: viewerSecrets!,
      idbStore: storeB as unknown as EncryptedIdbStore,
      wsFactory,
      wsUrl,
    });
    activeProviders.push(providerB);

    await providerB.connect();

    await waitForCondition(
      () =>
        docB.getDocumentText(jsonDocMetaA.id)?.toString() === initialJson &&
        docB.getDocumentText(mdDocMetaA.id)?.toString() === initialMd,
      "Client B to decrypt and converge on JSON & Markdown documents",
    );

    expect(docB.getDocumentText(jsonDocMetaA.id)?.toString()).toBe(initialJson);
    expect(docB.getDocumentText(mdDocMetaA.id)?.toString()).toBe(initialMd);

    // 4a. Client B edit is blocked locally (Viewer drops outgoing updates & snapshot writes)
    await expect(providerB.createSnapshot("unauthorized", "Mallory")).rejects.toThrow(/read-only/i);

    const tamperDoc = new WorkspaceDoc();
    activeDocs.push(tamperDoc);
    let tamperSentFrames = 0;
    const tamperProvider = new E2EESyncProvider({
      workspaceDoc: tamperDoc,
      secrets: viewerSecrets!,
      idbStore: new InMemoryEncryptedStore() as unknown as EncryptedIdbStore,
      wsFactory: (url) => {
        const ws = new WorkerdWebSocketAdapter(url);
        const origSend = ws.send.bind(ws);
        ws.send = (data) => {
          if (typeof data !== "string") {
            tamperSentFrames += 1;
          }
          origSend(data);
        };
        return ws as unknown as WebSocket;
      },
      wsUrl,
    });
    activeProviders.push(tamperProvider);
    await tamperProvider.connect();
    await waitForCondition(
      () => tamperDoc.getDocumentText(jsonDocMetaA.id)?.toString() === initialJson,
      "Viewer tamper client to sync initial JSON",
    );

    tamperDoc.getDocumentText(jsonDocMetaA.id)!.insert(0, "LOCAL_TAMPER_");
    await tamperProvider.flushNow();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(tamperSentFrames).toBe(0);
    expect(docA.getDocumentText(jsonDocMetaA.id)?.toString()).toBe(initialJson);
    expect(docB.getDocumentText(jsonDocMetaA.id)?.toString()).toBe(initialJson);
    tamperProvider.destroy();

    // 4b. Verify DO also enforces FORBIDDEN_READ_ONLY when a Viewer socket sends a 0x01 frame directly
    const viewerProbeRes = await SELF.fetch(
      `https://example.com/api/workspaces/${editorSecrets.workspaceId}/ws`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(viewerProbeRes.status).toBe(101);
    const viewerProbeWs = viewerProbeRes.webSocket!;
    viewerProbeWs.accept();

    const probeMessages: ServerControlMessage[] = [];
    viewerProbeWs.addEventListener("message", (event) => {
      if (typeof event.data === "string" && event.data !== "pong") {
        probeMessages.push(JSON.parse(event.data) as ServerControlMessage);
      }
    });
    viewerProbeWs.send(
      JSON.stringify({
        type: "auth",
        readToken: viewerSecrets!.readToken,
        clientId: "viewer-probe",
        sinceSeq: 0,
      }),
    );
    await waitForCondition(
      () => probeMessages.some((m) => m.type === "sync_complete"),
      "Viewer probe socket auth & sync_complete",
    );

    const forgedCipher = await encryptFrame(
      viewerSecrets!.aesKeyBytes,
      viewerSecrets!.workspaceId,
      "update",
      new Uint8Array([1, 2, 3]),
    );
    viewerProbeWs.send(encodeClientUpdate(forgedCipher));
    await waitForCondition(
      () => probeMessages.some((m) => m.type === "error" && m.code === "FORBIDDEN_READ_ONLY"),
      "DO FORBIDDEN_READ_ONLY rejection on Viewer update frame",
    );
    viewerProbeWs.close(1000, "probe done");

    // 5. Client A saves a Snapshot of the clean state before offline/mutating edits
    await providerA.createSnapshot("v1-clean", "Alice");
    const snapshots = await providerA.listSnapshots();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].label).toBe("v1-clean");
    expect(snapshots[0].authorName).toBe("Alice");
    const savedSnapshotId = snapshots[0].id;

    // 6. Client A goes offline, edits both JSON & Markdown, reconnects, and flushes outbox
    providerA.disconnect();
    expect(providerA.getStatus()).toBe("offline");

    const offlineJson = '{"title":"Offline Replay","count":2}';
    const offlineMd = "# Live Notes\n\nEdited **offline** and replayed.\n";
    docA.ydoc.transact(() => {
      jsonTextA.delete(0, jsonTextA.length);
      jsonTextA.insert(0, offlineJson);
      mdTextA.delete(0, mdTextA.length);
      mdTextA.insert(0, offlineMd);
    });

    // Wait briefly so encrypted outbox writes complete in InMemoryEncryptedStore
    await new Promise((resolve) => setTimeout(resolve, 30));

    await providerA.connect();
    await providerA.flushNow();

    await waitForCondition(
      () =>
        docB.getDocumentText(jsonDocMetaA.id)?.toString() === offlineJson &&
        docB.getDocumentText(mdDocMetaA.id)?.toString() === offlineMd,
      "Client B to receive Client A's offline outbox replay",
    );

    // 7. Client A loads and restores the earlier Snapshot; Client B converges back to v1-clean
    const loadedSnapshot = await providerA.loadSnapshot(savedSnapshotId);
    expect(loadedSnapshot.label).toBe("v1-clean");
    docA.restoreSnapshot(loadedSnapshot);
    await providerA.flushNow();

    await waitForCondition(
      () =>
        docB.getDocumentText(jsonDocMetaA.id)?.toString() === initialJson &&
        docB.getDocumentText(mdDocMetaA.id)?.toString() === initialMd,
      "Client B to converge to restored Snapshot content",
    );

    expect(docA.getDocumentText(jsonDocMetaA.id)?.toString()).toBe(initialJson);
    expect(docA.getDocumentText(mdDocMetaA.id)?.toString()).toBe(initialMd);
    expect(docB.getDocumentText(jsonDocMetaA.id)?.toString()).toBe(initialJson);
    expect(docB.getDocumentText(mdDocMetaA.id)?.toString()).toBe(initialMd);

    // 8. Simulate full page reload reusing the same encrypted store against real WorkspaceDO
    await new Promise((resolve) => setTimeout(resolve, 30));
    providerA.destroy();
    const reloadedDoc = new WorkspaceDoc();
    activeDocs.push(reloadedDoc);
    const reloadedProvider = new E2EESyncProvider({
      workspaceDoc: reloadedDoc,
      secrets: parsedEditorSecrets!,
      idbStore: storeA as unknown as EncryptedIdbStore,
      wsFactory,
      wsUrl,
    });
    activeProviders.push(reloadedProvider);
    await reloadedProvider.connect();

    await waitForCondition(
      () =>
        reloadedDoc.getDocumentText(jsonDocMetaA.id)?.toString() === initialJson &&
        reloadedDoc.getDocumentText(mdDocMetaA.id)?.toString() === initialMd,
      "Reloaded Client A to retain all documents and content",
    );
    expect(reloadedDoc.listDocuments()).toHaveLength(2);
  });
});
