import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  LIMITS,
  Opcode,
  decodeCheckpointFrame,
  decodeClientUpdate,
  decodeSnapshotCreateFrame,
  encodeCheckpointFrame,
  encodeServerUpdate,
  type ClientControlMessage,
  type ServerControlMessage,
} from "@collab-ws/shared";
import {
  decryptFrame,
  encryptFrame,
  generateWorkspaceSecrets,
  type WorkspaceSecrets,
} from "../../src/crypto/e2ee";
import { WorkspaceDoc } from "../../src/collab/workspace-doc";
import { EncryptedIdbStore } from "../../src/storage/encrypted-idb";
import { E2EESyncProvider } from "../../src/collab/sync-provider";

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  maxTicks = 200,
): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    if (await predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("waitUntil timed out waiting for async condition");
}

class MockSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockSocket.CONNECTING;
  binaryType: BinaryType = "arraybuffer";
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  sentFrames: Array<string | Uint8Array> = [];
  private onClientSend: (socket: MockSocket, data: string | Uint8Array) => void;

  constructor(onClientSend: (socket: MockSocket, data: string | Uint8Array) => void) {
    this.onClientSend = onClientSend;
  }

  open(): void {
    this.readyState = MockSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== MockSocket.OPEN) {
      throw new Error("MockSocket is not open");
    }
    let normalized: string | Uint8Array;
    if (typeof data === "string") {
      normalized = data;
    } else if (data instanceof ArrayBuffer) {
      normalized = new Uint8Array(data);
    } else {
      normalized = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
    }
    this.sentFrames.push(normalized);
    this.onClientSend(this, normalized);
  }

  receiveText(msg: ServerControlMessage | string): void {
    if (this.readyState !== MockSocket.OPEN) return;
    const data = typeof msg === "string" ? msg : JSON.stringify(msg);
    this.onmessage?.(new MessageEvent("message", { data }));
  }

  receiveBinary(frame: Uint8Array): void {
    if (this.readyState !== MockSocket.OPEN) return;
    const buf = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
    this.onmessage?.(new MessageEvent("message", { data: buf }));
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === MockSocket.CLOSED) return;
    this.readyState = MockSocket.CLOSED;
    this.onclose?.(new CloseEvent("close", { code, reason, wasClean: code === 1000 }));
  }
}

class InMemoryRelay {
  sockets = new Map<MockSocket, { role: "editor" | "viewer"; clientId: string }>();
  updates: Array<{ seq: number; payload: Uint8Array }> = [];
  checkpoint: { upToSeq: number; payload: Uint8Array } | null = null;
  snapshots = new Map<
    string,
    { id: string; metaBase64: string; bodyBase64: string; sizeBytes: number; createdAt: number }
  >();
  lastSeq = 0;
  autoAck = true;

  createFactory(): (url: string) => WebSocket {
    return () => {
      const sock = new MockSocket((s, data) => this.handleSend(s, data));
      queueMicrotask(() => sock.open());
      return sock as unknown as WebSocket;
    };
  }

