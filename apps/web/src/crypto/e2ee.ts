import {
  HKDF_READ_AUTH_INFO,
  WORKSPACE_ID_REGEX,
  type FrameKind,
} from "@collab-ws/shared";

const AES_KEY_BYTES = 32;
const WORKSPACE_ID_BYTES = 16;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]*$/;
const WORKSPACE_PATH_REGEX = /^\/w\/([A-Za-z0-9_-]{22})\/?$/;

const textEncoder = new TextEncoder();

export interface WorkspaceSecrets {
  workspaceId: string;
  aesKeyBytes: Uint8Array;
  aesKeyBase64Url: string;
  editToken?: string;
  readToken: string;
  readTokenHash: string;
  editTokenHash?: string;
  role: "editor" | "viewer";
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/** Encodes raw bytes as unpadded base64url (RFC 4648 section 5). */
export function bytesToBase64Url(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decodes an unpadded or padded base64url string into bytes. */
export function base64UrlToBytes(input: string): Uint8Array {
  if (!BASE64URL_REGEX.test(input) || input.length % 4 === 1) {
    throw new Error("Invalid base64url string");
  }
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/** Computes lowercase hexadecimal SHA-256 digest of a UTF-8 string. */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(input));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/** Derives the 256-bit readToken using HKDF-SHA-256 bound to workspaceId. */
export async function deriveReadToken(aesKeyBytes: Uint8Array, workspaceId: string): Promise<string> {
  if (aesKeyBytes.byteLength !== AES_KEY_BYTES) {
    throw new RangeError(`Expected ${AES_KEY_BYTES}-byte AES key, got ${aesKeyBytes.byteLength}`);
  }
  if (!WORKSPACE_ID_REGEX.test(workspaceId)) {
    throw new Error("Invalid workspaceId format");
  }

  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(aesKeyBytes),
    "HKDF",
    false,
    ["deriveBits"],
  );
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: textEncoder.encode(workspaceId),
      info: textEncoder.encode(HKDF_READ_AUTH_INFO),
    },
    keyMaterial,
    256,
  );
  return bytesToBase64Url(new Uint8Array(derivedBits));
}

/** Generates a fresh Workspace capability secret set for an Editor. */
export async function generateWorkspaceSecrets(): Promise<Required<WorkspaceSecrets>> {
  const workspaceIdBytes = crypto.getRandomValues(new Uint8Array(WORKSPACE_ID_BYTES));
  const workspaceId = bytesToBase64Url(workspaceIdBytes);
  const aesKeyBytes = crypto.getRandomValues(new Uint8Array(AES_KEY_BYTES));
  const aesKeyBase64Url = bytesToBase64Url(aesKeyBytes);
  const editToken = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(AES_KEY_BYTES)));

  const readToken = await deriveReadToken(aesKeyBytes, workspaceId);
  const [readTokenHash, editTokenHash] = await Promise.all([
    sha256Hex(readToken),
    sha256Hex(editToken),
  ]);

  return {
    workspaceId,
    aesKeyBytes,
    aesKeyBase64Url,
    editToken,
    readToken,
    readTokenHash,
    editTokenHash,
    role: "editor",
  };
}

/** Parses `/w/<workspaceId>` and `#k=...&e=...` capability URL fragments without network leaks. */
export async function parseShareFragment(
  pathname: string,
  hash: string,
): Promise<WorkspaceSecrets | null> {
  const pathMatch = WORKSPACE_PATH_REGEX.exec(pathname);
  if (!pathMatch) {
    return null;
  }
  const workspaceId = pathMatch[1];

  const rawHash = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!rawHash) {
    return null;
  }
  const params = new URLSearchParams(rawHash);
  const aesKeyParam = params.get("k");
  if (!aesKeyParam) {
    return null;
  }

  let aesKeyBytes: Uint8Array;
  try {
    aesKeyBytes = base64UrlToBytes(aesKeyParam);
  } catch {
    return null;
  }
  if (aesKeyBytes.byteLength !== AES_KEY_BYTES) {
    return null;
  }

  const readToken = await deriveReadToken(aesKeyBytes, workspaceId);
  const readTokenHash = await sha256Hex(readToken);

  const editParam = params.get("e");
  if (editParam !== null && editParam.length > 0) {
    try {
      const editBytes = base64UrlToBytes(editParam);
      if (editBytes.byteLength === 0) {
        return null;
      }
    } catch {
      return null;
    }
    const editTokenHash = await sha256Hex(editParam);
    return {
      workspaceId,
      aesKeyBytes,
      aesKeyBase64Url: aesKeyParam,
      editToken: editParam,
      readToken,
      readTokenHash,
      editTokenHash,
      role: "editor",
    };
  }

  return {
    workspaceId,
    aesKeyBytes,
    aesKeyBase64Url: aesKeyParam,
    readToken,
    readTokenHash,
    role: "viewer",
  };
}

