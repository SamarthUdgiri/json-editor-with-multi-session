import { describe, expect, it } from "vitest";
import {
  HKDF_READ_AUTH_INFO,
  LIMITS,
  SHA256_HEX_REGEX,
  WORKSPACE_ID_REGEX,
  type FrameKind,
  type WsErrorCode,
} from "../src/index.js";

describe("shared constants", () => {
  it("defines exact guardrail limits matching Cloudflare Free constraints", () => {
    expect(LIMITS.CHECKPOINT_SOFT_BYTES).toBe(4 * 1024 * 1024);
    expect(LIMITS.HARD_CEILING_BYTES).toBe(5 * 1024 * 1024);
    expect(LIMITS.SNAPSHOT_TOTAL_BYTES).toBe(4 * 1024 * 1024);
    expect(LIMITS.MAX_AWARENESS_BYTES).toBe(16 * 1024);
    expect(LIMITS.MAX_AWARENESS_DECOMPRESSED_BYTES).toBe(64 * 1024);
    expect(LIMITS.MAX_CLIENT_ID_LENGTH).toBe(128);
    expect(LIMITS.MAX_DOCUMENTS).toBe(25);
    expect(LIMITS.MAX_SNAPSHOTS).toBe(20);
    expect(LIMITS.INACTIVITY_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
    expect(LIMITS.COMPACT_DELTA_COUNT).toBe(100);
    expect(LIMITS.COMPACT_DELTA_BYTES).toBe(512 * 1024);
    expect(LIMITS.UPDATE_BATCH_MS).toBe(100);
    expect(LIMITS.AWARENESS_THROTTLE_MS).toBe(200);
  });

  it("defines HKDF info string", () => {
    expect(HKDF_READ_AUTH_INFO).toBe("collab-ws-read-auth-v1");
  });

  it("validates 22-char base64url workspace IDs", () => {
    expect(WORKSPACE_ID_REGEX.test("AbCdEfGhIjKlMnOpQrSt_-")).toBe(true);
    expect(WORKSPACE_ID_REGEX.test("0123456789abcdefghijAB")).toBe(true);
    expect(WORKSPACE_ID_REGEX.test("too-short")).toBe(false);
    expect(WORKSPACE_ID_REGEX.test("AbCdEfGhIjKlMnOpQrSt_12")).toBe(false);
    expect(WORKSPACE_ID_REGEX.test("AbCdEfGhIjKlMnOpQrSt+1")).toBe(false);
    expect(WORKSPACE_ID_REGEX.test("AbCdEfGhIjKlMnOpQrSt/1")).toBe(false);
    expect(WORKSPACE_ID_REGEX.test("AbCdEfGhIjKlMnOpQrSt=1")).toBe(false);
  });

  it("validates 64-char lowercase SHA-256 hex digests", () => {
    const valid = "0123456789abcdef".repeat(4);
    expect(SHA256_HEX_REGEX.test(valid)).toBe(true);
    expect(SHA256_HEX_REGEX.test(valid.toUpperCase())).toBe(false);
    expect(SHA256_HEX_REGEX.test("a".repeat(63))).toBe(false);
    expect(SHA256_HEX_REGEX.test("a".repeat(65))).toBe(false);
    expect(SHA256_HEX_REGEX.test("g".repeat(64))).toBe(false);
  });

  it("exposes FrameKind and WsErrorCode type unions", () => {
    const kinds: FrameKind[] = ["update", "checkpoint", "awareness", "snapshot"];
    const errors: WsErrorCode[] = [
      "UNAUTHORIZED",
      "FORBIDDEN_READ_ONLY",
      "PAYLOAD_TOO_LARGE",
      "INVALID_FRAME",
      "NOT_FOUND",
      "LIMIT_EXCEEDED",
    ];
    expect(kinds).toHaveLength(4);
    expect(errors).toHaveLength(6);
  });
});
