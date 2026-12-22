import { DurableObject } from "cloudflare:workers";
import {
  LIMITS,
  Opcode,
  SHA256_HEX_REGEX,
  decodeAwarenessFrame,
  decodeCheckpointFrame,
  decodeClientUpdate,
  decodeSnapshotCreateFrame,
  encodeCheckpointFrame,
  encodeServerUpdate,
  type ClientControlMessage,
  type ServerControlMessage,
  type SnapshotListItem,
  type WsErrorCode,
} from "@collab-ws/shared";

export type WorkerEnv = Omit<Env, "TURNSTILE_HOSTNAMES"> & {
  TURNSTILE_SECRET_KEY?: string;
  TURNSTILE_SECRET?: string;
  TURNSTILE_HOSTNAMES?: string;
  TURNSTILE_HOSTNAME?: string;
  ALLOW_UNAUTH_CREATE?: string;
};

const AWARENESS_RATE_WINDOW_MS = 1000;
const AWARENESS_RATE_MAX_FRAMES = 20;
const MAX_AUTH_TOKEN_LENGTH = 256;

interface SocketAttachment {
  authenticated: boolean;
  role: "editor" | "viewer" | null;
  clientId: string | null;
  wsPrefix?: string;
}

type WorkspaceMetaRow = {
  id: number;
  read_token_hash: string;
  edit_token_hash: string;
  created_at: number;
  last_active_at: number;
  last_seq: number;
  checkpoint_seq: number;
  checkpoint_bytes: number;
  delta_bytes: number;
  snapshot_bytes: number;
};

type CheckpointRow = {
  up_to_seq: number;
  payload: ArrayBuffer;
};

type UpdateRow = {
  seq: number;
  payload: ArrayBuffer;
};

type SnapshotSummaryRow = {
  id: string;
  meta_payload: ArrayBuffer;
  size_bytes: number;
  created_at: number;
};

type SnapshotFullRow = {
  id: string;
  meta_payload: ArrayBuffer;
  body_payload: ArrayBuffer;
};

const textEncoder = new TextEncoder();
const WS_PATH_REGEX = /^\/api\/workspaces\/([A-Za-z0-9_-]{22})\/ws$/;

