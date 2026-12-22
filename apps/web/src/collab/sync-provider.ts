import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import {
  LIMITS,
  Opcode,
  decodeAwarenessFrame,
  decodeCheckpointFrame,
  decodeServerUpdate,
  encodeAwarenessFrame,
  encodeCheckpointFrame,
  encodeClientUpdate,
  encodeSnapshotCreateFrame,
  type ClientControlMessage,
  type ServerControlMessage,
  type SnapshotListItem,
  type WsErrorCode,
} from "@collab-ws/shared";
import { decryptFrame, encryptFrame, type WorkspaceSecrets } from "../crypto/e2ee";
import { EncryptedIdbStore } from "../storage/encrypted-idb";
import { sanitizeAwarenessStates } from "./awareness-sanitize";
import type { SnapshotPayload, WorkspaceDoc } from "./workspace-doc";

export type ConnectionStatus = "local" | "connecting" | "synced" | "syncing" | "offline" | "error";

export interface StorageStats {
  checkpointBytes: number;
  deltaBytes: number;
  snapshotBytes: number;
}

export interface SnapshotSummary {
  id: string;
  label: string;
  authorName: string;
  createdAt: number;
  sizeBytes: number;
}

export interface SyncProviderEvents {
  status: (status: ConnectionStatus) => void;
  role: (role: "editor" | "viewer") => void;
  storage: (stats: StorageStats) => void;
  peers: (peerCount: number) => void;
  "snapshots-changed": () => void;
  terminated: () => void;
  error: (err: { code?: WsErrorCode; message: string }) => void;
}

export interface E2EESyncProviderOptions {
  workspaceDoc: WorkspaceDoc;
  secrets: WorkspaceSecrets;
  idbStore: EncryptedIdbStore;
  wsFactory?: (url: string) => WebSocket;
  wsUrl?: string;
  random?: () => number;
}