/** Builds capability URLs keeping `#k` and `#e` strictly inside the URL fragment. */
export function buildShareUrls(
  origin: string,
  secrets: WorkspaceSecrets,
): { editorUrl?: string; viewerUrl: string } {
  const cleanOrigin = origin.replace(/\/+$/, "");
  const basePath = `${cleanOrigin}/w/${secrets.workspaceId}`;
  const viewerUrl = `${basePath}#k=${secrets.aesKeyBase64Url}`;
  if (secrets.editToken) {
    return {
      editorUrl: `${basePath}#k=${secrets.aesKeyBase64Url}&e=${secrets.editToken}`,
      viewerUrl,
    };
  }
  return { viewerUrl };
}

async function importAesGcmKey(aesKeyBytes: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
  if (aesKeyBytes.byteLength !== AES_KEY_BYTES) {
    throw new RangeError(`Expected ${AES_KEY_BYTES}-byte AES key, got ${aesKeyBytes.byteLength}`);
  }
  return crypto.subtle.importKey(
    "raw",
    toArrayBuffer(aesKeyBytes),
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

export interface EncryptFrameOptions {
  aadContext?: string;
}

export interface DecryptFrameOptions {
  aadContext?: string;
  maxOutputBytes?: number;
}

function buildFrameAad(
  workspaceId: string,
  frameKind: FrameKind,
  aadContext?: string,
): Uint8Array {
  const aadStr =
    aadContext !== undefined && aadContext.length > 0
      ? `${workspaceId}:${frameKind}:${aadContext}`
      : `${workspaceId}:${frameKind}`;
  return textEncoder.encode(aadStr);
}

async function pipeThroughStream(
  input: Uint8Array,
  stream: CompressionStream | DecompressionStream,
  maxOutputBytes?: number,
): Promise<Uint8Array> {
  let limitExceededError: Error | null = null;

  const writeAll = async (): Promise<void> => {
    const writer = stream.writable.getWriter();
    try {
      await writer.write(new Uint8Array(toArrayBuffer(input)));
      await writer.close();
    } catch (err) {
      if (limitExceededError) {
        return;
      }
      throw err;
    } finally {
      writer.releaseLock();
    }
  };

  const readAll = async (): Promise<Uint8Array> => {
    const reader = stream.readable.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (maxOutputBytes !== undefined && totalBytes + value.byteLength > maxOutputBytes) {
          limitExceededError = new RangeError(
            `Decompressed payload exceeds maximum ${maxOutputBytes} bytes`,
          );
          await reader.cancel(limitExceededError.message).catch(() => {});
          throw limitExceededError;
        }
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    const output = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return output;
  };

  const [readResult, writeResult] = await Promise.allSettled([readAll(), writeAll()]);
  if (readResult.status === "rejected") {
    throw readResult.reason;
  }
  if (writeResult.status === "rejected") {
    throw writeResult.reason;
  }
  return readResult.value;
}

/** Gzip-compresses plaintext and encrypts with AES-256-GCM (12-byte random IV + AAD). */
export async function encryptFrame(
  aesKeyBytes: Uint8Array,
  workspaceId: string,
  frameKind: FrameKind,
  plaintext: Uint8Array,
  options?: EncryptFrameOptions,
): Promise<Uint8Array> {
  if (!WORKSPACE_ID_REGEX.test(workspaceId)) {
    throw new Error("Invalid workspaceId format");
  }
  const compressed = await pipeThroughStream(plaintext, new CompressionStream("gzip"));
  const iv = crypto.getRandomValues(new Uint8Array(GCM_IV_BYTES));
  const key = await importAesGcmKey(aesKeyBytes, "encrypt");
  const additionalData = buildFrameAad(workspaceId, frameKind, options?.aadContext);

  const ciphertextBuffer = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: toArrayBuffer(additionalData),
    },
    key,
    toArrayBuffer(compressed),
  );

  const ciphertext = new Uint8Array(ciphertextBuffer);
  const out = new Uint8Array(GCM_IV_BYTES + ciphertext.byteLength);
  out.set(iv, 0);
  out.set(ciphertext, GCM_IV_BYTES);
  return out;
}

/** Verifies AES-256-GCM tag + AAD, decrypts, and gzip-decompresses a frame. */
export async function decryptFrame(
  aesKeyBytes: Uint8Array,
  workspaceId: string,
  frameKind: FrameKind,
  encrypted: Uint8Array,
  options?: DecryptFrameOptions,
): Promise<Uint8Array> {
  if (!WORKSPACE_ID_REGEX.test(workspaceId)) {
    throw new Error("Invalid workspaceId format");
  }
  if (encrypted.byteLength < GCM_IV_BYTES + GCM_TAG_BYTES) {
    throw new Error(
      `Encrypted frame too short: expected >= ${GCM_IV_BYTES + GCM_TAG_BYTES} bytes, got ${encrypted.byteLength}`,
    );
  }

  const iv = encrypted.slice(0, GCM_IV_BYTES);
  const ciphertext = encrypted.slice(GCM_IV_BYTES);
  const key = await importAesGcmKey(aesKeyBytes, "decrypt");
  const additionalData = buildFrameAad(workspaceId, frameKind, options?.aadContext);

  const compressedBuffer = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: toArrayBuffer(additionalData),
    },
    key,
    toArrayBuffer(ciphertext),
  );

  return pipeThroughStream(
    new Uint8Array(compressedBuffer),
    new DecompressionStream("gzip"),
    options?.maxOutputBytes,
  );
}