function toUint8Array(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError("Expected binary BLOB value");
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.byteLength; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

type CloudflareSubtleCrypto = SubtleCrypto & {
  timingSafeEqual(a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView): boolean;
};

async function verifyTokenHash(token: string, expectedHexHash: string): Promise<boolean> {
  if (!SHA256_HEX_REGEX.test(expectedHexHash)) {
    return false;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", textEncoder.encode(token)));
  const expected = hexToBytes(expectedHexHash);
  if (digest.byteLength !== expected.byteLength) {
    return false;
  }
  return (crypto.subtle as CloudflareSubtleCrypto).timingSafeEqual(digest, expected);
}

/**
 * Single SQLite-backed Durable Object per collaborative Workspace.
 * Enforces constant-time capability auth, Editor/Viewer roles, encrypted log relay,
 * client-driven compaction checkpoints, encrypted snapshots, and 30-day inactivity expiry.
 */
export class WorkspaceDO extends DurableObject<WorkerEnv> {
  private wsPrefix = "unknown";
  private readonly awarenessRateWindows = new Map<
    WebSocket,
    { windowStart: number; count: number }
  >();

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private initSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS workspace_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        read_token_hash TEXT NOT NULL,
        edit_token_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        checkpoint_seq INTEGER NOT NULL DEFAULT 0,
        checkpoint_bytes INTEGER NOT NULL DEFAULT 0,
        delta_bytes INTEGER NOT NULL DEFAULT 0,
        snapshot_bytes INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS checkpoint (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        up_to_seq INTEGER NOT NULL,
        payload BLOB NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS updates (
        seq INTEGER PRIMARY KEY,
        payload BLOB NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT PRIMARY KEY,
        meta_payload BLOB NOT NULL,
        body_payload BLOB NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  private logEvent(
    event: string,
    details: {
      workspacePrefix?: string;
      role?: "editor" | "viewer" | null;
      bytes?: number;
      code?: WsErrorCode;
      peerCount?: number;
    } = {},
  ): void {
    console.log(
      JSON.stringify({
        workspacePrefix: (details.workspacePrefix ?? this.wsPrefix).slice(0, 6),
        event,
        ...(details.role !== undefined ? { role: details.role } : {}),
        ...(details.bytes !== undefined ? { bytes: details.bytes } : {}),
        ...(details.code !== undefined ? { code: details.code } : {}),
        ...(details.peerCount !== undefined ? { peerCount: details.peerCount } : {}),
      }),
    );
  }

  private getMeta(): WorkspaceMetaRow | null {
    const tableExists = this.ctx.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_meta'",
      )
      .toArray();
    if (tableExists.length === 0) {
      return null;
    }
    const rows = this.ctx.storage.sql
      .exec<WorkspaceMetaRow>("SELECT * FROM workspace_meta WHERE id = 1")
      .toArray();
    return rows.length > 0 ? rows[0] : null;
  }

  private getAttachment(ws: WebSocket): SocketAttachment {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (!att) {
      return { authenticated: false, role: null, clientId: null };
    }
    if (att.wsPrefix && this.wsPrefix === "unknown") {
      this.wsPrefix = att.wsPrefix;
    }
    return att;
  }

  private getAuthenticatedSockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((socket) => {
      const att = socket.deserializeAttachment() as SocketAttachment | null;
      return Boolean(att?.authenticated);
    });
  }

  private sendJson(ws: WebSocket, msg: ServerControlMessage): void {
    ws.send(JSON.stringify(msg));
  }

  private sendError(ws: WebSocket, code: WsErrorCode, message?: string): void {
    this.sendJson(ws, message ? { type: "error", code, message } : { type: "error", code });
  }

  private broadcastJson(msg: ServerControlMessage, exclude?: WebSocket): void {
    const serialized = JSON.stringify(msg);
    for (const socket of this.getAuthenticatedSockets()) {
      if (socket === exclude) continue;
      try {
        socket.send(serialized);
      } catch {
        // Ignore stale or closing peer sockets
      }
    }
  }

  private broadcastBinary(frame: Uint8Array, exclude?: WebSocket): void {
    for (const socket of this.getAuthenticatedSockets()) {
      if (socket === exclude) continue;
      try {
        socket.send(frame);
      } catch {
        // Ignore stale or closing peer sockets
      }
    }
  }

  private async resetInactivityAlarm(now: number): Promise<void> {
    await this.ctx.storage.setAlarm(now + LIMITS.INACTIVITY_TTL_MS);
  }

  /** Returns whether this Workspace Durable Object has been initialized. */
  async exists(): Promise<boolean> {
    return this.getMeta() !== null;
  }

  /** Initializes a new Workspace with SHA-256 read/edit token hashes. */
  async initWorkspace(
    readTokenHash: string,
    editTokenHash: string,
    workspaceId?: string,
  ): Promise<{ created: boolean }> {
    if (!SHA256_HEX_REGEX.test(readTokenHash) || !SHA256_HEX_REGEX.test(editTokenHash)) {
      throw new Error("Invalid SHA-256 token hash format");
    }

    if (workspaceId) {
      this.wsPrefix = workspaceId.slice(0, 6);
    }

    const now = Date.now();
    const created = this.ctx.storage.transactionSync(() => {
      this.initSchema();
      if (this.getMeta() !== null) {
        return false;
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO workspace_meta (
          id, read_token_hash, edit_token_hash, created_at, last_active_at,
          last_seq, checkpoint_seq, checkpoint_bytes, delta_bytes, snapshot_bytes
        ) VALUES (1, ?, ?, ?, ?, 0, 0, 0, 0, 0)`,
        readTokenHash,
        editTokenHash,
        now,
        now,
      );
      return true;
    });

    if (created) {
      await this.resetInactivityAlarm(now);
      this.logEvent("workspace_init", { bytes: 0 });
    }
    return { created };
  }

  /** Upgrades an incoming WebSocket request in hibernation mode. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    if (!this.getMeta()) {
      return new Response("Workspace not found", { status: 404 });
    }

    const url = new URL(request.url);
    const match = WS_PATH_REGEX.exec(url.pathname);
    if (match) {
      this.wsPrefix = match[1].slice(0, 6);
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      authenticated: false,
      role: null,
      clientId: null,
      wsPrefix: this.wsPrefix,
    } satisfies SocketAttachment);

    return new Response(null, { status: 101, webSocket: client });
  }

  /** Handles incoming WebSocket text control frames and binary E2EE data frames. */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = this.getAttachment(ws);

    if (!attachment.authenticated) {
      await this.handleUnauthenticated(ws, message, attachment);
      return;
    }

    if (typeof message === "string") {
      await this.handleAuthenticatedText(ws, message, attachment);
      return;
    }

    await this.handleAuthenticatedBinary(ws, toUint8Array(message), attachment);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.awarenessRateWindows.delete(ws);
    const attachment = this.getAttachment(ws);
    this.logEvent("ws_close", {
      workspacePrefix: attachment.wsPrefix,
      role: attachment.role,
    });
    try {
      ws.close(code, reason);
    } catch {
      // Socket already closed by peer
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.awarenessRateWindows.delete(ws);
    const attachment = this.getAttachment(ws);
    this.logEvent("ws_error", {
      workspacePrefix: attachment.wsPrefix,
      role: attachment.role,
    });
  }

  /** Fires after 30 days of inactivity and wipes all SQLite state for this Workspace. */
  async alarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      for (const socket of this.ctx.getWebSockets()) {
        try {
          socket.close(1001, "Workspace expired");
        } catch {
          // Ignore close errors
        }
      }
      this.awarenessRateWindows.clear();
      this.logEvent("workspace_expired", { bytes: 0 });
      await this.ctx.storage.deleteAll();
    });
  }

  private async handleUnauthenticated(
    ws: WebSocket,
    message: string | ArrayBuffer,
    attachment: SocketAttachment,
  ): Promise<void> {
    const rejectUnauthorized = (reason: string) => {
      this.sendError(ws, "UNAUTHORIZED", reason);
      try {
        ws.close(4001, "UNAUTHORIZED");
      } catch {
        // Ignore close errors
      }
    };

    if (typeof message !== "string") {
      rejectUnauthorized("Authentication required");
      return;
    }

    let parsed: ClientControlMessage;
    try {
      parsed = JSON.parse(message) as ClientControlMessage;
    } catch {
      rejectUnauthorized("Malformed auth JSON");
      return;
    }

    if (
      !parsed ||
      parsed.type !== "auth" ||
      typeof parsed.readToken !== "string" ||
      parsed.readToken.length === 0 ||
      parsed.readToken.length > MAX_AUTH_TOKEN_LENGTH ||
      typeof parsed.clientId !== "string" ||
      parsed.clientId.length === 0 ||
      parsed.clientId.length > LIMITS.MAX_CLIENT_ID_LENGTH ||
      (parsed.editToken !== undefined &&
        (typeof parsed.editToken !== "string" || parsed.editToken.length > MAX_AUTH_TOKEN_LENGTH))
    ) {
      rejectUnauthorized("Invalid auth frame");
      return;
    }

    const meta = this.getMeta();
    if (!meta) {
      this.sendError(ws, "NOT_FOUND", "Workspace does not exist");
      try {
        ws.close(4004, "NOT_FOUND");
      } catch {
        // Ignore close errors
      }
      return;
    }

    const readOk = await verifyTokenHash(parsed.readToken, meta.read_token_hash);
    if (!readOk) {
      this.logEvent("ws_auth_failed", {
        workspacePrefix: attachment.wsPrefix,
        code: "UNAUTHORIZED",
      });
      rejectUnauthorized("Invalid read token");
      return;
    }

    let role: "editor" | "viewer" = "viewer";
    if (typeof parsed.editToken === "string" && parsed.editToken.length > 0) {
      const editOk = await verifyTokenHash(parsed.editToken, meta.edit_token_hash);
      if (editOk) {
        role = "editor";
      }
    }

    const nextAttachment: SocketAttachment = {
      authenticated: true,
      role,
      clientId: parsed.clientId,
      wsPrefix: attachment.wsPrefix ?? this.wsPrefix,
    };
    ws.serializeAttachment(nextAttachment);

    const now = Date.now();
    const freshMeta = this.ctx.storage.transactionSync(() => {
      const current = this.getMeta();
      if (!current) {
        return null;
      }
      this.ctx.storage.sql.exec("UPDATE workspace_meta SET last_active_at = ? WHERE id = 1", now);
      return { ...current, last_active_at: now };
    });
    if (!freshMeta) {
      this.sendError(ws, "NOT_FOUND", "Workspace does not exist");
      try {
        ws.close(4004, "NOT_FOUND");
      } catch {
        // Ignore close errors
      }
      return;
    }
    await this.resetInactivityAlarm(now);

    const peerCount = this.getAuthenticatedSockets().length;
    this.sendJson(ws, {
      type: "auth_ok",
      role,
      lastSeq: freshMeta.last_seq,
      checkpointSeq: freshMeta.checkpoint_seq,
      checkpointBytes: freshMeta.checkpoint_bytes,
      deltaBytes: freshMeta.delta_bytes,
      snapshotBytes: freshMeta.snapshot_bytes,
      peerCount,
    });

    const sinceSeq =
      typeof parsed.sinceSeq === "number" &&
      Number.isFinite(parsed.sinceSeq) &&
      parsed.sinceSeq >= 0
        ? Math.floor(parsed.sinceSeq)
        : 0;

    if (sinceSeq < freshMeta.checkpoint_seq) {
      const cpRows = this.ctx.storage.sql
        .exec<CheckpointRow>("SELECT up_to_seq, payload FROM checkpoint WHERE id = 1")
        .toArray();
      if (cpRows.length > 0) {
        ws.send(encodeCheckpointFrame(cpRows[0].up_to_seq, toUint8Array(cpRows[0].payload)));
      }
    }

    const minDeltaSeq = Math.max(sinceSeq, freshMeta.checkpoint_seq);
    const deltaRows = this.ctx.storage.sql
      .exec<UpdateRow>(
        "SELECT seq, payload FROM updates WHERE seq > ? ORDER BY seq ASC",
        minDeltaSeq,
      )
      .toArray();

    for (const row of deltaRows) {
      ws.send(encodeServerUpdate(row.seq, toUint8Array(row.payload)));
    }

    this.sendJson(ws, { type: "sync_complete", lastSeq: freshMeta.last_seq });
    this.logEvent("ws_auth", {
      workspacePrefix: nextAttachment.wsPrefix,
      role,
      peerCount,
      bytes: 0,
    });
  }

  private async handleAuthenticatedText(
    ws: WebSocket,
    raw: string,
    attachment: SocketAttachment,
  ): Promise<void> {
    let msg: ClientControlMessage;
    try {
      msg = JSON.parse(raw) as ClientControlMessage;
    } catch {
      this.sendError(ws, "INVALID_FRAME", "Malformed JSON control frame");
      return;
    }

    if (!msg || typeof msg.type !== "string") {
      this.sendError(ws, "INVALID_FRAME", "Missing control message type");
      return;
    }

    switch (msg.type) {
      case "snapshot_list": {
        const rows = this.ctx.storage.sql
          .exec<SnapshotSummaryRow>(
            "SELECT id, meta_payload, size_bytes, created_at FROM snapshots ORDER BY created_at DESC",
          )
          .toArray();
        const items: SnapshotListItem[] = rows.map((row) => ({
          id: row.id,
          metaBase64: bytesToBase64(toUint8Array(row.meta_payload)),
          sizeBytes: row.size_bytes,
          createdAt: row.created_at,
        }));
        this.sendJson(ws, { type: "snapshot_list_res", items });
        return;
      }

      case "snapshot_get": {
        if (typeof msg.id !== "string" || msg.id.length === 0) {
          this.sendError(ws, "INVALID_FRAME", "Invalid snapshot id");
          return;
        }
        const rows = this.ctx.storage.sql
          .exec<SnapshotFullRow>(
            "SELECT id, meta_payload, body_payload FROM snapshots WHERE id = ?",
            msg.id,
          )
          .toArray();
        if (rows.length === 0) {
          this.sendError(ws, "NOT_FOUND", "Snapshot not found");
          return;
        }
        const row = rows[0];
        this.sendJson(ws, {
          type: "snapshot_get_res",
          id: row.id,
          metaBase64: bytesToBase64(toUint8Array(row.meta_payload)),
          bodyBase64: bytesToBase64(toUint8Array(row.body_payload)),
        });
        return;
      }

      case "snapshot_delete": {
        if (attachment.role !== "editor") {
          this.sendError(ws, "FORBIDDEN_READ_ONLY", "Viewers cannot delete snapshots");
          return;
        }
        if (typeof msg.id !== "string" || msg.id.length === 0) {
          this.sendError(ws, "INVALID_FRAME", "Invalid snapshot id");
          return;
        }

        const now = Date.now();
        const result = this.ctx.storage.transactionSync(() => {
          const existing = this.ctx.storage.sql
            .exec<{ size_bytes: number }>("SELECT size_bytes FROM snapshots WHERE id = ?", msg.id)
            .toArray();
          if (existing.length === 0) {
            return { ok: false as const, code: "NOT_FOUND" as const, deletedBytes: 0 };
          }
          const deletedBytes = existing[0].size_bytes;
          this.ctx.storage.sql.exec("DELETE FROM snapshots WHERE id = ?", msg.id);
          const sumRow = this.ctx.storage.sql
            .exec<{ total: number }>("SELECT COALESCE(SUM(size_bytes), 0) AS total FROM snapshots")
            .one();
          this.ctx.storage.sql.exec(
            "UPDATE workspace_meta SET snapshot_bytes = ?, last_active_at = ? WHERE id = 1",
            sumRow.total,
            now,
          );
          return { ok: true as const, deletedBytes };
        });

        if (!result.ok) {
          this.sendError(ws, result.code, "Snapshot not found");
          return;
        }

        await this.resetInactivityAlarm(now);
        this.broadcastJson({ type: "snapshot_changed" });
        this.logEvent("snapshot_delete", {
          workspacePrefix: attachment.wsPrefix,
          role: attachment.role,
          bytes: result.deletedBytes,
        });
        return;
      }

      case "workspace_terminate": {
        if (attachment.role !== "editor") {
          this.sendError(ws, "FORBIDDEN_READ_ONLY", "Viewers cannot terminate workspace");
          return;
        }
        await this.ctx.blockConcurrencyWhile(async () => {
          this.broadcastJson({ type: "workspace_terminated" });
          for (const socket of this.ctx.getWebSockets()) {
            try {
              socket.close(4010, "WORKSPACE_TERMINATED");
            } catch {
              // Ignore close errors
            }
          }
          this.awarenessRateWindows.clear();
          this.logEvent("workspace_terminated", {
            workspacePrefix: attachment.wsPrefix,
            role: attachment.role,
            bytes: 0,
          });
          await this.ctx.storage.deleteAlarm();
          await this.ctx.storage.deleteAll();
        });
        return;
      }

      default:
        this.sendError(ws, "INVALID_FRAME", "Unsupported control message type");
    }
  }

  private async handleAuthenticatedBinary(
    ws: WebSocket,
    frame: Uint8Array,
    attachment: SocketAttachment,
  ): Promise<void> {
    if (frame.byteLength < 1) {
      this.sendError(ws, "INVALID_FRAME", "Empty binary frame");
      return;
    }

    const opcode = frame[0];
    switch (opcode) {
      case Opcode.UPDATE:
        await this.handleUpdateFrame(ws, frame, attachment);
        return;
      case Opcode.CHECKPOINT:
        await this.handleCheckpointFrame(ws, frame, attachment);
        return;
      case Opcode.AWARENESS:
        this.handleAwarenessFrame(ws, frame);
        return;
      case Opcode.SNAPSHOT_CREATE:
        await this.handleSnapshotCreateFrame(ws, frame, attachment);
        return;
      default:
        this.sendError(ws, "INVALID_FRAME", `Unknown opcode 0x${opcode.toString(16)}`);
    }
  }

  private async handleUpdateFrame(
    ws: WebSocket,
    frame: Uint8Array,
    attachment: SocketAttachment,
  ): Promise<void> {
    if (attachment.role !== "editor") {
      this.sendError(ws, "FORBIDDEN_READ_ONLY", "Viewers cannot publish updates");
      return;
    }

    let payload: Uint8Array;
    try {
      payload = decodeClientUpdate(frame);
    } catch {
      this.sendError(ws, "INVALID_FRAME", "Malformed update frame");
      return;
    }
    if (payload.byteLength === 0) {
      this.sendError(ws, "INVALID_FRAME", "Empty update payload");
      return;
    }

    const now = Date.now();
    const result = this.ctx.storage.transactionSync(() => {
      const meta = this.getMeta();
      if (!meta) {
        return { ok: false as const, code: "NOT_FOUND" as const, message: "Workspace missing" };
      }
      if (
        meta.checkpoint_bytes + meta.delta_bytes + payload.byteLength >
        LIMITS.HARD_CEILING_BYTES
      ) {
        return {
          ok: false as const,
          code: "PAYLOAD_TOO_LARGE" as const,
          message: "Workspace storage hard ceiling exceeded",
        };
      }

      const newSeq = meta.last_seq + 1;
      const newDeltaBytes = meta.delta_bytes + payload.byteLength;
      this.ctx.storage.sql.exec(
        "INSERT INTO updates (seq, payload, created_at) VALUES (?, ?, ?)",
        newSeq,
        payload,
        now,
      );
      this.ctx.storage.sql.exec(
        "UPDATE workspace_meta SET last_seq = ?, delta_bytes = ?, last_active_at = ? WHERE id = 1",
        newSeq,
        newDeltaBytes,
        now,
      );
      const countRow = this.ctx.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM updates")
        .one();

      return {
        ok: true as const,
        seq: newSeq,
        deltaCount: countRow.cnt,
        deltaBytes: newDeltaBytes,
        checkpointBytes: meta.checkpoint_bytes,
      };
    });

    if (!result.ok) {
      this.sendError(ws, result.code, result.message);
      this.logEvent("update_rejected", {
        workspacePrefix: attachment.wsPrefix,
        role: attachment.role,
        bytes: payload.byteLength,
        code: result.code,
      });
      return;
    }

    await this.resetInactivityAlarm(now);
    this.broadcastBinary(encodeServerUpdate(result.seq, payload), ws);
    this.sendJson(ws, {
      type: "update_ack",
      seq: result.seq,
      deltaCount: result.deltaCount,
      deltaBytes: result.deltaBytes,
      checkpointBytes: result.checkpointBytes,
    });
    this.logEvent("update", {
      workspacePrefix: attachment.wsPrefix,
      role: attachment.role,
      bytes: payload.byteLength,
    });
  }

  private async handleCheckpointFrame(
    ws: WebSocket,
    frame: Uint8Array,
    attachment: SocketAttachment,
  ): Promise<void> {
    if (attachment.role !== "editor") {
      this.sendError(ws, "FORBIDDEN_READ_ONLY", "Viewers cannot upload checkpoints");
      return;
    }

    let upToSeq: number;
    let payload: Uint8Array;
    try {
      ({ upToSeq, payload } = decodeCheckpointFrame(frame));
    } catch {
      this.sendError(ws, "INVALID_FRAME", "Malformed checkpoint frame");
      return;
    }
    if (payload.byteLength === 0) {
      this.sendError(ws, "INVALID_FRAME", "Empty checkpoint payload");
      return;
    }

    const now = Date.now();
    const result = this.ctx.storage.transactionSync(() => {
      const meta = this.getMeta();
      if (!meta) {
        return { ok: false as const, code: "NOT_FOUND" as const, message: "Workspace missing" };
      }
      if (upToSeq <= meta.checkpoint_seq || upToSeq > meta.last_seq) {
        return {
          ok: false as const,
          code: "INVALID_FRAME" as const,
          message: "Checkpoint upToSeq out of range",
        };
      }

      // Shrinking compaction is always permitted even above 4 MB to prevent storage deadlock
      const currentTotalBytes = meta.checkpoint_bytes + meta.delta_bytes;
      const withinSoftCap = payload.byteLength <= LIMITS.CHECKPOINT_SOFT_BYTES;
      const isShrinking = payload.byteLength < currentTotalBytes;
      if (!withinSoftCap && !isShrinking) {
        return {
          ok: false as const,
          code: "PAYLOAD_TOO_LARGE" as const,
          message: "Checkpoint exceeds 4 MB soft cap and does not shrink workspace",
        };
      }

      const remaining = this.ctx.storage.sql
        .exec<{ total: number }>(
          "SELECT COALESCE(SUM(LENGTH(payload)), 0) AS total FROM updates WHERE seq > ?",
          upToSeq,
        )
        .one();
      if (payload.byteLength + remaining.total > LIMITS.HARD_CEILING_BYTES) {
        return {
          ok: false as const,
          code: "PAYLOAD_TOO_LARGE" as const,
          message: "Checkpoint plus retained deltas exceeds 5 MB hard ceiling",
        };
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO checkpoint (id, up_to_seq, payload, updated_at)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           up_to_seq = excluded.up_to_seq,
           payload = excluded.payload,
           updated_at = excluded.updated_at`,
        upToSeq,
        payload,
        now,
      );

      // Preserve any concurrent deltas with seq > upToSeq
      this.ctx.storage.sql.exec("DELETE FROM updates WHERE seq <= ?", upToSeq);

      const checkpointBytes = payload.byteLength;
      const deltaBytes = remaining.total;
      this.ctx.storage.sql.exec(
        `UPDATE workspace_meta
         SET checkpoint_seq = ?, checkpoint_bytes = ?, delta_bytes = ?, last_active_at = ?
         WHERE id = 1`,
        upToSeq,
        checkpointBytes,
        deltaBytes,
        now,
      );

      return {
        ok: true as const,
        checkpointSeq: upToSeq,
        checkpointBytes,
        deltaBytes,
      };
    });

    if (!result.ok) {
      this.sendError(ws, result.code, result.message);
      this.logEvent("compact_rejected", {
        workspacePrefix: attachment.wsPrefix,
        role: attachment.role,
        bytes: payload.byteLength,
        code: result.code,
      });
      return;
    }

    await this.resetInactivityAlarm(now);
    this.sendJson(ws, {
      type: "compact_ack",
      checkpointSeq: result.checkpointSeq,
      checkpointBytes: result.checkpointBytes,
      deltaBytes: result.deltaBytes,
    });
    this.logEvent("compact", {
      workspacePrefix: attachment.wsPrefix,
      role: attachment.role,
      bytes: payload.byteLength,
    });
  }

  private handleAwarenessFrame(ws: WebSocket, frame: Uint8Array): void {
    if (frame.byteLength > 1 + LIMITS.MAX_AWARENESS_BYTES) {
      this.sendError(
        ws,
        "PAYLOAD_TOO_LARGE",
        `Awareness frame exceeds ${LIMITS.MAX_AWARENESS_BYTES} byte limit`,
      );
      return;
    }
    try {
      decodeAwarenessFrame(frame);
    } catch {
      this.sendError(ws, "INVALID_FRAME", "Malformed awareness frame");
      return;
    }

    const now = Date.now();
    const rate = this.awarenessRateWindows.get(ws);
    if (!rate || now - rate.windowStart >= AWARENESS_RATE_WINDOW_MS) {
      this.awarenessRateWindows.set(ws, { windowStart: now, count: 1 });
    } else if (rate.count >= AWARENESS_RATE_MAX_FRAMES) {
      this.sendError(ws, "LIMIT_EXCEEDED", "Awareness rate limit exceeded");
      return;
    } else {
      rate.count += 1;
    }

    // Ephemeral in-memory relay only; never written to SQLite
    this.broadcastBinary(frame, ws);
  }

  private async handleSnapshotCreateFrame(
    ws: WebSocket,
    frame: Uint8Array,
    attachment: SocketAttachment,
  ): Promise<void> {
    if (attachment.role !== "editor") {
      this.sendError(ws, "FORBIDDEN_READ_ONLY", "Viewers cannot create snapshots");
      return;
    }

    let id: string;
    let encMeta: Uint8Array;
    let encBody: Uint8Array;
    try {
      ({ id, encMeta, encBody } = decodeSnapshotCreateFrame(frame));
    } catch {
      this.sendError(ws, "INVALID_FRAME", "Malformed snapshot frame");
      return;
    }

    const sizeBytes = encMeta.byteLength + encBody.byteLength;
    const now = Date.now();
    const result = this.ctx.storage.transactionSync(() => {
      const meta = this.getMeta();
      if (!meta) {
        return { ok: false as const, code: "NOT_FOUND" as const, message: "Workspace missing" };
      }

      const dup = this.ctx.storage.sql
        .exec<{ id: string }>("SELECT id FROM snapshots WHERE id = ?", id)
        .toArray();
      if (dup.length > 0) {
        return {
          ok: false as const,
          code: "INVALID_FRAME" as const,
          message: "Duplicate snapshot id",
        };
      }

      const countRow = this.ctx.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM snapshots")
        .one();
      if (countRow.cnt >= LIMITS.MAX_SNAPSHOTS) {
        return {
          ok: false as const,
          code: "LIMIT_EXCEEDED" as const,
          message: `Maximum ${LIMITS.MAX_SNAPSHOTS} snapshots reached`,
        };
      }

      if (meta.snapshot_bytes + sizeBytes > LIMITS.SNAPSHOT_TOTAL_BYTES) {
        return {
          ok: false as const,
          code: "PAYLOAD_TOO_LARGE" as const,
          message: "Snapshot total storage cap exceeded",
        };
      }

      this.ctx.storage.sql.exec(
        "INSERT INTO snapshots (id, meta_payload, body_payload, size_bytes, created_at) VALUES (?, ?, ?, ?, ?)",
        id,
        encMeta,
        encBody,
        sizeBytes,
        now,
      );

      const newSnapshotBytes = meta.snapshot_bytes + sizeBytes;
      this.ctx.storage.sql.exec(
        "UPDATE workspace_meta SET snapshot_bytes = ?, last_active_at = ? WHERE id = 1",
        newSnapshotBytes,
        now,
      );

      return {
        ok: true as const,
        snapshotCount: countRow.cnt + 1,
        snapshotBytes: newSnapshotBytes,
      };
    });

    if (!result.ok) {
      this.sendError(ws, result.code, result.message);
      return;
    }

    await this.resetInactivityAlarm(now);
    this.sendJson(ws, {
      type: "snapshot_saved",
      id,
      snapshotCount: result.snapshotCount,
      snapshotBytes: result.snapshotBytes,
    });
    this.broadcastJson({ type: "snapshot_changed" }, ws);
    this.logEvent("snapshot_create", {
      workspacePrefix: attachment.wsPrefix,
      role: attachment.role,
      bytes: sizeBytes,
    });
  }
}
