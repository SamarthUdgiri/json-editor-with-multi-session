import { SHA256_HEX_REGEX, WORKSPACE_ID_REGEX } from "@collab-ws/shared";
import { describe, expect, it } from "vitest";
import {
  buildShareUrls,
  decryptFrame,
  deriveReadToken,
  encryptFrame,
  generateWorkspaceSecrets,
  parseShareFragment,
  sha256Hex,
} from "../../src/crypto/e2ee.js";

describe("E2EE Web Crypto + gzip layer", () => {
  it("generates valid 22-char workspaceId, 32-byte key, and 64-char SHA-256 hex hashes", async () => {
    const secrets = await generateWorkspaceSecrets();

    expect(WORKSPACE_ID_REGEX.test(secrets.workspaceId)).toBe(true);
    expect(secrets.aesKeyBytes).toBeInstanceOf(Uint8Array);
    expect(secrets.aesKeyBytes.byteLength).toBe(32);
    expect(secrets.aesKeyBase64Url.length).toBeGreaterThanOrEqual(43);
    expect(secrets.editToken.length).toBeGreaterThanOrEqual(43);
    expect(secrets.readToken.length).toBeGreaterThanOrEqual(43);
    expect(SHA256_HEX_REGEX.test(secrets.readTokenHash)).toBe(true);
    expect(SHA256_HEX_REGEX.test(secrets.editTokenHash)).toBe(true);
    expect(secrets.readTokenHash).not.toBe(secrets.editTokenHash);
    expect(secrets.role).toBe("editor");

    expect(await sha256Hex(secrets.readToken)).toBe(secrets.readTokenHash);
    expect(await sha256Hex(secrets.editToken)).toBe(secrets.editTokenHash);
  });

  it("derives deterministic readToken via HKDF-SHA-256 bound to workspaceId", async () => {
    const secrets = await generateWorkspaceSecrets();
    const derivedSame = await deriveReadToken(secrets.aesKeyBytes, secrets.workspaceId);
    expect(derivedSame).toBe(secrets.readToken);

    const otherId =
      secrets.workspaceId === "AAAAAAAAAAAAAAAAAAAAAA"
        ? "BBBBBBBBBBBBBBBBBBBBBB"
        : "AAAAAAAAAAAAAAAAAAAAAA";
    const derivedOther = await deriveReadToken(secrets.aesKeyBytes, otherId);
    expect(derivedOther).not.toBe(secrets.readToken);
  });

  it("builds Share URLs with #k and #e strictly in the URL fragment", async () => {
    const secrets = await generateWorkspaceSecrets();
    const { editorUrl, viewerUrl } = buildShareUrls("https://pad.example.com/", secrets);

    expect(editorUrl).toBeDefined();
    const parsedEditor = new URL(editorUrl!);
    const parsedViewer = new URL(viewerUrl);

    expect(parsedEditor.pathname).toBe(`/w/${secrets.workspaceId}`);
    expect(parsedEditor.search).toBe("");
    expect(parsedViewer.pathname).toBe(`/w/${secrets.workspaceId}`);
    expect(parsedViewer.search).toBe("");

    const editorFrag = new URLSearchParams(parsedEditor.hash.slice(1));
    expect(editorFrag.get("k")).toBe(secrets.aesKeyBase64Url);
    expect(editorFrag.get("e")).toBe(secrets.editToken);

    const viewerFrag = new URLSearchParams(parsedViewer.hash.slice(1));
    expect(viewerFrag.get("k")).toBe(secrets.aesKeyBase64Url);
    expect(viewerFrag.get("e")).toBeNull();
  });

  it("parses #k+#e as editor and #k alone as viewer, returning null on invalid input", async () => {
    const secrets = await generateWorkspaceSecrets();
    const { editorUrl, viewerUrl } = buildShareUrls("https://pad.example.com", secrets);

    const ed = new URL(editorUrl!);
    const parsedEditor = await parseShareFragment(ed.pathname, ed.hash);
    expect(parsedEditor).not.toBeNull();
    expect(parsedEditor!.role).toBe("editor");
    expect(parsedEditor!.workspaceId).toBe(secrets.workspaceId);
    expect(parsedEditor!.aesKeyBytes).toEqual(secrets.aesKeyBytes);
    expect(parsedEditor!.readTokenHash).toBe(secrets.readTokenHash);
    expect(parsedEditor!.editTokenHash).toBe(secrets.editTokenHash);

    const vw = new URL(viewerUrl);
    const parsedViewer = await parseShareFragment(vw.pathname, vw.hash);
    expect(parsedViewer).not.toBeNull();
    expect(parsedViewer!.role).toBe("viewer");
    expect(parsedViewer!.editToken).toBeUndefined();
    expect(parsedViewer!.editTokenHash).toBeUndefined();
    expect(parsedViewer!.readTokenHash).toBe(secrets.readTokenHash);

    expect(await parseShareFragment("/", ed.hash)).toBeNull();
    expect(await parseShareFragment("/w/short", ed.hash)).toBeNull();
    expect(await parseShareFragment(ed.pathname, "")).toBeNull();
    expect(await parseShareFragment(ed.pathname, "#k=bad")).toBeNull();
  });

  it("roundtrips gzip + AES-256-GCM frames and enforces key, workspaceId, frameKind AAD, and tag integrity", async () => {
    const secrets = await generateWorkspaceSecrets();
    const plaintext = Uint8Array.from(
      new TextEncoder().encode(JSON.stringify({ hello: "world", repeated: "x".repeat(500) })),
    );

    const encryptedA = await encryptFrame(
      secrets.aesKeyBytes,
      secrets.workspaceId,
      "update",
      plaintext,
    );
    const encryptedB = await encryptFrame(
      secrets.aesKeyBytes,
      secrets.workspaceId,
      "update",
      plaintext,
    );

    // Fresh 12-byte random IV on every encryption
    expect(encryptedA.subarray(0, 12)).not.toEqual(encryptedB.subarray(0, 12));
    // Gzipped + encrypted should be much smaller than 500-byte repeated plaintext
    expect(encryptedA.byteLength).toBeLessThan(plaintext.byteLength);

    const decrypted = await decryptFrame(
      secrets.aesKeyBytes,
      secrets.workspaceId,
      "update",
      encryptedA,
    );
    expect(decrypted).toEqual(plaintext);

    // Wrong key
    const otherSecrets = await generateWorkspaceSecrets();
    await expect(
      decryptFrame(otherSecrets.aesKeyBytes, secrets.workspaceId, "update", encryptedA),
    ).rejects.toThrow();

    // Wrong workspaceId in AAD
    await expect(
      decryptFrame(secrets.aesKeyBytes, otherSecrets.workspaceId, "update", encryptedA),
    ).rejects.toThrow();

    // Wrong frameKind in AAD
    await expect(
      decryptFrame(secrets.aesKeyBytes, secrets.workspaceId, "checkpoint", encryptedA),
    ).rejects.toThrow();

    // Tampered ciphertext byte
    const tampered = encryptedA.slice();
    tampered[tampered.byteLength - 1] ^= 0xff;
    await expect(
      decryptFrame(secrets.aesKeyBytes, secrets.workspaceId, "update", tampered),
    ).rejects.toThrow();

    // Truncated payload
    await expect(
      decryptFrame(secrets.aesKeyBytes, secrets.workspaceId, "update", new Uint8Array(10)),
    ).rejects.toThrow();
  });

  it("enforces optional aadContext binding and aborts gzip decompression exceeding maxOutputBytes", async () => {
    const secrets = await generateWorkspaceSecrets();
    const zeros = new Uint8Array(64 * 1024); // compresses to < 1 KiB
    const encrypted = await encryptFrame(
      secrets.aesKeyBytes,
      secrets.workspaceId,
      "awareness",
      zeros,
      { aadContext: "ctx-1" },
    );
    expect(encrypted.byteLength).toBeLessThan(1024);

    // Mismatched aadContext fails GCM auth
    await expect(
      decryptFrame(secrets.aesKeyBytes, secrets.workspaceId, "awareness", encrypted, {
        aadContext: "ctx-2",
      }),
    ).rejects.toThrow();

    // Missing aadContext fails GCM auth
    await expect(
      decryptFrame(secrets.aesKeyBytes, secrets.workspaceId, "awareness", encrypted),
    ).rejects.toThrow();

    // Exceeding maxOutputBytes aborts decompression without returning full buffer
    await expect(
      decryptFrame(secrets.aesKeyBytes, secrets.workspaceId, "awareness", encrypted, {
        aadContext: "ctx-1",
        maxOutputBytes: 4096,
      }),
    ).rejects.toThrow(/exceeds maximum/i);

    // Exceeding maxOutputBytes aborts decompression on large compressible (1 MiB) payloads too
    const oneMegZeros = new Uint8Array(1024 * 1024);
    const encOneMeg = await encryptFrame(
      secrets.aesKeyBytes,
      secrets.workspaceId,
      "awareness",
      oneMegZeros,
    );
    expect(encOneMeg.byteLength).toBeLessThan(4096);
    await expect(
      decryptFrame(secrets.aesKeyBytes, secrets.workspaceId, "awareness", encOneMeg, {
        maxOutputBytes: 4096,
      }),
    ).rejects.toThrow(/exceeds maximum/i);

    // Within maxOutputBytes succeeds
    const ok = await decryptFrame(
      secrets.aesKeyBytes,
      secrets.workspaceId,
      "awareness",
      encrypted,
      {
        aadContext: "ctx-1",
        maxOutputBytes: 64 * 1024,
      },
    );
    expect(ok.byteLength).toBe(64 * 1024);
  });
});
