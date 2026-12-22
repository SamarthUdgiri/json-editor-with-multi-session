import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import { generateWorkspaceSecrets } from "../../src/crypto/e2ee";
import { EncryptedIdbStore } from "../../src/storage/encrypted-idb";

const DB_NAME = "collab-ws-e2ee-v1";
const STORE_NAME = "workspaces";

function readRawRecord(workspaceId: string): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const getReq = store.get(workspaceId);
      getReq.onerror = () => {
        db.close();
        reject(getReq.error);
      };
      getReq.onsuccess = () => {
        const result = getReq.result as Record<string, unknown> | undefined;
        db.close();
        resolve(result);
      };
    };
  });
}

function containsAsciiBytes(haystack: Uint8Array, needle: string): boolean {
  const needleBytes = new TextEncoder().encode(needle);
  if (needleBytes.length === 0 || haystack.length < needleBytes.length) return false;
  outer: for (let i = 0; i <= haystack.length - needleBytes.length; i++) {
    for (let j = 0; j < needleBytes.length; j++) {
      if (haystack[i + j] !== needleBytes[j]) continue outer;
    }
    return true;
  }
  return false;
}

describe("EncryptedIdbStore", () => {
  const stores: EncryptedIdbStore[] = [];

  afterEach(async () => {
    for (const s of stores) {
      s.close();
    }
    stores.length = 0;
  });

  it("returns empty defaults for an unknown workspace", async () => {
    const store = new EncryptedIdbStore();
    stores.push(store);
    await store.open();
    const secrets = await generateWorkspaceSecrets();

    const record = await store.load(secrets.workspaceId, secrets.aesKeyBytes);
    expect(record).toEqual({
      lastSyncedSeq: 0,
      checkpointSeq: 0,
      checkpoint: null,
      outbox: [],
      updatedAt: 0,
    });
  });

  it("encrypts checkpoint and outbox with zero plaintext on disk and roundtrips via load()", async () => {
    const store = new EncryptedIdbStore();
    stores.push(store);
    await store.open();
    const secrets = await generateWorkspaceSecrets();

    const checkpointPlain = Uint8Array.from(
      new TextEncoder().encode("SECRET_CHECKPOINT_DOCUMENT_PAYLOAD_12345"),
    );
    const outbox1Plain = Uint8Array.from(new TextEncoder().encode("SECRET_OUTBOX_EDIT_ALPHA"));
    const outbox2Plain = Uint8Array.from(new TextEncoder().encode("SECRET_OUTBOX_EDIT_BETA"));

    await store.saveCheckpoint(secrets.workspaceId, secrets.aesKeyBytes, 12, checkpointPlain);
    await store.appendOutbox(secrets.workspaceId, secrets.aesKeyBytes, outbox1Plain);
    await store.appendOutbox(secrets.workspaceId, secrets.aesKeyBytes, outbox2Plain);

    // Inspect raw IndexedDB record directly to confirm zero plaintext leakage
    const raw = await readRawRecord(secrets.workspaceId);
    expect(raw).toBeDefined();
    expect(raw!.lastSyncedSeq).toBe(12);
    const rawCheckpointView = raw!.encryptedCheckpoint as ArrayBufferView;
    const rawOutboxViews = raw!.encryptedOutbox as ArrayBufferView[];
    expect(ArrayBuffer.isView(rawCheckpointView)).toBe(true);
    const rawCheckpoint = new Uint8Array(
      rawCheckpointView.buffer,
      rawCheckpointView.byteOffset,
      rawCheckpointView.byteLength,
    );
    expect(rawOutboxViews).toHaveLength(2);
    const rawOutbox = rawOutboxViews.map(
      (v) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength),
    );
    expect(containsAsciiBytes(rawCheckpoint, "SECRET_CHECKPOINT")).toBe(false);
    expect(containsAsciiBytes(rawOutbox[0], "SECRET_OUTBOX_EDIT_ALPHA")).toBe(false);
    expect(containsAsciiBytes(rawOutbox[1], "SECRET_OUTBOX_EDIT_BETA")).toBe(false);

    // Reload and verify decrypted values
    const loaded = await store.load(secrets.workspaceId, secrets.aesKeyBytes);
    expect(loaded.lastSyncedSeq).toBe(12);
    expect(loaded.checkpointSeq).toBe(12);
    expect(loaded.checkpoint).toEqual(checkpointPlain);
    expect(loaded.outbox).toEqual([outbox1Plain, outbox2Plain]);
    expect(loaded.updatedAt).toBeGreaterThan(0);

    // Wrong key must reject decryption
    const wrongSecrets = await generateWorkspaceSecrets();
    await expect(store.load(secrets.workspaceId, wrongSecrets.aesKeyBytes)).rejects.toThrow();
  });

  it("updates lastSyncedSeq and clears outbox via markSynced and clearWorkspace", async () => {
    const store = new EncryptedIdbStore();
    stores.push(store);
    await store.open();
    const secrets = await generateWorkspaceSecrets();

    const u1 = Uint8Array.from(new TextEncoder().encode("edit-1"));
    const u2 = Uint8Array.from(new TextEncoder().encode("edit-2"));
    const u3 = Uint8Array.from(new TextEncoder().encode("edit-3"));

    await store.appendOutbox(secrets.workspaceId, secrets.aesKeyBytes, u1);
    await store.appendOutbox(secrets.workspaceId, secrets.aesKeyBytes, u2);
    await store.appendOutbox(secrets.workspaceId, secrets.aesKeyBytes, u3);

    // Partial flush of first 2 outbox entries
    await store.markSynced(secrets.workspaceId, 5, 2);
    let loaded = await store.load(secrets.workspaceId, secrets.aesKeyBytes);
    expect(loaded.lastSyncedSeq).toBe(5);
    expect(loaded.outbox).toEqual([u3]);

    // Full flush
    await store.markSynced(secrets.workspaceId, 8);
    loaded = await store.load(secrets.workspaceId, secrets.aesKeyBytes);
    expect(loaded.lastSyncedSeq).toBe(8);
    expect(loaded.outbox).toEqual([]);

    // Clear workspace
    await store.clearWorkspace(secrets.workspaceId);
    loaded = await store.load(secrets.workspaceId, secrets.aesKeyBytes);
    expect(loaded).toEqual({
      lastSyncedSeq: 0,
      checkpointSeq: 0,
      checkpoint: null,
      outbox: [],
      updatedAt: 0,
    });
  });

  it("persists encrypted checkpoint and checkpointSeq when markSynced receives checkpoint state", async () => {
    const store = new EncryptedIdbStore();
    stores.push(store);
    await store.open();
    const secrets = await generateWorkspaceSecrets();

    const u1 = Uint8Array.from(new TextEncoder().encode("edit-1"));
    const cp1 = Uint8Array.from(new TextEncoder().encode("FULL_STATE_AT_SEQ_4"));

    await store.appendOutbox(secrets.workspaceId, secrets.aesKeyBytes, u1);

    // Calling markSynced without checkpoint must NOT advance checkpointSeq
    await store.markSynced(secrets.workspaceId, 2, 0);
    let loaded = await store.load(secrets.workspaceId, secrets.aesKeyBytes);
    expect(loaded.lastSyncedSeq).toBe(2);
    expect(loaded.checkpointSeq).toBe(0);
    expect(loaded.checkpoint).toBeNull();

    // Calling markSynced WITH checkpoint persists encrypted bytes and advances checkpointSeq
    await store.markSynced(secrets.workspaceId, 4, 1, {
      aesKeyBytes: secrets.aesKeyBytes,
      fullState: cp1,
    });
    const raw = await readRawRecord(secrets.workspaceId);
    const rawCheckpointView = raw!.encryptedCheckpoint as ArrayBufferView;
    const rawCheckpoint = new Uint8Array(
      rawCheckpointView.buffer,
      rawCheckpointView.byteOffset,
      rawCheckpointView.byteLength,
    );
    expect(containsAsciiBytes(rawCheckpoint, "FULL_STATE_AT_SEQ_4")).toBe(false);

    loaded = await store.load(secrets.workspaceId, secrets.aesKeyBytes);
    expect(loaded.lastSyncedSeq).toBe(4);
    expect(loaded.checkpointSeq).toBe(4);
    expect(loaded.checkpoint).toEqual(cp1);
    expect(loaded.outbox).toEqual([]);
  });
});
