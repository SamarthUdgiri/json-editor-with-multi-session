import { LIMITS, type WsErrorCode } from "./constants.js";

/** Binary WebSocket frame opcodes (1-byte prefix). */
export const Opcode = {
  UPDATE: 0x01,
  CHECKPOINT: 0x02,
  AWARENESS: 0x03,
  SNAPSHOT_CREATE: 0x04,
} as const;

export type OpcodeValue = (typeof Opcode)[keyof typeof Opcode];

export interface SnapshotListItem {
  id: string;
  metaBase64: string;
  sizeBytes: number;
  createdAt: number;
}

/** Text JSON control messages sent from client to WorkspaceDO. */
export type ClientControlMessage =
  | {
      type: "auth";
      readToken: string;
      editToken?: string;
      clientId: string;
      sinceSeq: number;
    }
  | { type: "snapshot_list" }
  | { type: "snapshot_get"; id: string }
  | { type: "snapshot_delete"; id: string }
  | { type: "workspace_terminate" };

/** Text JSON control messages sent from WorkspaceDO to client. */
export type ServerControlMessage =
  | {
      type: "auth_ok";
      role: "editor" | "viewer";
      lastSeq: number;
      checkpointSeq: number;
      checkpointBytes: number;
      deltaBytes: number;
      snapshotBytes: number;
      peerCount: number;
    }
  | { type: "sync_complete"; lastSeq: number }
  | {
      type: "update_ack";
      seq: number;
      deltaCount: number;
      deltaBytes: number;
      checkpointBytes: number;
    }
  | {
      type: "compact_ack";
      checkpointSeq: number;
      checkpointBytes: number;
      deltaBytes: number;
    }
  | { type: "snapshot_list_res"; items: SnapshotListItem[] }
  | {
      type: "snapshot_get_res";
      id: string;
      metaBase64: string;
      bodyBase64: string;
    }
  | {
      type: "snapshot_saved";
      id: string;
      snapshotCount: number;
      snapshotBytes: number;
    }
  | { type: "snapshot_changed" }
  | { type: "workspace_terminated" }
  | { type: "error"; code: WsErrorCode; message?: string };

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function assertUint32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new RangeError(`${label} must be an unsigned 32-bit integer, got ${value}`);
  }
}

function assertOpcode(
  frame: Uint8Array,
  expectedOpcode: number,
  minLength: number,
  label: string,
): void {
  if (frame.byteLength < minLength) {
    throw new Error(
      `${label} frame truncated: expected at least ${minLength} bytes, got ${frame.byteLength}`,
    );
  }
  if (frame[0] !== expectedOpcode) {
    throw new Error(
      `${label} frame opcode mismatch: expected 0x${expectedOpcode.toString(16)}, got 0x${frame[0].toString(16)}`,
    );
  }
}

function encodeOpcodeFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + payload.byteLength);
  out[0] = opcode;
  out.set(payload, 1);
  return out;
}

function decodeOpcodeFrame(frame: Uint8Array, expectedOpcode: number, label: string): Uint8Array {
  assertOpcode(frame, expectedOpcode, 1, label);
  return frame.slice(1);
}

function encodeU32PrefixedFrame(
  opcode: number,
  value: number,
  payload: Uint8Array,
  label: string,
): Uint8Array {
  assertUint32(value, label);
  const out = new Uint8Array(5 + payload.byteLength);
  out[0] = opcode;
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(1, value, false);
  out.set(payload, 5);
  return out;
}

function decodeU32PrefixedFrame(
  frame: Uint8Array,
  expectedOpcode: number,
  label: string,
): { value: number; payload: Uint8Array } {
  assertOpcode(frame, expectedOpcode, 5, label);
  const value = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(1, false);
  return { value, payload: frame.slice(5) };
}

/** Encodes a client-to-server encrypted update frame: `[0x01][encryptedBlob]`. */
export function encodeClientUpdate(payload: Uint8Array): Uint8Array {
  return encodeOpcodeFrame(Opcode.UPDATE, payload);
}

/** Decodes a client-to-server encrypted update frame: `[0x01][encryptedBlob]`. */
export function decodeClientUpdate(frame: Uint8Array): Uint8Array {
  return decodeOpcodeFrame(frame, Opcode.UPDATE, "client update");
}

/** Encodes a server-to-client sequenced update frame: `[0x01][uint32BE seq][encryptedBlob]`. */
export function encodeServerUpdate(seq: number, payload: Uint8Array): Uint8Array {
  return encodeU32PrefixedFrame(Opcode.UPDATE, seq, payload, "seq");
}