const REMOTE_ORIGIN = Symbol("e2ee-sync-remote");
const KEEPALIVE_INTERVAL_MS = 25_000;
const COMPACT_JITTER_MAX_MS = 2000;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
const MAX_OUT_OF_ORDER_UPDATES = 500;
const MAX_DECOMPRESSED_DOC_BYTES = 64 * 1024 * 1024;
const MAX_DECOMPRESSED_SNAPSHOT_META_BYTES = 256 * 1024;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function base64ToBytes(b64: string): Uint8Array {
  const normalized = b64.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function buildDefaultWsUrl(workspaceId: string): string {
  if (typeof window !== "undefined" && window.location) {
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${protocol}//${window.location.host}/api/workspaces/${workspaceId}/ws`;
  }
  return `wss://localhost/api/workspaces/${workspaceId}/ws`;
}

interface PendingRpc<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

/**
 * End-to-end encrypted Yjs synchronization provider over WebSockets with
 * 100 ms update batching, 200 ms awareness throttling, offline IndexedDB outbox,
 * jittered compaction checkpoints, and encrypted snapshot RPCs.
 */
export class E2EESyncProvider {
  readonly awareness: Awareness;

  private readonly workspaceDoc: WorkspaceDoc;
  private readonly secrets: WorkspaceSecrets;
  private readonly idbStore: EncryptedIdbStore;
  private readonly wsFactory: (url: string) => WebSocket;
  private readonly wsUrl: string;
  private readonly random: () => number;
  private readonly clientId: string;

  private ws: WebSocket | null = null;
  private status: ConnectionStatus = "local";
  private storageStats: StorageStats = {
    checkpointBytes: 0,
    deltaBytes: 0,
    snapshotBytes: 0,
  };

  private highestContiguousAppliedSeq = 0;
  private serverCheckpointSeq = 0;
  private ackedOwnSeqs = new Set<number>();
  private outOfOrderUpdates = new Map<number, Uint8Array>();

  private pendingBatch: Uint8Array[] = [];
  private inFlightOutboxCounts: number[] = [];
  private batchTimer: ReturnType<typeof setTimeout> | null = null;

  private pendingAwarenessClients = new Set<number>();
  private awarenessTimer: ReturnType<typeof setTimeout> | null = null;

  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private compactionTimer: ReturnType<typeof setTimeout> | null = null;
  private compactionInFlight = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;

  private manuallyDisconnected = false;
  private fatalAuthError = false;
  private fatalNotFoundError = false;
  private fatalTerminatedError = false;
  private terminatedEmitted = false;
  private effectiveRole: "editor" | "viewer";
  private listenersAttached = false;
  private connectSessionId = 0;

  private idbStateSyncScheduled = false;
  private pendingIdbOutboxClear = 0;

  private incomingQueue: Promise<void> = Promise.resolve();
  private idbWriteQueue: Promise<void> = Promise.resolve();
  private sendQueue: Promise<void> = Promise.resolve();

  private connectPromise: Promise<void> | null = null;
  private connectResolver: (() => void) | null = null;
  private connectRejecter: ((err: Error) => void) | null = null;

  private snapshotCreateWaiters = new Map<string, PendingRpc<void>>();
  private snapshotListWaiters: PendingRpc<SnapshotSummary[]>[] = [];
  private snapshotGetWaiters = new Map<string, PendingRpc<SnapshotPayload>>();
  private snapshotDeleteWaiters: PendingRpc<void>[] = [];
  private terminateWaiter: PendingRpc<void> | null = null;

  private readonly eventListeners = new Map<
    keyof SyncProviderEvents,
    Set<(...args: unknown[]) => void>
  >();

  constructor(options: E2EESyncProviderOptions) {
    this.workspaceDoc = options.workspaceDoc;
    this.secrets = options.secrets;
    this.idbStore = options.idbStore;
    this.wsFactory = options.wsFactory ?? ((url) => new WebSocket(url));
    this.wsUrl = options.wsUrl ?? buildDefaultWsUrl(options.secrets.workspaceId);
    this.random = options.random ?? Math.random;
    this.clientId = crypto.randomUUID();
    this.effectiveRole = options.secrets.role;
    this.awareness = new Awareness(this.workspaceDoc.ydoc);

    // Attach state sanitizer before external consumers so remote awareness colors/names
    // are always sanitized prior to HeaderBar or CodeMirror reading getStates().
    this.awareness.on("change", this.handleAwarenessSanitize);
    this.workspaceDoc.ydoc.on("update", this.handleYDocUpdate);
    this.awareness.on("update", this.handleAwarenessUpdate);
  }

  private handleAwarenessSanitize = (): void => {
    sanitizeAwarenessStates(this.awareness);
  };

  getRole(): "editor" | "viewer" {
    return this.effectiveRole;
  }

  on<K extends keyof SyncProviderEvents>(event: K, listener: SyncProviderEvents[K]): void {
    let set = this.eventListeners.get(event);
    if (!set) {
      set = new Set();
      this.eventListeners.set(event, set);
    }
    set.add(listener as (...args: unknown[]) => void);
  }

  off<K extends keyof SyncProviderEvents>(event: K, listener: SyncProviderEvents[K]): void {
    this.eventListeners.get(event)?.delete(listener as (...args: unknown[]) => void);
  }

  private emit<K extends keyof SyncProviderEvents>(
    event: K,
    ...args: Parameters<SyncProviderEvents[K]>
  ): void {
    const set = this.eventListeners.get(event);
    if (!set) return;
    for (const listener of set) {
      listener(...args);
    }
  }

  getStatus(): ConnectionStatus {
    return this.status;
  }

  getStorageStats(): StorageStats {
    return { ...this.storageStats };
  }

  private setStatus(next: ConnectionStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.emit("status", next);
  }

  /** Loads encrypted IndexedDB cache and connects to the Workspace WebSocket. */
  async connect(): Promise<void> {
    if (this.connectPromise) return this.connectPromise;

    this.manuallyDisconnected = false;
    this.fatalAuthError = false;
    this.fatalNotFoundError = false;
    this.fatalTerminatedError = false;
    this.terminatedEmitted = false;
    this.clearReconnectTimer();
    this.attachLifecycleListeners();
    this.setStatus("connecting");

    const sessionId = ++this.connectSessionId;

    this.connectPromise = new Promise<void>((resolve, reject) => {
      this.connectResolver = resolve;
      this.connectRejecter = reject;

      void this.startConnection(sessionId);
    });

    return this.connectPromise;
  }

  private async startConnection(sessionId: number): Promise<void> {
    try {
      await this.idbWriteQueue;
      const cached = await this.idbStore.load(this.secrets.workspaceId, this.secrets.aesKeyBytes);

      if (this.manuallyDisconnected || sessionId !== this.connectSessionId) {
        return;
      }

      if (cached.checkpoint) {
        Y.applyUpdate(this.workspaceDoc.ydoc, cached.checkpoint, REMOTE_ORIGIN);
      }
      for (const outboxUpdate of cached.outbox) {
        Y.applyUpdate(this.workspaceDoc.ydoc, outboxUpdate, REMOTE_ORIGIN);
      }
      this.highestContiguousAppliedSeq = Math.max(
        this.highestContiguousAppliedSeq,
        cached.checkpoint ? cached.checkpointSeq : 0,
      );

      // Persist scratchpad documents immediately before connecting so an instant refresh
      // right after promotion retains all documents even before the first update_ack.
      if (
        this.effectiveRole === "editor" &&
        cached.checkpoint === null &&
        cached.outbox.length === 0 &&
        cached.lastSyncedSeq === 0 &&
        this.workspaceDoc.ydoc.store.clients.size > 0
      ) {
        const initialState = Y.encodeStateAsUpdate(this.workspaceDoc.ydoc);
        await this.idbStore.appendOutbox(
          this.secrets.workspaceId,
          this.secrets.aesKeyBytes,
          initialState,
        );
      }

      if (this.manuallyDisconnected || sessionId !== this.connectSessionId) {
        return;
      }

      this.openSocket(sessionId);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.setStatus("error");
      this.emit("error", { message: error.message });
      this.rejectConnect(error);
    }
  }

  private openSocket(sessionId: number): void {
    if (this.manuallyDisconnected || sessionId !== this.connectSessionId) {
      return;
    }

    const ws = this.wsFactory(this.wsUrl);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws || this.manuallyDisconnected) return;
      const authMsg: ClientControlMessage = {
        type: "auth",
        readToken: this.secrets.readToken,
        ...(this.secrets.editToken ? { editToken: this.secrets.editToken } : {}),
        clientId: this.clientId,
        sinceSeq: this.highestContiguousAppliedSeq,
      };
      ws.send(JSON.stringify(authMsg));
      this.startKeepalive(ws);
    };

    ws.onmessage = (event: MessageEvent) => {
      if (this.ws !== ws) return;
      const data = event.data;
      this.incomingQueue = this.incomingQueue
        .then(() => this.processIncoming(data))
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          this.emit("error", { message });
        });
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.emit("error", { message: "WebSocket transport error" });
    };

    ws.onclose = (event: CloseEvent) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopKeepalive();
      this.clearBatchTimer();
      this.clearCompactionTimer();
      this.compactionInFlight = false;
      this.inFlightOutboxCounts = [];
      this.pendingBatch = [];
      if (event.code === 4010 || this.fatalTerminatedError) {
        this.handleWorkspaceTerminated();
        this.rejectAllPendingRpcs(new Error("Workspace session ended"));
        this.rejectConnect(new Error("Workspace session ended"));
        return;
      }

      this.rejectAllPendingRpcs(new Error(`WebSocket closed (${event.code})`));

      if (this.manuallyDisconnected) {
        return;
      }

      if (event.code === 4001 || this.fatalAuthError) {
        this.setStatus("error");
        this.rejectConnect(new Error("WebSocket authentication failed"));
        return;
      }

      if (event.code === 4004 || this.fatalNotFoundError) {
        this.fatalNotFoundError = true;
        this.setStatus("error");
        this.enqueueClearWorkspace();
        this.rejectConnect(new Error("Workspace not found"));
        return;
      }

      this.setStatus("offline");
      this.rejectConnect(new Error(`WebSocket closed before sync (${event.code})`));
      this.scheduleReconnect();
    };
  }

  private resolveConnect(): void {
    const resolver = this.connectResolver;
    this.connectResolver = null;
    this.connectRejecter = null;
    this.connectPromise = null;
    resolver?.();
  }

  private rejectConnect(err: Error): void {
    const rejecter = this.connectRejecter;
    this.connectResolver = null;
    this.connectRejecter = null;
    this.connectPromise = null;
    rejecter?.(err);
  }

  /** Disconnects the WebSocket, clears timers, and marks status offline. */
  disconnect(): void {
    this.manuallyDisconnected = true;
    this.connectSessionId += 1;
    this.clearBatchTimer();
    this.clearAwarenessTimer();
    this.stopKeepalive();
    this.clearCompactionTimer();
    this.clearReconnectTimer();
    this.detachLifecycleListeners();
    this.compactionInFlight = false;
    this.inFlightOutboxCounts = [];
    this.pendingBatch = [];

    if (this.ws) {
      try {
        if (this.ws.readyState === 0 || this.ws.readyState === 1) {
          this.ws.close(1000, "client disconnect");
        }
      } catch {
        // Ignore close errors on already-torn-down mock sockets
      }
      this.ws = null;
    }

    this.rejectAllPendingRpcs(new Error("Disconnected"));
    this.rejectConnect(new Error("Disconnected"));

    if (this.status !== "local") {
      this.setStatus("offline");
    }
  }

  /** Permanently detaches Y.Doc and Awareness observers and closes the connection. */
  destroy(): void {
    this.disconnect();
    this.workspaceDoc.ydoc.off("update", this.handleYDocUpdate);
    this.awareness.off("change", this.handleAwarenessSanitize);
    this.awareness.off("update", this.handleAwarenessUpdate);
    this.awareness.destroy();
  }

  /** Immediately flushes any buffered local document updates over the WebSocket. */
  async flushNow(): Promise<void> {
    this.clearBatchTimer();
    const batch = this.pendingBatch;
    this.pendingBatch = [];

    if (
      batch.length > 0 &&
      this.effectiveRole === "editor" &&
      this.isWsOpen() &&
      this.status === "synced"
    ) {
      const merged = batch.length === 1 ? batch[0] : Y.mergeUpdates(batch);
      await this.enqueueSend(async () => {
        if (!this.isWsOpen() || this.status !== "synced") return;
        const encrypted = await encryptFrame(
          this.secrets.aesKeyBytes,
          this.secrets.workspaceId,
          "update",
          merged,
        );
        if (!this.isWsOpen() || this.status !== "synced") return;
        this.inFlightOutboxCounts.push(batch.length);
        this.ws!.send(encodeClientUpdate(encrypted));
      });
    }

    await this.idbWriteQueue;
  }

  private isWsOpen(): boolean {
    return this.ws !== null && this.ws.readyState === 1;
  }

  private enqueueIdbWrite(task: () => Promise<void>): void {
    this.idbWriteQueue = this.idbWriteQueue.then(task, task);
  }

  private enqueueClearWorkspace(): void {
    this.idbStateSyncScheduled = false;
    this.pendingIdbOutboxClear = 0;
    this.enqueueIdbWrite(() =>
      this.idbStore.clearWorkspace(this.secrets.workspaceId).catch(() => {}),
    );
  }

  private scheduleIdbStateSync(clearOutboxCount = 0): void {
    if (this.fatalNotFoundError || this.fatalTerminatedError) {
      return;
    }
    this.pendingIdbOutboxClear += clearOutboxCount;
    if (this.idbStateSyncScheduled) {
      return;
    }
    this.idbStateSyncScheduled = true;
    this.enqueueIdbWrite(async () => {
      this.idbStateSyncScheduled = false;
      const clearCount = this.pendingIdbOutboxClear;
      this.pendingIdbOutboxClear = 0;
      if (this.fatalNotFoundError || this.fatalTerminatedError) {
        return;
      }
      const syncedSeq = this.highestContiguousAppliedSeq;
      const fullState = Y.encodeStateAsUpdate(this.workspaceDoc.ydoc);
      await this.idbStore.markSynced(this.secrets.workspaceId, syncedSeq, clearCount, {
        aesKeyBytes: this.secrets.aesKeyBytes,
        fullState,
      });
    });
  }

  private handleWorkspaceTerminated(): void {
    this.fatalTerminatedError = true;
    this.setStatus("error");
    this.enqueueClearWorkspace();

    const waiter = this.terminateWaiter;
    this.terminateWaiter = null;
    if (waiter) {
      void this.idbWriteQueue.then(
        () => waiter.resolve(),
        () => waiter.resolve(),
      );
      return;
    }

    if (!this.terminatedEmitted) {
      this.terminatedEmitted = true;
      this.emit("terminated");
    }
  }

  private enqueueSend(task: () => Promise<void>): Promise<void> {
    const next = this.sendQueue.then(task, task);
    this.sendQueue = next;
    return next;
  }

  private handleYDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === REMOTE_ORIGIN) return;
    if (this.effectiveRole === "viewer") {
      // Viewers drop all outgoing mutations cleanly.
      return;
    }

    const copy = new Uint8Array(update);
    this.enqueueIdbWrite(() =>
      this.idbStore.appendOutbox(this.secrets.workspaceId, this.secrets.aesKeyBytes, copy),
    );

    if (this.isWsOpen() && this.status === "synced") {
      this.pendingBatch.push(copy);
      if (this.batchTimer === null) {
        this.batchTimer = setTimeout(() => {
          this.batchTimer = null;
          void this.flushNow();
        }, LIMITS.UPDATE_BATCH_MS);
      }
    }
  };

  private handleAwarenessUpdate = (
    changes: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    if (origin === REMOTE_ORIGIN) return;
    for (const id of changes.added) this.pendingAwarenessClients.add(id);
    for (const id of changes.updated) this.pendingAwarenessClients.add(id);
    for (const id of changes.removed) this.pendingAwarenessClients.add(id);

    if (this.pendingAwarenessClients.size === 0) return;
    if (this.awarenessTimer === null) {
      this.awarenessTimer = setTimeout(() => {
        this.awarenessTimer = null;
        void this.flushAwareness();
      }, LIMITS.AWARENESS_THROTTLE_MS);
    }
  };

  private async flushAwareness(): Promise<void> {
    if (this.pendingAwarenessClients.size === 0) return;
    const clients = Array.from(this.pendingAwarenessClients);
    this.pendingAwarenessClients.clear();

    if (!this.isWsOpen() || (this.status !== "synced" && this.status !== "syncing")) {
      return;
    }

    const rawAwareness = encodeAwarenessUpdate(this.awareness, clients);
    await this.enqueueSend(async () => {
      if (!this.isWsOpen()) return;
      const encrypted = await encryptFrame(
        this.secrets.aesKeyBytes,
        this.secrets.workspaceId,
        "awareness",
        rawAwareness,
      );
      if (!this.isWsOpen()) return;
      this.ws!.send(encodeAwarenessFrame(encrypted));
    });
  }

  private async processIncoming(data: unknown): Promise<void> {
    if (typeof data === "string") {
      if (data === "pong") return;
      const msg = JSON.parse(data) as ServerControlMessage;
      await this.handleControlMessage(msg);
      return;
    }

    let bytes: Uint8Array;
    if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
    } else if (typeof Blob !== "undefined" && data instanceof Blob) {
      bytes = new Uint8Array(await data.arrayBuffer());
    } else {
      return;
    }

    if (bytes.byteLength === 0) return;
    const opcode = bytes[0];

    if (opcode === Opcode.CHECKPOINT) {
      const { upToSeq, payload } = decodeCheckpointFrame(bytes);
      const plain = await decryptFrame(
        this.secrets.aesKeyBytes,
        this.secrets.workspaceId,
        "checkpoint",
        payload,
        {
          aadContext: `upToSeq:${upToSeq}`,
          maxOutputBytes: MAX_DECOMPRESSED_DOC_BYTES,
        },
      );
      Y.applyUpdate(this.workspaceDoc.ydoc, plain, REMOTE_ORIGIN);
      const shouldPersistCheckpoint = upToSeq >= this.serverCheckpointSeq;
      this.serverCheckpointSeq = Math.max(this.serverCheckpointSeq, upToSeq);
      if (upToSeq > this.highestContiguousAppliedSeq) {
        this.highestContiguousAppliedSeq = upToSeq;
        this.pruneAndAdvanceContiguous();
      }
      if (shouldPersistCheckpoint) {
        this.enqueueIdbWrite(() =>
          this.idbStore.saveCheckpoint(
            this.secrets.workspaceId,
            this.secrets.aesKeyBytes,
            upToSeq,
            plain,
          ),
        );
      }
      return;
    }

    if (opcode === Opcode.UPDATE) {
      const { seq, payload } = decodeServerUpdate(bytes);
      const plain = await decryptFrame(
        this.secrets.aesKeyBytes,
        this.secrets.workspaceId,
        "update",
        payload,
        {
          maxOutputBytes: MAX_DECOMPRESSED_DOC_BYTES,
        },
      );

      if (seq <= this.highestContiguousAppliedSeq) {
        return;
      }

      if (seq === this.highestContiguousAppliedSeq + 1) {
        Y.applyUpdate(this.workspaceDoc.ydoc, plain, REMOTE_ORIGIN);
        this.highestContiguousAppliedSeq = seq;
        this.pruneAndAdvanceContiguous();
        this.scheduleIdbStateSync(0);
      } else if (
        this.outOfOrderUpdates.size < MAX_OUT_OF_ORDER_UPDATES ||
        this.outOfOrderUpdates.has(seq)
      ) {
        // Buffer out-of-order updates (bounded) so compaction never includes an unapplied tail past a gap.
        this.outOfOrderUpdates.set(seq, plain);
      } else {
        this.emit("error", {
          code: "LIMIT_EXCEEDED",
          message: "Too many out-of-order updates buffered; resync recommended",
        });
      }
      return;
    }

    if (opcode === Opcode.AWARENESS) {
      const payload = decodeAwarenessFrame(bytes);
      const plain = await decryptFrame(
        this.secrets.aesKeyBytes,
        this.secrets.workspaceId,
        "awareness",
        payload,
        {
          maxOutputBytes: LIMITS.MAX_AWARENESS_DECOMPRESSED_BYTES,
        },
      );
      applyAwarenessUpdate(this.awareness, plain, REMOTE_ORIGIN);
    }
  }

  private pruneAndAdvanceContiguous(): void {
    while (true) {
      const next = this.highestContiguousAppliedSeq + 1;
      if (this.outOfOrderUpdates.has(next)) {
        const buffered = this.outOfOrderUpdates.get(next)!;
        this.outOfOrderUpdates.delete(next);
        Y.applyUpdate(this.workspaceDoc.ydoc, buffered, REMOTE_ORIGIN);
        this.highestContiguousAppliedSeq = next;
      } else if (this.ackedOwnSeqs.has(next)) {
        this.ackedOwnSeqs.delete(next);
        this.highestContiguousAppliedSeq = next;
      } else {
        break;
      }
    }

    for (const seq of this.outOfOrderUpdates.keys()) {
      if (seq <= this.highestContiguousAppliedSeq) {
        this.outOfOrderUpdates.delete(seq);
      }
    }
    for (const seq of this.ackedOwnSeqs) {
      if (seq <= this.highestContiguousAppliedSeq) {
        this.ackedOwnSeqs.delete(seq);
      }
    }
  }

  private async handleControlMessage(msg: ServerControlMessage): Promise<void> {
    switch (msg.type) {
      case "auth_ok": {
        this.reconnectAttempts = 0;
        const authoritativeRole: "editor" | "viewer" =
          msg.role === "editor" && Boolean(this.secrets.editToken) ? "editor" : "viewer";
        if (authoritativeRole !== this.effectiveRole) {
          this.effectiveRole = authoritativeRole;
          this.emit("role", authoritativeRole);
        }
        this.serverCheckpointSeq = msg.checkpointSeq;
        this.storageStats = {
          checkpointBytes: msg.checkpointBytes,
          deltaBytes: msg.deltaBytes,
          snapshotBytes: msg.snapshotBytes,
        };
        this.setStatus("syncing");
        this.emit("storage", this.getStorageStats());
        this.emit("peers", msg.peerCount);
        break;
      }

      case "sync_complete": {
        this.setStatus("synced");
        await this.flushOfflineOutboxOnSync(msg.lastSeq);
        if (
          this.effectiveRole === "editor" &&
          this.storageStats.deltaBytes >= LIMITS.COMPACT_DELTA_BYTES
        ) {
          this.scheduleCompaction();
        }
        this.resolveConnect();
        break;
      }

      case "update_ack": {
        const flushedCount = this.inFlightOutboxCounts.shift() ?? 0;
        if (msg.seq === this.highestContiguousAppliedSeq + 1) {
          this.highestContiguousAppliedSeq = msg.seq;
          this.pruneAndAdvanceContiguous();
        } else if (msg.seq > this.highestContiguousAppliedSeq + 1) {
          this.ackedOwnSeqs.add(msg.seq);
        }

        this.scheduleIdbStateSync(flushedCount);

        this.storageStats = {
          ...this.storageStats,
          deltaBytes: msg.deltaBytes,
          checkpointBytes: msg.checkpointBytes,
        };
        this.emit("storage", this.getStorageStats());

        if (
          this.effectiveRole === "editor" &&
          (msg.deltaCount >= LIMITS.COMPACT_DELTA_COUNT ||
            msg.deltaBytes >= LIMITS.COMPACT_DELTA_BYTES)
        ) {
          this.scheduleCompaction();
        }
        break;
      }

      case "compact_ack": {
        this.compactionInFlight = false;
        this.serverCheckpointSeq = Math.max(this.serverCheckpointSeq, msg.checkpointSeq);
        this.storageStats = {
          ...this.storageStats,
          checkpointBytes: msg.checkpointBytes,
          deltaBytes: msg.deltaBytes,
        };
        this.emit("storage", this.getStorageStats());
        break;
      }

      case "snapshot_saved": {
        this.storageStats = {
          ...this.storageStats,
          snapshotBytes: msg.snapshotBytes,
        };
        this.emit("storage", this.getStorageStats());
        const waiter = this.snapshotCreateWaiters.get(msg.id);
        if (waiter) {
          this.snapshotCreateWaiters.delete(msg.id);
          waiter.resolve();
        }
        break;
      }

      case "snapshot_changed": {
        const waiter = this.snapshotDeleteWaiters.shift();
        waiter?.resolve();
        this.emit("snapshots-changed");
        break;
      }

      case "snapshot_list_res": {
        const waiter = this.snapshotListWaiters.shift();
        if (!waiter) break;
        try {
          const summaries = await this.decryptSnapshotList(msg.items);
          waiter.resolve(summaries);
        } catch (err) {
          waiter.reject(err instanceof Error ? err : new Error(String(err)));
        }
        break;
      }

      case "snapshot_get_res": {
        const waiter = this.snapshotGetWaiters.get(msg.id);
        if (!waiter) break;
        this.snapshotGetWaiters.delete(msg.id);
        try {
          const plainBody = await decryptFrame(
            this.secrets.aesKeyBytes,
            this.secrets.workspaceId,
            "snapshot",
            base64ToBytes(msg.bodyBase64),
            {
              aadContext: `body:${msg.id}`,
              maxOutputBytes: MAX_DECOMPRESSED_DOC_BYTES,
            },
          );
          const payload = JSON.parse(textDecoder.decode(plainBody)) as SnapshotPayload;
          if (!payload || payload.id !== msg.id) {
            throw new Error("Snapshot payload ID mismatch");
          }
          waiter.resolve(payload);
        } catch (err) {
          waiter.reject(err instanceof Error ? err : new Error(String(err)));
        }
        break;
      }

      case "workspace_terminated": {
        this.handleWorkspaceTerminated();
        break;
      }

      case "error": {
        const message = msg.message ?? msg.code;
        if (msg.code === "UNAUTHORIZED") {
          this.fatalAuthError = true;
          this.setStatus("error");
        } else if (msg.code === "NOT_FOUND" && this.status === "connecting") {
          this.fatalNotFoundError = true;
          this.setStatus("error");
          this.enqueueClearWorkspace();
        }
        this.emit("error", { code: msg.code, message });
        this.compactionInFlight = false;
        if (this.terminateWaiter) {
          const waiter = this.terminateWaiter;
          this.terminateWaiter = null;
          waiter.reject(new Error(message));
        } else {
          this.rejectOldestSnapshotRpc(new Error(message));
        }
        break;
      }
    }
  }

  private async flushOfflineOutboxOnSync(serverLastSeq: number): Promise<void> {
    if (this.effectiveRole !== "editor" || !this.isWsOpen() || this.status !== "synced") {
      return;
    }

    await this.idbWriteQueue;
    const record = await this.idbStore.load(this.secrets.workspaceId, this.secrets.aesKeyBytes);

    // Scratchpad promotion: if local Y.Doc already has state before connecting to an empty DO,
    // upload full state (which also includes any edits made while connecting/syncing).
    if (
      serverLastSeq === 0 &&
      record.lastSyncedSeq === 0 &&
      record.checkpoint === null &&
      this.workspaceDoc.ydoc.store.clients.size > 0
    ) {
      const fullState = Y.encodeStateAsUpdate(this.workspaceDoc.ydoc);
      const outboxCount = record.outbox.length;
      await this.enqueueSend(async () => {
        if (!this.isWsOpen() || this.status !== "synced") return;
        const encrypted = await encryptFrame(
          this.secrets.aesKeyBytes,
          this.secrets.workspaceId,
          "update",
          fullState,
        );
        if (!this.isWsOpen() || this.status !== "synced") return;
        this.inFlightOutboxCounts.push(outboxCount);
        this.ws!.send(encodeClientUpdate(encrypted));
      });
      return;
    }

    if (record.outbox.length > 0) {
      const merged = record.outbox.length === 1 ? record.outbox[0] : Y.mergeUpdates(record.outbox);
      const count = record.outbox.length;
      await this.enqueueSend(async () => {
        if (!this.isWsOpen() || this.status !== "synced") return;
        const encrypted = await encryptFrame(
          this.secrets.aesKeyBytes,
          this.secrets.workspaceId,
          "update",
          merged,
        );
        if (!this.isWsOpen() || this.status !== "synced") return;
        this.inFlightOutboxCounts.push(count);
        this.ws!.send(encodeClientUpdate(encrypted));
      });
    }
  }

  private scheduleCompaction(): void {
    if (this.effectiveRole !== "editor") return;
    if (this.compactionTimer !== null || this.compactionInFlight) return;

    const jitterMs = Math.floor(this.random() * (COMPACT_JITTER_MAX_MS + 1));
    this.compactionTimer = setTimeout(() => {
      this.compactionTimer = null;
      void this.runCompaction();
    }, jitterMs);
  }

  private async runCompaction(): Promise<void> {
    if (this.effectiveRole !== "editor" || !this.isWsOpen() || this.status !== "synced") {
      return;
    }

    const upToSeq = this.highestContiguousAppliedSeq;
    if (upToSeq <= this.serverCheckpointSeq) {
      return;
    }

    this.compactionInFlight = true;
    try {
      const fullState = Y.encodeStateAsUpdate(this.workspaceDoc.ydoc);
      const encrypted = await encryptFrame(
        this.secrets.aesKeyBytes,
        this.secrets.workspaceId,
        "checkpoint",
        fullState,
        { aadContext: `upToSeq:${upToSeq}` },
      );
      if (!this.isWsOpen() || this.status !== "synced") {
        this.compactionInFlight = false;
        return;
      }
      this.ws!.send(encodeCheckpointFrame(upToSeq, encrypted));
      this.enqueueIdbWrite(() =>
        this.idbStore.saveCheckpoint(
          this.secrets.workspaceId,
          this.secrets.aesKeyBytes,
          upToSeq,
          fullState,
        ),
      );
    } catch (err) {
      this.compactionInFlight = false;
      this.emit("error", { message: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Creates and uploads an encrypted Snapshot (Editors only). */
  async createSnapshot(label: string, authorName: string): Promise<void> {
    if (this.effectiveRole !== "editor") {
      throw new Error("Viewers cannot create snapshots (read-only)");
    }
    this.assertConnectedForRpc();

    const payload = this.workspaceDoc.exportSnapshot(label, authorName);
    const metaBytes = textEncoder.encode(
      JSON.stringify({
        id: payload.id,
        label: payload.label,
        authorName: payload.authorName,
        createdAt: payload.createdAt,
      }),
    );
    const bodyBytes = textEncoder.encode(JSON.stringify(payload));

    const [encMeta, encBody] = await Promise.all([
      encryptFrame(this.secrets.aesKeyBytes, this.secrets.workspaceId, "snapshot", metaBytes, {
        aadContext: `meta:${payload.id}`,
      }),
      encryptFrame(this.secrets.aesKeyBytes, this.secrets.workspaceId, "snapshot", bodyBytes, {
        aadContext: `body:${payload.id}`,
      }),
    ]);

    this.assertConnectedForRpc();
    const frame = encodeSnapshotCreateFrame(payload.id, encMeta, encBody);

    return new Promise<void>((resolve, reject) => {
      this.snapshotCreateWaiters.set(payload.id, { resolve, reject });
      this.ws!.send(frame);
    });
  }

  /** Lists encrypted Snapshots on the server and decrypts their metadata. */
  async listSnapshots(): Promise<SnapshotSummary[]> {
    this.assertConnectedForRpc();
    return new Promise<SnapshotSummary[]>((resolve, reject) => {
      this.snapshotListWaiters.push({ resolve, reject });
      const msg: ClientControlMessage = { type: "snapshot_list" };
      this.ws!.send(JSON.stringify(msg));
    });
  }

  /** Fetches and decrypts a full Snapshot payload by ID. */
  async loadSnapshot(id: string): Promise<SnapshotPayload> {
    this.assertConnectedForRpc();
    return new Promise<SnapshotPayload>((resolve, reject) => {
      this.snapshotGetWaiters.set(id, { resolve, reject });
      const msg: ClientControlMessage = { type: "snapshot_get", id };
      this.ws!.send(JSON.stringify(msg));
    });
  }

  /** Permanently terminates the live Workspace on the server (Editors only). */
  async terminateWorkspace(): Promise<void> {
    if (this.effectiveRole !== "editor") {
      throw new Error("Viewers cannot terminate workspace (read-only)");
    }
    this.assertConnectedForRpc();
    if (this.terminateWaiter) {
      throw new Error("Workspace termination is already in progress");
    }
    return new Promise<void>((resolve, reject) => {
      this.terminateWaiter = { resolve, reject };
      const msg: ClientControlMessage = { type: "workspace_terminate" };
      this.ws!.send(JSON.stringify(msg));
    });
  }

  /** Deletes a Snapshot by ID (Editors only). */
  async deleteSnapshot(id: string): Promise<void> {
    if (this.effectiveRole !== "editor") {
      throw new Error("Viewers cannot delete snapshots (read-only)");
    }
    this.assertConnectedForRpc();
    return new Promise<void>((resolve, reject) => {
      this.snapshotDeleteWaiters.push({ resolve, reject });
      const msg: ClientControlMessage = { type: "snapshot_delete", id };
      this.ws!.send(JSON.stringify(msg));
    });
  }

  private async decryptSnapshotList(items: SnapshotListItem[]): Promise<SnapshotSummary[]> {
    const out: SnapshotSummary[] = [];
    for (const item of items) {
      const plainMeta = await decryptFrame(
        this.secrets.aesKeyBytes,
        this.secrets.workspaceId,
        "snapshot",
        base64ToBytes(item.metaBase64),
        {
          aadContext: `meta:${item.id}`,
          maxOutputBytes: MAX_DECOMPRESSED_SNAPSHOT_META_BYTES,
        },
      );
      const parsed = JSON.parse(textDecoder.decode(plainMeta)) as {
        id?: string;
        label?: string;
        authorName?: string;
        createdAt?: number;
      };
      if (parsed.id !== item.id) {
        throw new Error("Snapshot metadata ID mismatch");
      }
      out.push({
        id: item.id,
        label: parsed.label ?? "Snapshot",
        authorName: parsed.authorName ?? "Collaborator",
        createdAt: parsed.createdAt ?? item.createdAt,
        sizeBytes: item.sizeBytes,
      });
    }
    return out;
  }

  private assertConnectedForRpc(): void {
    if (!this.isWsOpen() || this.status !== "synced") {
      throw new Error("Workspace is not connected");
    }
  }

  private rejectOldestSnapshotRpc(err: Error): void {
    const firstCreate = this.snapshotCreateWaiters.entries().next();
    if (!firstCreate.done) {
      const [id, waiter] = firstCreate.value;
      this.snapshotCreateWaiters.delete(id);
      waiter.reject(err);
      return;
    }
    if (this.snapshotDeleteWaiters.length > 0) {
      this.snapshotDeleteWaiters.shift()!.reject(err);
      return;
    }
    if (this.snapshotListWaiters.length > 0) {
      this.snapshotListWaiters.shift()!.reject(err);
      return;
    }
    const firstGet = this.snapshotGetWaiters.entries().next();
    if (!firstGet.done) {
      const [id, waiter] = firstGet.value;
      this.snapshotGetWaiters.delete(id);
      waiter.reject(err);
    }
  }

  private rejectAllPendingRpcs(err: Error): void {
    for (const waiter of this.snapshotCreateWaiters.values()) waiter.reject(err);
    this.snapshotCreateWaiters.clear();
    for (const waiter of this.snapshotListWaiters) waiter.reject(err);
    this.snapshotListWaiters = [];
    for (const waiter of this.snapshotGetWaiters.values()) waiter.reject(err);
    this.snapshotGetWaiters.clear();
    for (const waiter of this.snapshotDeleteWaiters) waiter.reject(err);
    this.snapshotDeleteWaiters = [];
    if (this.terminateWaiter) {
      const waiter = this.terminateWaiter;
      this.terminateWaiter = null;
      waiter.reject(err);
    }
  }

  private startKeepalive(ws: WebSocket): void {
    this.stopKeepalive();
    this.keepaliveTimer = setInterval(() => {
      if (this.ws === ws && ws.readyState === 1) {
        ws.send("ping");
      }
    }, KEEPALIVE_INTERVAL_MS);
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private clearBatchTimer(): void {
    if (this.batchTimer !== null) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
  }

  private clearAwarenessTimer(): void {
    if (this.awarenessTimer !== null) {
      clearTimeout(this.awarenessTimer);
      this.awarenessTimer = null;
    }
  }

  private clearCompactionTimer(): void {
    if (this.compactionTimer !== null) {
      clearTimeout(this.compactionTimer);
      this.compactionTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (
      this.manuallyDisconnected ||
      this.fatalAuthError ||
      this.fatalNotFoundError ||
      this.fatalTerminatedError ||
      this.reconnectTimer !== null
    ) {
      return;
    }
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manuallyDisconnected) {
        void this.connect().catch(() => {
          // Reconnect errors trigger onclose/reconnect backoff automatically.
        });
      }
    }, delay);
  }

  private handleVisibilityChange = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      void this.flushNow();
    }
  };

  private handlePageHide = (): void => {
    void this.flushNow();
  };

  private attachLifecycleListeners(): void {
    if (this.listenersAttached) return;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", this.handlePageHide);
    }
    this.listenersAttached = true;
  }

  private detachLifecycleListeners(): void {
    if (!this.listenersAttached) return;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", this.handlePageHide);
    }
    this.listenersAttached = false;
  }
}
