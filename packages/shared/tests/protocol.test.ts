import { describe, expect, it } from "vitest";
import {
  LIMITS,
  Opcode,
  decodeAwarenessFrame,
  decodeCheckpointFrame,
  decodeClientUpdate,
  decodeServerUpdate,
  decodeSnapshotCreateFrame,
  encodeAwarenessFrame,
  encodeCheckpointFrame,
  encodeClientUpdate,
  encodeServerUpdate,
  encodeSnapshotCreateFrame,
} from "../src/index.js";

describe("binary wire protocol codecs", () => {
  it("roundtrips client update frames (0x01)", () => {
    const payload = new Uint8Array([10, 20, 30, 40]);
    const frame = encodeClientUpdate(payload);
    expect(frame[0]).toBe(Opcode.UPDATE);
    expect(decodeClientUpdate(frame)).toEqual(payload);
  });

  it("roundtrips server update frames (0x01 + uint32BE seq)", () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const frame = encodeServerUpdate(0x01020304, payload);
    expect(frame[0]).toBe(Opcode.UPDATE);
    expect(frame[1]).toBe(0x01);
    expect(frame[2]).toBe(0x02);
    expect(frame[3]).toBe(0x03);
    expect(frame[4]).toBe(0x04);

    const decoded = decodeServerUpdate(frame);
    expect(decoded.seq).toBe(0x01020304);
    expect(decoded.payload).toEqual(payload);
  });

  it("roundtrips checkpoint frames (0x02 + uint32BE upToSeq)", () => {
    const payload = new Uint8Array([99, 100, 101]);
    const frame = encodeCheckpointFrame(42, payload);
    expect(frame[0]).toBe(Opcode.CHECKPOINT);

    const decoded = decodeCheckpointFrame(frame);
    expect(decoded.upToSeq).toBe(42);
    expect(decoded.payload).toEqual(payload);
  });

  it("roundtrips awareness frames (0x03)", () => {
    const payload = new Uint8Array([7, 8, 9]);
    const frame = encodeAwarenessFrame(payload);
    expect(frame[0]).toBe(Opcode.AWARENESS);
    expect(decodeAwarenessFrame(frame)).toEqual(payload);
  });

  it("roundtrips snapshot create frames (0x04)", () => {
    const id = "snap_2026-12-13_01";
    const encMeta = new Uint8Array([11, 12, 13, 14]);
    const encBody = new Uint8Array([21, 22, 23, 24, 25]);
    const frame = encodeSnapshotCreateFrame(id, encMeta, encBody);

    expect(frame[0]).toBe(Opcode.SNAPSHOT_CREATE);
    const decoded = decodeSnapshotCreateFrame(frame);
    expect(decoded.id).toBe(id);
    expect(decoded.encMeta).toEqual(encMeta);
    expect(decoded.encBody).toEqual(encBody);
  });

  it("rejects empty, truncated, or wrong-opcode frames", () => {
    expect(() => decodeClientUpdate(new Uint8Array(0))).toThrow();
    expect(() => decodeClientUpdate(new Uint8Array([Opcode.AWARENESS, 1]))).toThrow();

    expect(() => decodeServerUpdate(new Uint8Array([Opcode.UPDATE, 0, 0, 1]))).toThrow();
    expect(() => decodeServerUpdate(new Uint8Array([Opcode.CHECKPOINT, 0, 0, 0, 1]))).toThrow();

    expect(() => decodeCheckpointFrame(new Uint8Array([Opcode.CHECKPOINT, 0, 1]))).toThrow();
    expect(() => decodeCheckpointFrame(new Uint8Array([Opcode.UPDATE, 0, 0, 0, 1]))).toThrow();

    expect(() => decodeAwarenessFrame(new Uint8Array(0))).toThrow();
    expect(() => decodeAwarenessFrame(new Uint8Array([Opcode.UPDATE, 1]))).toThrow();

    expect(() =>
      decodeSnapshotCreateFrame(new Uint8Array([Opcode.SNAPSHOT_CREATE, 0, 0])),
    ).toThrow();
    expect(() =>
      decodeSnapshotCreateFrame(new Uint8Array([Opcode.SNAPSHOT_CREATE, 0, 5, 2, 65, 66, 1])),
    ).toThrow();
    expect(() =>
      decodeSnapshotCreateFrame(new Uint8Array([Opcode.SNAPSHOT_CREATE, 0, 0, 0])),
    ).toThrow();
    expect(() => decodeSnapshotCreateFrame(new Uint8Array([Opcode.UPDATE, 0, 0, 1, 65]))).toThrow();
  });

  it("rejects invalid sequence numbers and snapshot header bounds on encode", () => {
    expect(() => encodeServerUpdate(-1, new Uint8Array([1]))).toThrow();
    expect(() => encodeServerUpdate(1.5, new Uint8Array([1]))).toThrow();
    expect(() => encodeServerUpdate(0x1_0000_0000, new Uint8Array([1]))).toThrow();
    expect(() => encodeCheckpointFrame(-1, new Uint8Array([1]))).toThrow();
    expect(() => encodeSnapshotCreateFrame("", new Uint8Array([1]), new Uint8Array([2]))).toThrow();
    expect(() =>
      encodeSnapshotCreateFrame("a".repeat(256), new Uint8Array([1]), new Uint8Array([2])),
    ).toThrow();
    expect(() =>
      encodeSnapshotCreateFrame("ok", new Uint8Array(65536), new Uint8Array([2])),
    ).toThrow();
  });

  it("rejects awareness frames exceeding LIMITS.MAX_AWARENESS_BYTES", () => {
    const okFrame = encodeAwarenessFrame(new Uint8Array(LIMITS.MAX_AWARENESS_BYTES));
    expect(decodeAwarenessFrame(okFrame).byteLength).toBe(LIMITS.MAX_AWARENESS_BYTES);

    const oversized = encodeAwarenessFrame(new Uint8Array(LIMITS.MAX_AWARENESS_BYTES + 1));
    expect(() => decodeAwarenessFrame(oversized)).toThrow(/cap/i);
  });
});