/** Decodes a server-to-client sequenced update frame: `[0x01][uint32BE seq][encryptedBlob]`. */
export function decodeServerUpdate(frame: Uint8Array): { seq: number; payload: Uint8Array } {
  const { value, payload } = decodeU32PrefixedFrame(frame, Opcode.UPDATE, "server update");
  return { seq: value, payload };
}

/** Encodes a compaction checkpoint frame: `[0x02][uint32BE upToSeq][encryptedBlob]`. */
export function encodeCheckpointFrame(upToSeq: number, payload: Uint8Array): Uint8Array {
  return encodeU32PrefixedFrame(Opcode.CHECKPOINT, upToSeq, payload, "upToSeq");
}

/** Decodes a compaction checkpoint frame: `[0x02][uint32BE upToSeq][encryptedBlob]`. */
export function decodeCheckpointFrame(frame: Uint8Array): { upToSeq: number; payload: Uint8Array } {
  const { value, payload } = decodeU32PrefixedFrame(frame, Opcode.CHECKPOINT, "checkpoint");
  return { upToSeq: value, payload };
}

/** Encodes an ephemeral awareness frame: `[0x03][encryptedAwarenessBlob]`. */
export function encodeAwarenessFrame(payload: Uint8Array): Uint8Array {
  return encodeOpcodeFrame(Opcode.AWARENESS, payload);
}

/** Decodes an ephemeral awareness frame: `[0x03][encryptedAwarenessBlob]`. */
export function decodeAwarenessFrame(frame: Uint8Array): Uint8Array {
  if (frame.byteLength > 1 + LIMITS.MAX_AWARENESS_BYTES) {
    throw new RangeError(
      `awareness frame exceeds ${LIMITS.MAX_AWARENESS_BYTES} byte payload cap (got ${frame.byteLength - 1})`,
    );
  }
  return decodeOpcodeFrame(frame, Opcode.AWARENESS, "awareness");
}

/** Encodes a snapshot create frame: `[0x04][uint16BE metaLen][uint8 idLen][idUtf8][encMeta][encBody]`. */
export function encodeSnapshotCreateFrame(
  id: string,
  encMeta: Uint8Array,
  encBody: Uint8Array,
): Uint8Array {
  const idBytes = textEncoder.encode(id);
  if (idBytes.byteLength < 1 || idBytes.byteLength > 0xff) {
    throw new RangeError(`Snapshot id UTF-8 byte length must be 1..255, got ${idBytes.byteLength}`);
  }
  if (encMeta.byteLength > 0xffff) {
    throw new RangeError(
      `Snapshot encMeta byte length must be <= 65535, got ${encMeta.byteLength}`,
    );
  }

  const headerLen = 4;
  const out = new Uint8Array(
    headerLen + idBytes.byteLength + encMeta.byteLength + encBody.byteLength,
  );
  out[0] = Opcode.SNAPSHOT_CREATE;
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint16(1, encMeta.byteLength, false);
  out[3] = idBytes.byteLength;
  out.set(idBytes, headerLen);
  out.set(encMeta, headerLen + idBytes.byteLength);
  out.set(encBody, headerLen + idBytes.byteLength + encMeta.byteLength);
  return out;
}

/** Decodes a snapshot create frame: `[0x04][uint16BE metaLen][uint8 idLen][idUtf8][encMeta][encBody]`. */
export function decodeSnapshotCreateFrame(frame: Uint8Array): {
  id: string;
  encMeta: Uint8Array;
  encBody: Uint8Array;
} {
  assertOpcode(frame, Opcode.SNAPSHOT_CREATE, 4, "snapshot create");
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const metaLen = view.getUint16(1, false);
  const idLen = frame[3];
  if (idLen < 1) {
    throw new Error("snapshot create frame invalid: idLen must be >= 1");
  }
  const metaStart = 4 + idLen;
  const bodyStart = metaStart + metaLen;
  if (frame.byteLength < bodyStart) {
    throw new Error(
      `snapshot create frame truncated: expected at least ${bodyStart} bytes, got ${frame.byteLength}`,
    );
  }
  const id = textDecoder.decode(frame.subarray(4, metaStart));
  return {
    id,
    encMeta: frame.slice(metaStart, bodyStart),
    encBody: frame.slice(bodyStart),
  };
}
