import { decryptFrame, encryptFrame } from "../crypto/e2ee";

const DB_NAME = "collab-ws-e2ee-v1";
const DB_VERSION = 1;
const STORE_NAME = "workspaces";
const MAX_IDB_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

interface StoredWorkspaceRecord {
  workspaceId: string;
  lastSyncedSeq: number;
  checkpointSeq?: number;
  encryptedCheckpoint: Uint8Array | null;
  encryptedOutbox: Uint8Array[];
  updatedAt: number;
}

export interface LocalWorkspaceRecord {
  lastSyncedSeq: number;
  checkpointSeq: number;
  checkpoint: Uint8Array | null;
  outbox: Uint8Array[];
  updatedAt: number;
}

function toUint8Array(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return copy;
  }
  throw new Error("Expected binary buffer in IndexedDB record");
}

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/**
 * AES-256-GCM encrypted IndexedDB persistence layer for offline Yjs checkpoints
 * and outbox updates. Plaintext document bytes are never written to IndexedDB.
 */
export class EncryptedIdbStore {
  private readonly dbName: string;
  private db: IDBDatabase | null = null;
  private openPromise: Promise<IDBDatabase> | null = null;
  private writeChains = new Map<string, Promise<void>>();

  constructor(dbName: string = DB_NAME) {
    this.dbName = dbName;
  }

  /** Opens the encrypted IndexedDB database (idempotent). */
  async open(): Promise<void> {
    await this.ensureDb();
  }