  private handleSend(sender: MockSocket, data: string | Uint8Array): void {
    if (typeof data === "string") {
      if (data === "ping") {
        sender.receiveText("pong");
        return;
      }
      const msg = JSON.parse(data) as ClientControlMessage;
      if (msg.type === "auth") {
        const role: "editor" | "viewer" = msg.editToken ? "editor" : "viewer";
        this.sockets.set(sender, { role, clientId: msg.clientId });
        const checkpointSeq = this.checkpoint?.upToSeq ?? 0;
        const deltaBytes = this.updates.reduce((sum, u) => sum + u.payload.byteLength, 0);
        const checkpointBytes = this.checkpoint?.payload.byteLength ?? 0;
        const snapshotBytes = Array.from(this.snapshots.values()).reduce(
          (s, x) => s + x.sizeBytes,
          0,
        );

        sender.receiveText({
          type: "auth_ok",
          role,
          lastSeq: this.lastSeq,
          checkpointSeq,
          checkpointBytes,
          deltaBytes,
          snapshotBytes,
          peerCount: this.sockets.size,
        });

        if (msg.sinceSeq < checkpointSeq && this.checkpoint) {
          sender.receiveBinary(encodeCheckpointFrame(checkpointSeq, this.checkpoint.payload));
        }
        const startSeq = Math.max(msg.sinceSeq, checkpointSeq);
        for (const u of this.updates) {
          if (u.seq > startSeq) {
            sender.receiveBinary(encodeServerUpdate(u.seq, u.payload));
          }
        }
        sender.receiveText({ type: "sync_complete", lastSeq: this.lastSeq });
        return;
      }

      if (msg.type === "snapshot_list") {
        sender.receiveText({
          type: "snapshot_list_res",
          items: Array.from(this.snapshots.values()).map((s) => ({
            id: s.id,
            metaBase64: s.metaBase64,
            sizeBytes: s.sizeBytes,
            createdAt: s.createdAt,
          })),
        });
        return;
      }

      if (msg.type === "snapshot_get") {
        const snap = this.snapshots.get(msg.id);
        if (!snap) {
          sender.receiveText({ type: "error", code: "NOT_FOUND" });
        } else {
          sender.receiveText({
            type: "snapshot_get_res",
            id: snap.id,
            metaBase64: snap.metaBase64,
            bodyBase64: snap.bodyBase64,
          });
        }
        return;
      }

      if (msg.type === "snapshot_delete") {
        const info = this.sockets.get(sender);
        if (info?.role !== "editor") {
          sender.receiveText({ type: "error", code: "FORBIDDEN_READ_ONLY" });
          return;
        }
        this.snapshots.delete(msg.id);
        for (const peer of this.sockets.keys()) {
          peer.receiveText({ type: "snapshot_changed" });
        }
        return;
      }

      if (msg.type === "workspace_terminate") {
        const info = this.sockets.get(sender);
        if (info?.role !== "editor") {
          sender.receiveText({
            type: "error",
            code: "FORBIDDEN_READ_ONLY",
            message: "Viewers cannot terminate workspace",
          });
          return;
        }
        const peers = Array.from(this.sockets.keys());
        this.sockets.clear();
        this.updates = [];
        this.checkpoint = null;
        this.snapshots.clear();
        this.lastSeq = 0;
        for (const peer of peers) {
          peer.receiveText({ type: "workspace_terminated" });
          peer.close(4010, "WORKSPACE_TERMINATED");
        }
      }
      return;
    }

    const info = this.sockets.get(sender);
    const opcode = data[0];

    if (opcode === Opcode.UPDATE) {
      if (info?.role !== "editor") {
        sender.receiveText({ type: "error", code: "FORBIDDEN_READ_ONLY" });
        return;
      }
      const payload = decodeClientUpdate(data);
      this.lastSeq += 1;
      const seq = this.lastSeq;
      this.updates.push({ seq, payload });

      const broadcast = encodeServerUpdate(seq, payload);
      for (const peer of this.sockets.keys()) {
        if (peer !== sender) {
          peer.receiveBinary(broadcast);
        }
      }
      if (this.autoAck) {
        const deltaBytes = this.updates.reduce((sum, u) => sum + u.payload.byteLength, 0);
        sender.receiveText({
          type: "update_ack",
          seq,
          deltaCount: this.updates.length,
          deltaBytes,
          checkpointBytes: this.checkpoint?.payload.byteLength ?? 0,
        });
      }
      return;
    }

    if (opcode === Opcode.CHECKPOINT) {
      if (info?.role !== "editor") {
        sender.receiveText({ type: "error", code: "FORBIDDEN_READ_ONLY" });
        return;
      }
      const { upToSeq, payload } = decodeCheckpointFrame(data);
      this.checkpoint = { upToSeq, payload };
      this.updates = this.updates.filter((u) => u.seq > upToSeq);
      const deltaBytes = this.updates.reduce((sum, u) => sum + u.payload.byteLength, 0);
      sender.receiveText({
        type: "compact_ack",
        checkpointSeq: upToSeq,
        checkpointBytes: payload.byteLength,
        deltaBytes,
      });
      return;
    }

    if (opcode === Opcode.AWARENESS) {
      for (const peer of this.sockets.keys()) {
        if (peer !== sender) {
          peer.receiveBinary(data);
        }
      }
      return;
    }

    if (opcode === Opcode.SNAPSHOT_CREATE) {
      if (info?.role !== "editor") {
        sender.receiveText({ type: "error", code: "FORBIDDEN_READ_ONLY" });
        return;
      }
      const { id, encMeta, encBody } = decodeSnapshotCreateFrame(data);
      const sizeBytes = encMeta.byteLength + encBody.byteLength;
      this.snapshots.set(id, {
        id,
        metaBase64: bytesToBase64(encMeta),
        bodyBase64: bytesToBase64(encBody),
        sizeBytes,
        createdAt: Date.now(),
      });
      const snapshotBytes = Array.from(this.snapshots.values()).reduce(
        (s, x) => s + x.sizeBytes,
        0,
      );
      sender.receiveText({
        type: "snapshot_saved",
        id,
        snapshotCount: this.snapshots.size,
        snapshotBytes,
      });
      for (const peer of this.sockets.keys()) {
        peer.receiveText({ type: "snapshot_changed" });
      }
    }
  }
}

