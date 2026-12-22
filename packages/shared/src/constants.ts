/** 22-character base64url Workspace identifier (16 random bytes). */
export const WORKSPACE_ID_REGEX = /^[A-Za-z0-9_-]{22}$/;

/** 64-character lowercase hexadecimal SHA-256 digest. */
export const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;

/** HKDF-SHA-256 info label used to derive readToken from the workspace AES key. */
export const HKDF_READ_AUTH_INFO = "collab-ws-read-auth-v1" as const;

/** Application guardrails matching Cloudflare Workers & Durable Objects Free limits. */
export const LIMITS = {
  CHECKPOINT_SOFT_BYTES: 4 * 1024 * 1024,
  HARD_CEILING_BYTES: 5 * 1024 * 1024,
  SNAPSHOT_TOTAL_BYTES: 4 * 1024 * 1024,
  MAX_AWARENESS_BYTES: 16 * 1024,
  MAX_AWARENESS_DECOMPRESSED_BYTES: 64 * 1024,
  MAX_CLIENT_ID_LENGTH: 128,
  MAX_DOCUMENTS: 25,
  MAX_SNAPSHOTS: 20,
  INACTIVITY_TTL_MS: 30 * 24 * 60 * 60 * 1000,
  COMPACT_DELTA_COUNT: 100,
  COMPACT_DELTA_BYTES: 512 * 1024,
  UPDATE_BATCH_MS: 100,
  AWARENESS_THROTTLE_MS: 200,
} as const;

/** Frame kinds bound into AES-GCM AAD (`UTF8("${workspaceId}:${frameKind}")`). */
export type FrameKind = "update" | "checkpoint" | "awareness" | "snapshot";

/** Structured error codes emitted over the Workspace WebSocket control channel. */
export type WsErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN_READ_ONLY"
  | "PAYLOAD_TOO_LARGE"
  | "INVALID_FRAME"
  | "NOT_FOUND"
  | "LIMIT_EXCEEDED"
  | "WORKSPACE_TERMINATED";