  /** Closes the underlying IndexedDB connection if open. */
  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.openPromise = null;
  }

  private async ensureDb(): Promise<IDBDatabase> {
    if (this.db) return this.db;
    if (this.openPromise) return this.openPromise;

    this.openPromise = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB is not available in this environment"));
        return;
      }
      const req = indexedDB.open(this.dbName, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "workspaceId" });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          if (this.db === db) {
            this.db = null;
            this.openPromise = null;
          }
        };
        this.db = db;
        resolve(db);
      };
      req.onerror = () => {
        this.openPromise = null;
        reject(req.error ?? new Error("Failed to open IndexedDB"));
      };
    });

    return this.openPromise;
  }

  private serializeWrite(workspaceId: string, task: () => Promise<void>): Promise<void> {
    const prev = this.writeChains.get(workspaceId) ?? Promise.resolve();
    const next = prev.then(task, task);
    const cleanup = next.then(
      () => {
        if (this.writeChains.get(workspaceId) === cleanup) {
          this.writeChains.delete(workspaceId);
        }
      },
      () => {
        if (this.writeChains.get(workspaceId) === cleanup) {
          this.writeChains.delete(workspaceId);
        }
      },
    );
    this.writeChains.set(workspaceId, cleanup);
    return next;
  }

  private async getRawRecord(
    db: IDBDatabase,
    workspaceId: string,
  ): Promise<StoredWorkspaceRecord | null> {
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const raw = (await requestToPromise(store.get(workspaceId))) as
      StoredWorkspaceRecord | undefined;
    await txDone(tx);
    return raw ?? null;
  }

  /** Loads and decrypts the cached checkpoint and outbox updates for a Workspace. */
  async load(workspaceId: string, aesKeyBytes: Uint8Array): Promise<LocalWorkspaceRecord> {
    const db = await this.ensureDb();
    const raw = await this.getRawRecord(db, workspaceId);
    if (!raw) {
      return {
        lastSyncedSeq: 0,
        checkpointSeq: 0,
        checkpoint: null,
        outbox: [],
        updatedAt: 0,
      };
    }

    // Decrypt outside the IDB transaction since crypto.subtle awaits yield microtasks.
    const checkpoint = raw.encryptedCheckpoint
      ? await decryptFrame(
          aesKeyBytes,
          workspaceId,
          "checkpoint",
          toUint8Array(raw.encryptedCheckpoint),
          {
            maxOutputBytes: MAX_IDB_DECOMPRESSED_BYTES,
          },
        )
      : null;

    const outbox: Uint8Array[] = [];
    for (const encItem of raw.encryptedOutbox ?? []) {
      const dec = await decryptFrame(aesKeyBytes, workspaceId, "update", toUint8Array(encItem), {
        maxOutputBytes: MAX_IDB_DECOMPRESSED_BYTES,
      });
      outbox.push(dec);
    }

    return {
      lastSyncedSeq: raw.lastSyncedSeq ?? 0,
      checkpointSeq: raw.encryptedCheckpoint ? (raw.checkpointSeq ?? 0) : 0,
      checkpoint,
      outbox,
      updatedAt: raw.updatedAt ?? 0,
    };
  }

  /** Encrypts and persists a Compaction Checkpoint / full Y.Doc state snapshot. */
  async saveCheckpoint(
    workspaceId: string,
    aesKeyBytes: Uint8Array,
    seq: number,
    fullState: Uint8Array,
  ): Promise<void> {
    return this.serializeWrite(workspaceId, async () => {
      const encryptedCheckpoint = await encryptFrame(
        aesKeyBytes,
        workspaceId,
        "checkpoint",
        fullState,
      );
      const db = await this.ensureDb();
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const existing = (await requestToPromise(store.get(workspaceId))) as
        StoredWorkspaceRecord | undefined;

      const updated: StoredWorkspaceRecord = {
        workspaceId,
        lastSyncedSeq: Math.max(existing?.lastSyncedSeq ?? 0, seq),
        checkpointSeq: Math.max(existing?.checkpointSeq ?? 0, seq),
        encryptedCheckpoint,
        encryptedOutbox: existing?.encryptedOutbox ?? [],
        updatedAt: Date.now(),
      };
      store.put(updated);
      await txDone(tx);
    });
  }

  /** Encrypts and appends a local Yjs delta update to the offline outbox. */
  async appendOutbox(
    workspaceId: string,
    aesKeyBytes: Uint8Array,
    update: Uint8Array,
  ): Promise<void> {
    return this.serializeWrite(workspaceId, async () => {
      const encryptedUpdate = await encryptFrame(aesKeyBytes, workspaceId, "update", update);
      const db = await this.ensureDb();
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const existing = (await requestToPromise(store.get(workspaceId))) as
        StoredWorkspaceRecord | undefined;

      const updated: StoredWorkspaceRecord = {
        workspaceId,
        lastSyncedSeq: existing?.lastSyncedSeq ?? 0,
        checkpointSeq: existing?.checkpointSeq ?? 0,
        encryptedCheckpoint: existing?.encryptedCheckpoint ?? null,
        encryptedOutbox: [...(existing?.encryptedOutbox ?? []), encryptedUpdate],
        updatedAt: Date.now(),
      };
      store.put(updated);
      await txDone(tx);
    });
  }

  /**
   * Advances lastSyncedSeq and clears flushed entries from the outbox.
   * When clearOutboxCount is omitted, all currently queued outbox entries are cleared.
   * When checkpoint is provided, encrypts and persists the full Y.Doc state alongside
   * checkpointSeq so reloads can hydrate without re-fetching older deltas.
   */
  async markSynced(
    workspaceId: string,
    seq: number,
    clearOutboxCount?: number,
    checkpoint?: { aesKeyBytes: Uint8Array; fullState: Uint8Array },
  ): Promise<void> {
    return this.serializeWrite(workspaceId, async () => {
      const encryptedCheckpoint = checkpoint
        ? await encryptFrame(
            checkpoint.aesKeyBytes,
            workspaceId,
            "checkpoint",
            checkpoint.fullState,
          )
        : undefined;
      const db = await this.ensureDb();
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const existing = (await requestToPromise(store.get(workspaceId))) as
        StoredWorkspaceRecord | undefined;

      const existingOutbox = existing?.encryptedOutbox ?? [];
      const remainingOutbox =
        clearOutboxCount === undefined ? [] : existingOutbox.slice(Math.max(0, clearOutboxCount));

      const updated: StoredWorkspaceRecord = {
        workspaceId,
        lastSyncedSeq: Math.max(existing?.lastSyncedSeq ?? 0, seq),
        checkpointSeq: encryptedCheckpoint
          ? Math.max(existing?.checkpointSeq ?? 0, seq)
          : (existing?.checkpointSeq ?? 0),
        encryptedCheckpoint: encryptedCheckpoint ?? existing?.encryptedCheckpoint ?? null,
        encryptedOutbox: remainingOutbox,
        updatedAt: Date.now(),
      };
      store.put(updated);
      await txDone(tx);
    });
  }

  /** Deletes the cached record for a Workspace from IndexedDB. */
  async clearWorkspace(workspaceId: string): Promise<void> {
    return this.serializeWrite(workspaceId, async () => {
      const db = await this.ensureDb();
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      store.delete(workspaceId);
      await txDone(tx);
    });
  }
}