describe("E2EESyncProvider", () => {
  const providers: E2EESyncProvider[] = [];
  const stores: EncryptedIdbStore[] = [];

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
  });

  afterEach(() => {
    for (const p of providers) {
      p.disconnect();
    }
    providers.length = 0;
    for (const s of stores) {
      s.close();
    }
    stores.length = 0;
    vi.useRealTimers();
  });

  let dbCounter = 0;

  async function makeProvider(
    secrets: WorkspaceSecrets,
    relay: InMemoryRelay,
    doc?: WorkspaceDoc,
    random?: () => number,
  ): Promise<{ doc: WorkspaceDoc; store: EncryptedIdbStore; provider: E2EESyncProvider }> {
    const workspaceDoc = doc ?? new WorkspaceDoc();
    const store = new EncryptedIdbStore(`collab-ws-e2ee-test-${++dbCounter}`);
    await store.open();
    stores.push(store);

    const provider = new E2EESyncProvider({
      workspaceDoc,
      secrets,
      idbStore: store,
      wsFactory: relay.createFactory(),
      random,
    });
    providers.push(provider);
    return { doc: workspaceDoc, store, provider };
  }

  it("batches rapid edits within 100ms into one encrypted 0x01 frame and flushes on visibilitychange", async () => {
    const secrets = await generateWorkspaceSecrets();
    const relay = new InMemoryRelay();
    const { doc, provider } = await makeProvider(secrets, relay);

    const docId = doc.createDocument("notes.md", "markdown", "");
    await provider.connect();
    // Initial doc creation may have synced; clear relay log count baseline
    const baselineUpdates = relay.updates.length;

    const text = doc.getDocumentText(docId)!;
    text.insert(0, "a");
    text.insert(1, "b");
    text.insert(2, "c");

    // Not sent yet before 100ms
    expect(relay.updates.length).toBe(baselineUpdates);

    await vi.advanceTimersByTimeAsync(LIMITS.UPDATE_BATCH_MS + 10);
    await waitUntil(() => relay.updates.length === baselineUpdates + 1);
    expect(relay.updates.length).toBe(baselineUpdates + 1);

    // Now test immediate flush on visibilitychange = hidden
    text.insert(3, "d");
    text.insert(4, "e");
    expect(relay.updates.length).toBe(baselineUpdates + 1);

    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await waitUntil(() => relay.updates.length === baselineUpdates + 2);

    expect(relay.updates.length).toBe(baselineUpdates + 2);

    // Also flush immediately on pagehide
    text.insert(5, "f");
    window.dispatchEvent(new Event("pagehide"));
    await waitUntil(() => relay.updates.length === baselineUpdates + 3);
    expect(relay.updates.length).toBe(baselineUpdates + 3);
  });

  it("throttles awareness updates to 200ms intervals and sends 25s ping keepalive", async () => {
    const secrets = await generateWorkspaceSecrets();
    const relay = new InMemoryRelay();
    const { provider } = await makeProvider(secrets, relay);
    await provider.connect();

    const socket = Array.from(relay.sockets.keys())[0];
    const countAwarenessFrames = () =>
      socket.sentFrames.filter((f) => f instanceof Uint8Array && f[0] === Opcode.AWARENESS).length;

    provider.awareness.setLocalStateField("user", { name: "Alice", cursor: 1 });
    provider.awareness.setLocalStateField("user", { name: "Alice", cursor: 2 });
    provider.awareness.setLocalStateField("user", { name: "Alice", cursor: 3 });

    expect(countAwarenessFrames()).toBe(0);
    await vi.advanceTimersByTimeAsync(LIMITS.AWARENESS_THROTTLE_MS);
    await waitUntil(() => countAwarenessFrames() === 1);
    expect(countAwarenessFrames()).toBe(1);

    // Keepalive ping at 25s
    await vi.advanceTimersByTimeAsync(25_000);
    expect(socket.sentFrames.filter((f) => f === "ping").length).toBeGreaterThanOrEqual(1);
  });

  it("converges two peers across JSON & Markdown edits and relays awareness states", async () => {
    const secrets = await generateWorkspaceSecrets();
    const relay = new InMemoryRelay();

    const a = await makeProvider(secrets, relay);
    const b = await makeProvider(secrets, relay);

    const jsonId = a.doc.createDocument("data.json", "json", '{"count":1}');
    const mdId = a.doc.createDocument("readme.md", "markdown", "# Hello");

    await a.provider.connect();
    await b.provider.connect();
    await waitUntil(() => b.doc.getDocumentText(jsonId)?.toString() === '{"count":1}');

    expect(b.doc.getDocumentText(jsonId)?.toString()).toBe('{"count":1}');
    expect(b.doc.getDocumentText(mdId)?.toString()).toBe("# Hello");

    // Edit from B and verify A converges
    b.doc.getDocumentText(jsonId)!.insert(10, ',"ok":true');
    await vi.advanceTimersByTimeAsync(LIMITS.UPDATE_BATCH_MS + 20);
    await waitUntil(() => a.doc.getDocumentText(jsonId)?.toString() === '{"count":1,"ok":true}');

    expect(a.doc.getDocumentText(jsonId)?.toString()).toBe('{"count":1,"ok":true}');

    // Awareness from A reaches B
    a.provider.awareness.setLocalStateField("user", { name: "Alice", color: "#38bdf8" });
    await vi.advanceTimersByTimeAsync(LIMITS.AWARENESS_THROTTLE_MS + 20);
    await waitUntil(() =>
      Array.from(b.provider.awareness.getStates().values()).some((s) => s.user?.name === "Alice"),
    );

    const peerStates = Array.from(b.provider.awareness.getStates().values());
    expect(peerStates.some((s) => s.user?.name === "Alice")).toBe(true);
  });

  it("persists offline edits into EncryptedIdbStore outbox and flushes on reconnect", async () => {
    const secrets = await generateWorkspaceSecrets();
    const relay = new InMemoryRelay();

    const a = await makeProvider(secrets, relay);
    const docId = a.doc.createDocument("offline.json", "json", '{"offline":false}');
    await a.provider.connect();

    // Go offline
    a.provider.disconnect();
    expect(a.provider.getStatus()).toBe("offline");

    // Make offline edits
    const text = a.doc.getDocumentText(docId)!;
    text.delete(0, text.length);
    text.insert(0, '{"offline":true,"saved":1}');
    await waitUntil(async () => {
      const rec = await a.store.load(secrets.workspaceId, secrets.aesKeyBytes);
      return rec.outbox.length >= 1;
    });

    // Reconnect and verify outbox flushes and peer B receives the offline edit
    await a.provider.connect();
    await waitUntil(async () => {
      const rec = await a.store.load(secrets.workspaceId, secrets.aesKeyBytes);
      return rec.outbox.length === 0;
    });

    const postReconnect = await a.store.load(secrets.workspaceId, secrets.aesKeyBytes);
    expect(postReconnect.outbox).toHaveLength(0);

    const b = await makeProvider(secrets, relay);
    await b.provider.connect();
    await waitUntil(
      () => b.doc.getDocumentText(docId)?.toString() === '{"offline":true,"saved":1}',
    );
    expect(b.doc.getDocumentText(docId)?.toString()).toBe('{"offline":true,"saved":1}');
  });

  it("schedules jittered compaction with upToSeq <= highestContiguousAppliedSeq and excludes out-of-order tail (Review Focus #1)", async () => {
    const secrets = await generateWorkspaceSecrets();
    const relay = new InMemoryRelay();
    // Deterministic jitter: 500ms
    const a = await makeProvider(secrets, relay, undefined, () => 0.25);

    const docId = a.doc.createDocument("log.md", "markdown", "start");
    await a.provider.connect();

    const aSocket = Array.from(relay.sockets.keys())[0];
    const startSeq = relay.lastSeq;

    // Capture individual updates from a synced remote doc
    const cleanRemote = new WorkspaceDoc();
    Y.applyUpdate(cleanRemote.ydoc, Y.encodeStateAsUpdate(a.doc.ydoc));
    const capturedUpdates: Uint8Array[] = [];
    cleanRemote.ydoc.on("update", (u) => capturedUpdates.push(u));
    const cleanText = cleanRemote.getDocumentText(docId)!;
    const needed = 100 - startSeq;
    for (let i = 0; i < needed; i++) {
      cleanText.insert(cleanText.length, `-${i}`);
    }

    for (let i = 0; i < capturedUpdates.length; i++) {
      const seq = startSeq + 1 + i;
      const enc = await encryptFrame(
        secrets.aesKeyBytes,
        secrets.workspaceId,
        "update",
        capturedUpdates[i],
      );
      relay.lastSeq = seq;
      relay.updates.push({ seq, payload: enc });
      aSocket.receiveBinary(encodeServerUpdate(seq, enc));
    }

    // Create an out-of-order tail update at seq=102 (skipping 101!)
    cleanText.insert(cleanText.length, "-OUT_OF_ORDER_TAIL_102");
    const tailUpdate = capturedUpdates[capturedUpdates.length - 1];
    const encTail = await encryptFrame(
      secrets.aesKeyBytes,
      secrets.workspaceId,
      "update",
      tailUpdate,
    );
    relay.lastSeq = 102;
    relay.updates.push({ seq: 102, payload: encTail });
    aSocket.receiveBinary(encodeServerUpdate(102, encTail));

    await waitUntil(() =>
      (a.doc.getDocumentText(docId)?.toString() ?? "").includes(`-${needed - 1}`),
    );

    // Trigger compaction condition via a local edit getting update_ack with deltaCount >= 100
    a.doc.getDocumentText(docId)!.insert(0, "head:");
    await vi.advanceTimersByTimeAsync(LIMITS.UPDATE_BATCH_MS + 10);
    await waitUntil(() => relay.lastSeq === 103);
    // Allow incomingQueue to finish processing update_ack and schedule compactionTimer
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));

    // Jitter is 0.25 * 2001 = 500ms; before 500ms no checkpoint is sent
    await vi.advanceTimersByTimeAsync(400);
    await new Promise<void>((r) => setImmediate(r));
    expect(relay.checkpoint).toBeNull();

    // After 500ms jitter elapses, compaction uploads checkpoint
    await vi.advanceTimersByTimeAsync(200);
    await waitUntil(() => relay.checkpoint !== null);

    expect(relay.checkpoint).not.toBeNull();
    // upToSeq MUST be <= 100 (highest contiguous applied seq before the 101 gap)
    expect(relay.checkpoint!.upToSeq).toBeLessThanOrEqual(100);

    // Verify decrypted checkpoint excludes the unapplied seq=102 out-of-order tail
    const decCheckpoint = await decryptFrame(
      secrets.aesKeyBytes,
      secrets.workspaceId,
      "checkpoint",
      relay.checkpoint!.payload,
      { aadContext: `upToSeq:${relay.checkpoint!.upToSeq}` },
    );
    const checkDoc = new WorkspaceDoc();
    Y.applyUpdate(checkDoc.ydoc, decCheckpoint);
    expect(checkDoc.getDocumentText(docId)?.toString()).not.toContain("OUT_OF_ORDER_TAIL_102");
  });

  it("drops local outgoing writes cleanly in viewer role and supports snapshot RPC for editors", async () => {
    const editorSecrets = await generateWorkspaceSecrets();
    const viewerSecrets: WorkspaceSecrets = {
      workspaceId: editorSecrets.workspaceId,
      aesKeyBytes: editorSecrets.aesKeyBytes,
      aesKeyBase64Url: editorSecrets.aesKeyBase64Url,
      readToken: editorSecrets.readToken,
      readTokenHash: editorSecrets.readTokenHash,
      role: "viewer",
    };

    const relay = new InMemoryRelay();
    const editor = await makeProvider(editorSecrets, relay);
    const docId = editor.doc.createDocument("spec.json", "json", '{"v":1}');
    await editor.provider.connect();

    // Snapshot RPC roundtrip
    await editor.provider.createSnapshot("Release v1", "Bob");
    const list = await editor.provider.listSnapshots();
    expect(list).toHaveLength(1);
    expect(list[0].label).toBe("Release v1");
    expect(list[0].authorName).toBe("Bob");

    const loaded = await editor.provider.loadSnapshot(list[0].id);
    expect(loaded.documents[0].content).toBe('{"v":1}');

    // Connect viewer
    const viewer = await makeProvider(viewerSecrets, relay);
    await viewer.provider.connect();
    await waitUntil(() => viewer.doc.getDocumentText(docId)?.toString() === '{"v":1}');
    expect(viewer.doc.getDocumentText(docId)?.toString()).toBe('{"v":1}');

    const updatesBefore = relay.updates.length;
    viewer.doc.getDocumentText(docId)!.insert(0, "HACK");
    await vi.advanceTimersByTimeAsync(LIMITS.UPDATE_BATCH_MS + 50);
    await waitUntil(() => true);

    // Viewer dropped outgoing 0x01 frame
    expect(relay.updates.length).toBe(updatesBefore);
    await expect(viewer.provider.createSnapshot("Illegal", "Eve")).rejects.toThrow(
      /viewer|read-only/i,
    );
    await expect(viewer.provider.deleteSnapshot(list[0].id)).rejects.toThrow(/viewer|read-only/i);

    // Editor deletes snapshot
    await editor.provider.deleteSnapshot(list[0].id);
    expect(await editor.provider.listSnapshots()).toHaveLength(0);
  });

  it("rejects forged checkpoint upToSeq and swapped snapshot body/id via AAD binding", async () => {
    const secrets = await generateWorkspaceSecrets();
    const relay = new InMemoryRelay();
    const a = await makeProvider(secrets, relay);
    const docId = a.doc.createDocument("a.json", "json", '{"v":1}');
    await a.provider.connect();

    // Create two distinct snapshots
    await a.provider.createSnapshot("Snap A", "Alice");
    a.doc.getDocumentText(docId)!.delete(0, 7);
    a.doc.getDocumentText(docId)!.insert(0, '{"v":2}');
    await vi.advanceTimersByTimeAsync(LIMITS.UPDATE_BATCH_MS + 10);
    await a.provider.createSnapshot("Snap B", "Alice");

    const list = await a.provider.listSnapshots();
    expect(list).toHaveLength(2);
    const snapA = list.find((s) => s.label === "Snap A")!;
    const snapB = list.find((s) => s.label === "Snap B")!;

    // Server replays Snap A's bodyBase64 under Snap B's id -> AAD body:${id} must reject
    const rawSnapA = relay.snapshots.get(snapA.id)!;
    const rawSnapB = relay.snapshots.get(snapB.id)!;
    relay.snapshots.set(snapB.id, {
      ...rawSnapB,
      bodyBase64: rawSnapA.bodyBase64,
    });
    await expect(a.provider.loadSnapshot(snapB.id)).rejects.toThrow();

    // Server swaps metaBase64 between snapshots -> snapshot_list_res AAD meta:${id} must reject
    relay.snapshots.set(snapB.id, {
      ...rawSnapB,
      metaBase64: rawSnapA.metaBase64,
    });
    await expect(a.provider.listSnapshots()).rejects.toThrow();

    // Forged checkpoint upToSeq (0xFFFFFFFF) with valid ciphertext for upToSeq=1 must fail AAD
    const providerErrors: Array<{ code?: string; message: string }> = [];
    a.provider.on("error", (err) => providerErrors.push(err));
    const socket = Array.from(relay.sockets.keys())[0];
    const validCpFor1 = await encryptFrame(
      secrets.aesKeyBytes,
      secrets.workspaceId,
      "checkpoint",
      Y.encodeStateAsUpdate(a.doc.ydoc),
      { aadContext: "upToSeq:1" },
    );
    socket.receiveBinary(encodeCheckpointFrame(0xffff_ffff, validCpFor1));
    await waitUntil(() => providerErrors.length > 0);

    // Subsequent valid update at seq > lastSeq MUST still be accepted (not poisoned by 0xFFFFFFFF)
    const nextSeq = relay.lastSeq + 1;
    const remoteDoc = new WorkspaceDoc();
    Y.applyUpdate(remoteDoc.ydoc, Y.encodeStateAsUpdate(a.doc.ydoc));
    let capturedUpdate: Uint8Array | null = null;
    remoteDoc.ydoc.on("update", (u) => {
      capturedUpdate = u;
    });
    remoteDoc.getDocumentText(docId)!.insert(0, " ");
    const encUpdate = await encryptFrame(
      secrets.aesKeyBytes,
      secrets.workspaceId,
      "update",
      capturedUpdate!,
    );
    socket.receiveBinary(encodeServerUpdate(nextSeq, encUpdate));
    await waitUntil(() => a.doc.getDocumentText(docId)?.toString().startsWith(" ") === true);
  });

  it("honors server auth_ok.role downgrade and clears IDB on NOT_FOUND", async () => {
    const secrets = await generateWorkspaceSecrets();
    const relay = new InMemoryRelay();
    const a = await makeProvider(secrets, relay);
    const roles: Array<"editor" | "viewer"> = [];
    a.provider.on("role", (r) => roles.push(r));

    // Seed IDB to verify NOT_FOUND clears it
    await a.store.saveCheckpoint(
      secrets.workspaceId,
      secrets.aesKeyBytes,
      1,
      Y.encodeStateAsUpdate(a.doc.ydoc),
    );

    // Custom socket that downgrades role to "viewer" in auth_ok despite #e
    const downgradeWsFactory = () => {
      const sock = new MockSocket((s, data) => {
        if (typeof data === "string" && data !== "ping") {
          const msg = JSON.parse(data) as ClientControlMessage;
          if (msg.type === "auth") {
            s.receiveText({
              type: "auth_ok",
              role: "viewer",
              lastSeq: 0,
              checkpointSeq: 0,
              checkpointBytes: 0,
              deltaBytes: 0,
              snapshotBytes: 0,
              peerCount: 1,
            });
            s.receiveText({ type: "sync_complete", lastSeq: 0 });
          }
        }
      });
      queueMicrotask(() => sock.open());
      return sock as unknown as WebSocket;
    };

    const downgradedProvider = new E2EESyncProvider({
      workspaceDoc: new WorkspaceDoc(),
      secrets,
      idbStore: a.store,
      wsFactory: downgradeWsFactory,
    });
    providers.push(downgradedProvider);
    const observedRoles: Array<"editor" | "viewer"> = [];
    downgradedProvider.on("role", (r) => observedRoles.push(r));
    await downgradedProvider.connect();
    expect(downgradedProvider.getRole()).toBe("viewer");
    expect(observedRoles).toEqual(["viewer"]);

    // NOT_FOUND during auth clears IDB and rejects connect
    const notFoundFactory = () => {
      const sock = new MockSocket((s, data) => {
        if (typeof data === "string") {
          s.receiveText({ type: "error", code: "NOT_FOUND", message: "Workspace missing" });
          s.close(4004, "NOT_FOUND");
        }
      });
      queueMicrotask(() => sock.open());
      return sock as unknown as WebSocket;
    };

    const nfProvider = new E2EESyncProvider({
      workspaceDoc: new WorkspaceDoc(),
      secrets,
      idbStore: a.store,
      wsFactory: notFoundFactory,
    });
    providers.push(nfProvider);
    await expect(nfProvider.connect()).rejects.toThrow(/not found/i);
    await waitUntil(async () => {
      const loaded = await a.store.load(secrets.workspaceId, secrets.aesKeyBytes);
      return loaded.checkpoint === null && loaded.lastSyncedSeq === 0;
    });
  });

  it("retains all documents across simulated page refresh after promotion and edits", async () => {
    const secrets = await generateWorkspaceSecrets();
    const relay = new InMemoryRelay();
    const store = new EncryptedIdbStore(`collab-ws-e2ee-refresh-${++dbCounter}`);
    await store.open();
    stores.push(store);

    const doc1 = new WorkspaceDoc();
    doc1.createInitialScratchpad();
    const jsonMeta = doc1.listDocuments().find((d) => d.kind === "json")!;
    const mdMeta = doc1.listDocuments().find((d) => d.kind === "markdown")!;

    const provider1 = new E2EESyncProvider({
      workspaceDoc: doc1,
      secrets,
      idbStore: store,
      wsFactory: relay.createFactory(),
    });
    providers.push(provider1);
    await provider1.connect();
    await waitUntil(() => relay.lastSeq >= 1);

    doc1.getDocumentText(jsonMeta.id)!.insert(0, " ");
    await vi.advanceTimersByTimeAsync(LIMITS.UPDATE_BATCH_MS + 10);
    await waitUntil(async () => {
      const rec = await store.load(secrets.workspaceId, secrets.aesKeyBytes);
      return rec.checkpoint !== null && rec.checkpointSeq >= 2;
    });

    const expectedJson = doc1.getDocumentText(jsonMeta.id)!.toString();
    const expectedMd = doc1.getDocumentText(mdMeta.id)!.toString();

    // Simulate full page reload: destroy old provider & doc, create fresh instances sharing IDB + relay
    provider1.destroy();
    doc1.ydoc.destroy();

    const doc2 = new WorkspaceDoc();
    const provider2 = new E2EESyncProvider({
      workspaceDoc: doc2,
      secrets,
      idbStore: store,
      wsFactory: relay.createFactory(),
    });
    providers.push(provider2);
    await provider2.connect();

    expect(doc2.listDocuments()).toHaveLength(2);
    expect(doc2.getDocumentText(jsonMeta.id)?.toString()).toBe(expectedJson);
    expect(doc2.getDocumentText(mdMeta.id)?.toString()).toBe(expectedMd);
  });

  it("self-heals legacy IDB records where lastSyncedSeq > 0 but checkpoint is null", async () => {
    const secrets = await generateWorkspaceSecrets();
    const relay = new InMemoryRelay();
    const store = new EncryptedIdbStore(`collab-ws-e2ee-legacy-${++dbCounter}`);
    await store.open();
    stores.push(store);

    // Seed relay with a document at seq = 1
    const seed = await makeProvider(secrets, relay);
    const seedDocId = seed.doc.createDocument("persisted.json", "json", '{"ok":true}');
    await seed.provider.connect();
    await waitUntil(() => relay.lastSeq >= 1);
    seed.provider.destroy();

    // Write a legacy-style IDB record: lastSyncedSeq = 1, checkpoint = null, checkpointSeq = 0
    await store.markSynced(secrets.workspaceId, relay.lastSeq);
    const legacy = await store.load(secrets.workspaceId, secrets.aesKeyBytes);
    expect(legacy.lastSyncedSeq).toBe(relay.lastSeq);
    expect(legacy.checkpoint).toBeNull();
    expect(legacy.checkpointSeq).toBe(0);

    // Reloading must send sinceSeq: 0 and restore the document from the server
    const freshDoc = new WorkspaceDoc();
    const sentAuthMsgs: ClientControlMessage[] = [];
    const baseFactory = relay.createFactory();
    const inspectingFactory = (url: string) => {
      const ws = baseFactory(url) as unknown as MockSocket;
      const origSend = ws.send.bind(ws);
      ws.send = (data) => {
        if (typeof data === "string" && data !== "ping") {
          const parsed = JSON.parse(data) as ClientControlMessage;
          if (parsed.type === "auth") sentAuthMsgs.push(parsed);
        }
        origSend(data);
      };
      return ws as unknown as WebSocket;
    };

    const freshProvider = new E2EESyncProvider({
      workspaceDoc: freshDoc,
      secrets,
      idbStore: store,
      wsFactory: inspectingFactory,
    });
    providers.push(freshProvider);
    await freshProvider.connect();

    expect(sentAuthMsgs[0]).toMatchObject({ type: "auth", sinceSeq: 0 });
    await waitUntil(() => freshDoc.getDocumentText(seedDocId)?.toString() === '{"ok":true}');
    expect(freshDoc.getDocumentText(seedDocId)?.toString()).toBe('{"ok":true}');
  });

  it("terminates workspace for editor, notifies peers without reconnecting, clears IDB, and blocks viewer", async () => {
    const editorSecrets = await generateWorkspaceSecrets();
    const viewerSecrets: WorkspaceSecrets = {
      workspaceId: editorSecrets.workspaceId,
      aesKeyBytes: editorSecrets.aesKeyBytes,
      aesKeyBase64Url: editorSecrets.aesKeyBase64Url,
      readToken: editorSecrets.readToken,
      readTokenHash: editorSecrets.readTokenHash,
      role: "viewer",
    };
    const relay = new InMemoryRelay();
    const editor = await makeProvider(editorSecrets, relay);
    const viewer = await makeProvider(viewerSecrets, relay);

    editor.doc.createDocument("doc.json", "json", '{"x":1}');
    await editor.provider.connect();
    await viewer.provider.connect();

    // Viewer cannot terminate
    await expect(viewer.provider.terminateWorkspace()).rejects.toThrow(/read-only/i);

    const peerTerminated = vi.fn();
    viewer.provider.on("terminated", peerTerminated);

    await editor.provider.terminateWorkspace();
    await waitUntil(() => peerTerminated.mock.calls.length === 1);

    expect(editor.provider.getStatus()).toBe("error");
    expect(viewer.provider.getStatus()).toBe("error");

    const editorIdb = await editor.store.load(editorSecrets.workspaceId, editorSecrets.aesKeyBytes);
    const viewerIdb = await viewer.store.load(editorSecrets.workspaceId, editorSecrets.aesKeyBytes);
    expect(editorIdb.checkpoint).toBeNull();
    expect(editorIdb.lastSyncedSeq).toBe(0);
    expect(viewerIdb.checkpoint).toBeNull();
    expect(viewerIdb.lastSyncedSeq).toBe(0);

    // Must not reconnect even after max backoff elapses
    const socketsBefore = relay.sockets.size;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(relay.sockets.size).toBe(socketsBefore);
  });
});
