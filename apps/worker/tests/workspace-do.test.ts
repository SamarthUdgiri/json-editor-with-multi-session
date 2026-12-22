/// <reference types="@cloudflare/vitest-plugin/types" />
import {
  env,
  SELF,
  runDurableObjectAlarm,
  evictDurableObject,
  runInDurableObject,
} from "cloudflare:test";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  LIMITS,
  Opcode,
  encodeClientUpdate,
  decodeServerUpdate,
  encodeCheckpointFrame,
  decodeCheckpointFrame,
  encodeAwarenessFrame,
  decodeAwarenessFrame,
  encodeSnapshotCreateFrame,
  type ServerControlMessage,
} from "@collab-ws/shared";

const textEncoder = new TextEncoder();

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    textEncoder.encode(input),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function makeWorkspaceId(seed: string): string {
  // 22-char base64url string matching ^[A-Za-z0-9_-]{22}$
  return (seed + "AbCdEfGhIjKlMnOpQrStUvWxYz").slice(0, 22);
}

async function createWorkspaceViaApi(
  workspaceId: string,
  readToken = "read-secret-token-123",
  editToken = "edit-secret-token-456",
  turnstileToken?: string,
) {
  const readTokenHash = await sha256Hex(readToken);
  const editTokenHash = await sha256Hex(editToken);
  const res = await SELF.fetch("https://example.com/api/workspaces", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      workspaceId,
      readTokenHash,
      editTokenHash,
      ...(turnstileToken !== undefined ? { turnstileToken } : {}),
    }),
  });
  return { res, readToken, editToken, readTokenHash, editTokenHash };
}

class WsTestClient {
  readonly ws: WebSocket;
  private queue: Array<string | Uint8Array> = [];
  private waiters: Array<(msg: string | Uint8Array) => void> = [];
  private closedPromise: Promise<{ code: number; reason: string }>;

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.accept();
    const enqueue = (data: string | Uint8Array) => {
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(data);
      } else {
        this.queue.push(data);
      }
    };
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        enqueue(event.data);
      } else if (event.data instanceof ArrayBuffer) {
        enqueue(new Uint8Array(event.data));
      } else if (ArrayBuffer.isView(event.data)) {
        enqueue(
          new Uint8Array(
            event.data.buffer,
            event.data.byteOffset,
            event.data.byteLength,
          ),
        );
      } else if (event.data instanceof Blob) {
        void event.data
          .arrayBuffer()
          .then((buf) => enqueue(new Uint8Array(buf)));
      } else {
        throw new Error(
          `Unexpected WebSocket message data type: ${typeof event.data}`,
        );
      }
    });
    this.closedPromise = new Promise((resolve) => {
      ws.addEventListener("close", (event) => {
        resolve({ code: event.code, reason: event.reason });
      });
    });
  }

  nextMessage(timeoutMs = 3000): Promise<string | Uint8Array> {
    if (this.queue.length > 0) {
      return Promise.resolve(this.queue.shift()!);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(
          new Error(`Timed out waiting for WebSocket message (${timeoutMs}ms)`),
        );
      }, timeoutMs);
      const onMsg = (msg: string | Uint8Array) => {
        clearTimeout(timer);
        resolve(msg);
      };
      this.waiters.push(onMsg);
    });
  }

  async nextJson<
    T extends ServerControlMessage = ServerControlMessage,
  >(): Promise<T> {
    const msg = await this.nextMessage();
    if (typeof msg !== "string") {
      throw new Error(
        `Expected text JSON frame, got binary (${msg.byteLength} bytes)`,
      );
    }
    return JSON.parse(msg) as T;
  }

  async nextBinary(): Promise<Uint8Array> {
    const msg = await this.nextMessage();
    if (typeof msg === "string") {
      throw new Error(`Expected binary frame, got text: ${msg}`);
    }
    return msg;
  }

  waitForClose(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
    return Promise.race([
      this.closedPromise,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("Timed out waiting for WebSocket close")),
          timeoutMs,
        ),
      ),
    ]);
  }

  sendJson(payload: unknown): void {
    this.ws.send(JSON.stringify(payload));
  }

  sendBinary(bytes: Uint8Array): void {
    this.ws.send(bytes);
  }

  close(): void {
    try {
      this.ws.close(1000, "test done");
    } catch {
      // ignore if already closed
    }
  }
}

async function connectWs(workspaceId: string): Promise<WsTestClient> {
  const res = await SELF.fetch(
    `https://example.com/api/workspaces/${workspaceId}/ws`,
    {
      headers: { Upgrade: "websocket" },
    },
  );
  expect(res.status).toBe(101);
  expect(res.webSocket).toBeTruthy();
  return new WsTestClient(res.webSocket!);
}

async function authWs(
  workspaceId: string,
  readToken: string,
  editToken?: string,
  clientId = "client-1",
  sinceSeq = 0,
) {
  const client = await connectWs(workspaceId);
  client.sendJson({
    type: "auth",
    readToken,
    ...(editToken !== undefined ? { editToken } : {}),
    clientId,
    sinceSeq,
  });
  const authOk =
    await client.nextJson<Extract<ServerControlMessage, { type: "auth_ok" }>>();
  expect(authOk.type).toBe("auth_ok");
  return { client, authOk };
}

describe("WorkspaceDO & Worker Router", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("POST /api/workspaces validates payload, returns 201 then 409, and checks Turnstile when configured", async () => {
    const badRes = await SELF.fetch("https://example.com/api/workspaces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceId: "too-short",
        readTokenHash: "not-hex",
        editTokenHash: "not-hex",
      }),
    });
    expect(badRes.status).toBe(400);

    const wsId = makeWorkspaceId("ws_create_01");
    const first = await createWorkspaceViaApi(wsId);
    expect(first.res.status).toBe(201);
    expect(await first.res.json()).toEqual({ ok: true });

    const duplicate = await createWorkspaceViaApi(wsId);
    expect(duplicate.res.status).toBe(409);

    // Verify Turnstile enforcement when TURNSTILE_SECRET_KEY is bound
    const workerModule = await import("../src/index.js");
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: false }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            action: "create_workspace",
            hostname: "jsoneditor.samarthudgiri.in",
          }),
          { status: 200 },
        ),
      );

    const turnstileEnv = {
      ...env,
      TURNSTILE_SECRET_KEY: "test-turnstile-secret",
    };

    const wsTurnstileFail = makeWorkspaceId("ws_turnstile_1");
    const failRes = await workerModule.default.fetch(
      new Request("https://example.com/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: wsTurnstileFail,
          readTokenHash: first.readTokenHash,
          editTokenHash: first.editTokenHash,
          turnstileToken: "bad-token",
        }),
      }),
      turnstileEnv,
    );
    expect(failRes.status).toBe(403);

    const wsTurnstilePass = makeWorkspaceId("ws_turnstile_2");
    const passRes = await workerModule.default.fetch(
      new Request("https://example.com/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: wsTurnstilePass,
          readTokenHash: first.readTokenHash,
          editTokenHash: first.editTokenHash,
          turnstileToken: "good-token",
        }),
      }),
      turnstileEnv,
    );
    expect(passRes.status).toBe(201);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("returns 404 on uninitialized GET /api/workspaces/:id/ws without initializing SQLite tables or alarms", async () => {
    const missingId = makeWorkspaceId("ws_missing_01");
    const res = await SELF.fetch(
      `https://example.com/api/workspaces/${missingId}/ws`,
      {
        headers: { Upgrade: "websocket" },
      },
    );
    expect(res.status).toBe(404);

    const id = env.WORKSPACE_DO.idFromName(missingId);
    const stub = env.WORKSPACE_DO.get(id);
    const inspection = await runInDurableObject(
      stub,
      async (_instance, state) => {
        const tables = state.storage.sql
          .exec<{
            name: string;
          }>("SELECT name FROM sqlite_master WHERE type = 'table'")
          .toArray();
        const alarm = await state.storage.getAlarm();
        return { tables, alarm };
      },
    );
    expect(inspection.tables).toEqual([]);
    expect(inspection.alarm).toBeNull();
  });

  it("fails closed when TURNSTILE_SECRET_KEY and ALLOW_UNAUTH_CREATE are unset, and checks Turnstile hostname & remoteip", async () => {
    const workerModule = await import("../src/index.js");
    const wsId = makeWorkspaceId("ws_fail_closed");
    const readTokenHash = await sha256Hex("r1");
    const editTokenHash = await sha256Hex("e1");

    const failClosedEnv = {
      ...env,
      TURNSTILE_SECRET_KEY: undefined,
      ALLOW_UNAUTH_CREATE: undefined,
    };
    const closedRes = await workerModule.default.fetch(
      new Request("https://example.com/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: wsId,
          readTokenHash,
          editTokenHash,
        }),
      }),
      failClosedEnv,
    );
    expect(closedRes.status).toBe(503);

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            action: "create_workspace",
            hostname: "evil.example",
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            action: "create_workspace",
            hostname: "jsoneditor.samarthudgiri.in",
          }),
          { status: 200 },
        ),
      );

    const turnstileEnv = {
      ...env,
      TURNSTILE_SECRET_KEY: "test-secret",
    };

    const wrongHostRes = await workerModule.default.fetch(
      new Request("https://example.com/api/workspaces", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "203.0.113.10",
        },
        body: JSON.stringify({
          workspaceId: makeWorkspaceId("ws_host_bad_1"),
          readTokenHash,
          editTokenHash,
          turnstileToken: "tok-wrong-host",
        }),
      }),
      turnstileEnv,
    );
    expect(wrongHostRes.status).toBe(403);
    const firstCallInit = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    expect(String(firstCallInit.body)).toContain("remoteip=203.0.113.10");
    expect(firstCallInit.signal).toBeInstanceOf(AbortSignal);

    const okRes = await workerModule.default.fetch(
      new Request("https://jsoneditor.samarthudgiri.in/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: makeWorkspaceId("ws_host_ok_01"),
          readTokenHash,
          editTokenHash,
          "cf-turnstile-response": "tok-ok",
        }),
      }),
      turnstileEnv,
    );
    expect(okRes.status).toBe(201);
    expect(okRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(okRes.headers.get("X-Frame-Options")).toBe("DENY");
    expect(okRes.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(okRes.headers.get("Content-Security-Policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(okRes.headers.get("Content-Security-Policy")).not.toContain(
      "'unsafe-eval'",
    );

    // Rejects wrong or missing action, missing hostname, non-JSON body, oversized token, and empty TURNSTILE_HOSTNAMES
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          action: "wrong_action",
          hostname: "jsoneditor.samarthudgiri.in",
        }),
        { status: 200 },
      ),
    );
    const badActionRes = await workerModule.default.fetch(
      new Request("https://jsoneditor.samarthudgiri.in/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: makeWorkspaceId("ws_bad_act_1"),
          readTokenHash,
          editTokenHash,
          turnstileToken: "tok-bad-action",
        }),
      }),
      turnstileEnv,
    );
    expect(badActionRes.status).toBe(403);

    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          action: "create_workspace",
        }),
        { status: 200 },
      ),
    );
    const missingHostRes = await workerModule.default.fetch(
      new Request("https://jsoneditor.samarthudgiri.in/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: makeWorkspaceId("ws_no_host_1"),
          readTokenHash,
          editTokenHash,
          turnstileToken: "tok-missing-host",
        }),
      }),
      turnstileEnv,
    );
    expect(missingHostRes.status).toBe(403);

    fetchSpy.mockResolvedValueOnce(new Response("not-json", { status: 200 }));
    const nonJsonRes = await workerModule.default.fetch(
      new Request("https://jsoneditor.samarthudgiri.in/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: makeWorkspaceId("ws_bad_json1"),
          readTokenHash,
          editTokenHash,
          turnstileToken: "tok-non-json",
        }),
      }),
      turnstileEnv,
    );
    expect(nonJsonRes.status).toBe(403);

    const callsBeforeSkipChecks = fetchSpy.mock.calls.length;
    const oversizedTokenRes = await workerModule.default.fetch(
      new Request("https://jsoneditor.samarthudgiri.in/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: makeWorkspaceId("ws_big_tok_1"),
          readTokenHash,
          editTokenHash,
          turnstileToken: "x".repeat(2049),
        }),
      }),
      turnstileEnv,
    );
    expect(oversizedTokenRes.status).toBe(403);
    expect(fetchSpy.mock.calls.length).toBe(callsBeforeSkipChecks);

    const emptyHostAllowlistRes = await workerModule.default.fetch(
      new Request("https://jsoneditor.samarthudgiri.in/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: makeWorkspaceId("ws_empty_hl1"),
          readTokenHash,
          editTokenHash,
          turnstileToken: "tok-empty-allowlist",
        }),
      }),
      { ...turnstileEnv, TURNSTILE_HOSTNAMES: "" },
    );
    expect(emptyHostAllowlistRes.status).toBe(403);
    expect(fetchSpy.mock.calls.length).toBe(callsBeforeSkipChecks);

    // Turnstile network failure returns structured 403 JSON instead of throwing
    fetchSpy.mockRejectedValueOnce(new Error("network down"));
    const netErrRes = await workerModule.default.fetch(
      new Request("https://example.com/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: makeWorkspaceId("ws_turn_err_1"),
          readTokenHash,
          editTokenHash,
          turnstileToken: "tok-net-err",
        }),
      }),
      turnstileEnv,
    );
    expect(netErrRes.status).toBe(403);

    // Chunked streaming body without Content-Length exceeding 4096 bytes aborts with 413
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(3000).fill(97));
        controller.enqueue(new Uint8Array(3000).fill(97));
        controller.close();
      },
    });
    const chunkedRes = await workerModule.default.fetch(
      new Request("https://example.com/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: stream,
      }),
      env,
    );
    expect(chunkedRes.status).toBe(413);

    // Asset CSP: main HTML keeps strict script-src 'self'; json-schema.worker asset permits 'unsafe-eval' for Ajv
    const mockAssets = {
      fetch: vi.fn(async () => new Response("console.log(1)", { status: 200 })),
    } as unknown as Fetcher;
    const assetsEnv = { ...env, ASSETS: mockAssets };
    const htmlAssetRes = await workerModule.default.fetch(
      new Request("https://example.com/"),
      assetsEnv,
    );
    expect(htmlAssetRes.headers.get("Content-Security-Policy")).not.toContain(
      "'unsafe-eval'",
    );
    const schemaWorkerRes = await workerModule.default.fetch(
      new Request("https://example.com/assets/json-schema.worker-DZURiP09.js"),
      assetsEnv,
    );
    expect(schemaWorkerRes.headers.get("Content-Security-Policy")).toContain(
      "'unsafe-eval'",
    );
  });

  it("caps POST /api/workspaces body size, auth clientId length, and 0x03 awareness size/rate", async () => {
    const oversizedCreate = await SELF.fetch(
      "https://example.com/api/workspaces",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ padding: "x".repeat(5000) }),
      },
    );
    expect(oversizedCreate.status).toBe(413);

    const wsId = makeWorkspaceId("ws_bounds_01");
    const { readToken, editToken } = await createWorkspaceViaApi(wsId);

    // Reject clientId > 128 chars
    const longClientWs = await connectWs(wsId);
    longClientWs.sendJson({
      type: "auth",
      readToken,
      clientId: "c".repeat(129),
      sinceSeq: 0,
    });
    expect(await longClientWs.nextJson()).toMatchObject({
      type: "error",
      code: "UNAUTHORIZED",
    });
    expect((await longClientWs.waitForClose()).code).toBe(4001);

    const { client: editor } = await authWs(
      wsId,
      readToken,
      editToken,
      "ed-bounds",
      0,
    );
    await editor.nextJson(); // sync_complete
    const { client: viewer } = await authWs(
      wsId,
      readToken,
      undefined,
      "vw-bounds",
      0,
    );
    await viewer.nextJson(); // sync_complete

    // Oversized 0x03 awareness from Viewer is rejected with PAYLOAD_TOO_LARGE
    viewer.sendBinary(
      encodeAwarenessFrame(new Uint8Array(LIMITS.MAX_AWARENESS_BYTES + 1)),
    );
    expect(await viewer.nextJson()).toMatchObject({
      type: "error",
      code: "PAYLOAD_TOO_LARGE",
    });

    // Rapid 0x03 awareness flood hits per-socket rate limit
    let rateLimited = false;
    for (let i = 0; i < 25; i++) {
      viewer.sendBinary(encodeAwarenessFrame(new Uint8Array([i & 0xff])));
    }
    for (let i = 0; i < 25; i++) {
      const msg = await viewer.nextJson();
      if (msg.type === "error" && msg.code === "LIMIT_EXCEEDED") {
        rateLimited = true;
        break;
      }
    }
    expect(rateLimited).toBe(true);

    editor.close();
    viewer.close();
  });

  it("enforces WS first-frame auth with constant-time token checks and Editor/Viewer roles", async () => {
    const wsId = makeWorkspaceId("ws_auth_01");
    const { readToken, editToken } = await createWorkspaceViaApi(wsId);

    // Wrong readToken closes with 4001
    const badClient = await connectWs(wsId);
    badClient.sendJson({
      type: "auth",
      readToken: "wrong-read-token",
      clientId: "bad-1",
      sinceSeq: 0,
    });
    const errMsg = await badClient.nextJson();
    expect(errMsg).toMatchObject({ type: "error", code: "UNAUTHORIZED" });
    const closeEvt = await badClient.waitForClose();
    expect(closeEvt.code).toBe(4001);

    // Unauthenticated binary frame closes with 4001
    const unauthBinClient = await connectWs(wsId);
    unauthBinClient.sendBinary(encodeClientUpdate(new Uint8Array([1, 2, 3])));
    expect(await unauthBinClient.nextJson()).toMatchObject({
      type: "error",
      code: "UNAUTHORIZED",
    });
    expect((await unauthBinClient.waitForClose()).code).toBe(4001);

    // Valid readToken without editToken -> viewer
    const viewerSession = await authWs(
      wsId,
      readToken,
      undefined,
      "viewer-1",
      0,
    );
    expect(viewerSession.authOk.role).toBe("viewer");
    expect(await viewerSession.client.nextJson()).toEqual({
      type: "sync_complete",
      lastSeq: 0,
    });

    // Valid readToken + editToken -> editor
    const editorSession = await authWs(
      wsId,
      readToken,
      editToken,
      "editor-1",
      0,
    );
    expect(editorSession.authOk.role).toBe("editor");
    expect(editorSession.authOk.peerCount).toBe(2);
    expect(await editorSession.client.nextJson()).toEqual({
      type: "sync_complete",
      lastSeq: 0,
    });

    viewerSession.client.close();
    editorSession.client.close();
  });

  it("Review Focus #5: blocks Viewer privilege escalation on 0x01, 0x02, 0x04, and snapshot_delete with zero SQLite mutation", async () => {
    const wsId = makeWorkspaceId("ws_viewer_guard");
    const { readToken, editToken } = await createWorkspaceViaApi(wsId);

    // Editor creates initial update (seq=1) and snapshot
    const { client: editor } = await authWs(
      wsId,
      readToken,
      editToken,
      "editor-1",
      0,
    );
    await editor.nextJson(); // sync_complete

    editor.sendBinary(encodeClientUpdate(new Uint8Array([10, 20, 30])));
    const ack =
      await editor.nextJson<
        Extract<ServerControlMessage, { type: "update_ack" }>
      >();
    expect(ack.seq).toBe(1);

    editor.sendBinary(
      encodeSnapshotCreateFrame(
        "snap-1",
        new Uint8Array([1, 2]),
        new Uint8Array([3, 4]),
      ),
    );
    const snapSaved =
      await editor.nextJson<
        Extract<ServerControlMessage, { type: "snapshot_saved" }>
      >();
    expect(snapSaved.id).toBe("snap-1");

    // Viewer connects
    const { client: viewer, authOk: viewerAuth } = await authWs(
      wsId,
      readToken,
      undefined,
      "viewer-1",
      0,
    );
    expect(viewerAuth.role).toBe("viewer");
    expect(viewerAuth.lastSeq).toBe(1);
    const catchupFrame = await viewer.nextBinary();
    expect(decodeServerUpdate(catchupFrame).seq).toBe(1);
    expect(await viewer.nextJson()).toEqual({
      type: "sync_complete",
      lastSeq: 1,
    });

    // Viewer tries 0x01 update
    viewer.sendBinary(encodeClientUpdate(new Uint8Array([99, 98, 97])));
    expect(await viewer.nextJson()).toMatchObject({
      type: "error",
      code: "FORBIDDEN_READ_ONLY",
    });

    // Viewer tries 0x02 compact
    viewer.sendBinary(encodeCheckpointFrame(1, new Uint8Array([55, 66])));
    expect(await viewer.nextJson()).toMatchObject({
      type: "error",
      code: "FORBIDDEN_READ_ONLY",
    });

    // Viewer tries 0x04 snapshot_create
    viewer.sendBinary(
      encodeSnapshotCreateFrame(
        "snap-evil",
        new Uint8Array([1]),
        new Uint8Array([2]),
      ),
    );
    expect(await viewer.nextJson()).toMatchObject({
      type: "error",
      code: "FORBIDDEN_READ_ONLY",
    });

    // Viewer tries snapshot_delete
    viewer.sendJson({ type: "snapshot_delete", id: "snap-1" });
    expect(await viewer.nextJson()).toMatchObject({
      type: "error",
      code: "FORBIDDEN_READ_ONLY",
    });

    // Verify zero SQLite mutation via new connection
    const { client: checkClient, authOk: checkAuth } = await authWs(
      wsId,
      readToken,
      undefined,
      "checker",
      0,
    );
    expect(checkAuth.lastSeq).toBe(1);
    expect(checkAuth.checkpointSeq).toBe(0);
    await checkClient.nextBinary();
    await checkClient.nextJson(); // sync_complete
    checkClient.sendJson({ type: "snapshot_list" });
    const listRes =
      await checkClient.nextJson<
        Extract<ServerControlMessage, { type: "snapshot_list_res" }>
      >();
    expect(listRes.items).toHaveLength(1);
    expect(listRes.items[0].id).toBe("snap-1");

    editor.close();
    viewer.close();
    checkClient.close();
  });

  it("broadcasts updates, relays 0x03 awareness in-memory without persisting, and supports sinceSeq catch-up", async () => {
    const wsId = makeWorkspaceId("ws_relay_01");
    const { readToken, editToken } = await createWorkspaceViaApi(wsId);

    const { client: editor } = await authWs(
      wsId,
      readToken,
      editToken,
      "ed-1",
      0,
    );
    await editor.nextJson(); // sync_complete
    const { client: viewer } = await authWs(
      wsId,
      readToken,
      undefined,
      "vw-1",
      0,
    );
    await viewer.nextJson(); // sync_complete

    // Send update 1 & 2
    editor.sendBinary(encodeClientUpdate(new Uint8Array([1, 1, 1])));
    expect(
      (
        await editor.nextJson<
          Extract<ServerControlMessage, { type: "update_ack" }>
        >()
      ).seq,
    ).toBe(1);
    expect(decodeServerUpdate(await viewer.nextBinary())).toEqual({
      seq: 1,
      payload: new Uint8Array([1, 1, 1]),
    });

    editor.sendBinary(encodeClientUpdate(new Uint8Array([2, 2, 2])));
    expect(
      (
        await editor.nextJson<
          Extract<ServerControlMessage, { type: "update_ack" }>
        >()
      ).seq,
    ).toBe(2);
    expect(decodeServerUpdate(await viewer.nextBinary())).toEqual({
      seq: 2,
      payload: new Uint8Array([2, 2, 2]),
    });

    // Send awareness 0x03 from viewer -> relayed to editor, never stored in SQLite
    const awarenessPayload = new Uint8Array([7, 8, 9, 10]);
    viewer.sendBinary(encodeAwarenessFrame(awarenessPayload));
    expect(decodeAwarenessFrame(await editor.nextBinary())).toEqual(
      awarenessPayload,
    );

    // Ping/pong auto-response keepalive
    viewer.ws.send("ping");
    expect(await viewer.nextMessage()).toBe("pong");

    // Late joiner with sinceSeq = 1 gets only seq = 2 (no awareness frames persisted)
    const { client: late, authOk: lateAuth } = await authWs(
      wsId,
      readToken,
      undefined,
      "late-1",
      1,
    );
    expect(lateAuth.lastSeq).toBe(2);
    expect(lateAuth.deltaBytes).toBe(6);
    expect(decodeServerUpdate(await late.nextBinary())).toEqual({
      seq: 2,
      payload: new Uint8Array([2, 2, 2]),
    });
    expect(await late.nextJson()).toEqual({
      type: "sync_complete",
      lastSeq: 2,
    });

    editor.close();
    viewer.close();
    late.close();
  });

  it("Review Focus #1: preserves out-of-order/concurrent deltas > upToSeq across compaction", async () => {
    const wsId = makeWorkspaceId("ws_compact_race");
    const { readToken, editToken } = await createWorkspaceViaApi(wsId);

    const { client: editor } = await authWs(
      wsId,
      readToken,
      editToken,
      "ed-1",
      0,
    );
    await editor.nextJson(); // sync_complete

    for (const seqPayload of [[10], [20], [30]]) {
      editor.sendBinary(encodeClientUpdate(new Uint8Array(seqPayload)));
      await editor.nextJson();
    }

    // Compact upToSeq = 2 while seq = 3 exists
    const checkpointBytes = new Uint8Array([1, 2, 3, 4, 5]);
    editor.sendBinary(encodeCheckpointFrame(2, checkpointBytes));
    const compactAck =
      await editor.nextJson<
        Extract<ServerControlMessage, { type: "compact_ack" }>
      >();
    expect(compactAck).toEqual({
      type: "compact_ack",
      checkpointSeq: 2,
      checkpointBytes: 5,
      deltaBytes: 1,
    });

    // Newly connecting client from sinceSeq = 0 receives checkpoint 2 + delta 3
    const { client: joiner, authOk: joinerAuth } = await authWs(
      wsId,
      readToken,
      undefined,
      "joiner",
      0,
    );
    expect(joinerAuth.lastSeq).toBe(3);
    expect(joinerAuth.checkpointSeq).toBe(2);

    const cpFrame = await joiner.nextBinary();
    expect(decodeCheckpointFrame(cpFrame)).toEqual({
      upToSeq: 2,
      payload: checkpointBytes,
    });
    const deltaFrame = await joiner.nextBinary();
    expect(decodeServerUpdate(deltaFrame)).toEqual({
      seq: 3,
      payload: new Uint8Array([30]),
    });
    expect(await joiner.nextJson()).toEqual({
      type: "sync_complete",
      lastSeq: 3,
    });

    editor.close();
    joiner.close();
  });

  it("Review Focus #2: enforces 5 MB hard ceiling on updates while allowing shrinking compactions above 4 MB", async () => {
    const wsId = makeWorkspaceId("ws_cap_deadlock");
    const { readToken, editToken } = await createWorkspaceViaApi(wsId);

    const { client: editor } = await authWs(
      wsId,
      readToken,
      editToken,
      "ed-1",
      0,
    );
    await editor.nextJson(); // sync_complete

    // Upload 4.6 MB across two updates (under 5 MB hard ceiling, over 4 MB soft cap)
    const chunkA = new Uint8Array(2_400_000);
    chunkA[0] = 1;
    const chunkB = new Uint8Array(2_200_000);
    chunkB[0] = 2;

    editor.sendBinary(encodeClientUpdate(chunkA));
    expect(
      (
        await editor.nextJson<
          Extract<ServerControlMessage, { type: "update_ack" }>
        >()
      ).seq,
    ).toBe(1);

    editor.sendBinary(encodeClientUpdate(chunkB));
    expect(
      (
        await editor.nextJson<
          Extract<ServerControlMessage, { type: "update_ack" }>
        >()
      ).seq,
    ).toBe(2);

    // Update that would push total > 5 MB hard ceiling is rejected
    const tooBigUpdate = new Uint8Array(700_000);
    editor.sendBinary(encodeClientUpdate(tooBigUpdate));
    expect(await editor.nextJson()).toMatchObject({
      type: "error",
      code: "PAYLOAD_TOO_LARGE",
    });

    // Shrinking compaction (4.3 MB > 4 MB soft cap, but < 4.6 MB current total) MUST succeed
    const shrinkingCheckpoint = new Uint8Array(4_300_000);
    editor.sendBinary(encodeCheckpointFrame(2, shrinkingCheckpoint));
    const compactAck =
      await editor.nextJson<
        Extract<ServerControlMessage, { type: "compact_ack" }>
      >();
    expect(compactAck).toEqual({
      type: "compact_ack",
      checkpointSeq: 2,
      checkpointBytes: 4_300_000,
      deltaBytes: 0,
    });

    // Non-shrinking oversized checkpoint (> 4 MB AND >= current total) is rejected
    editor.sendBinary(encodeClientUpdate(new Uint8Array(100)));
    await editor.nextJson(); // ack seq 3
    editor.sendBinary(encodeCheckpointFrame(3, new Uint8Array(4_350_000)));
    expect(await editor.nextJson()).toMatchObject({
      type: "error",
      code: "PAYLOAD_TOO_LARGE",
    });

    editor.close();
  });

  it("Review Focus #5: preserves Editor and Viewer attachments across evictDurableObject", async () => {
    const wsId = makeWorkspaceId("ws_hibernation_01");
    const { readToken, editToken } = await createWorkspaceViaApi(wsId);

    const { client: editor } = await authWs(
      wsId,
      readToken,
      editToken,
      "ed-hib",
      0,
    );
    await editor.nextJson(); // sync_complete
    const { client: viewer } = await authWs(
      wsId,
      readToken,
      undefined,
      "vw-hib",
      0,
    );
    await viewer.nextJson(); // sync_complete

    const id = env.WORKSPACE_DO.idFromName(wsId);
    const stub = env.WORKSPACE_DO.get(id);
    await evictDurableObject(stub);

    // After eviction, Viewer is still blocked from writing
    viewer.sendBinary(encodeClientUpdate(new Uint8Array([1, 2, 3])));
    expect(await viewer.nextJson()).toMatchObject({
      type: "error",
      code: "FORBIDDEN_READ_ONLY",
    });

    // After eviction, Editor can still write and Viewer receives broadcast
    editor.sendBinary(encodeClientUpdate(new Uint8Array([4, 5, 6])));
    const ack =
      await editor.nextJson<
        Extract<ServerControlMessage, { type: "update_ack" }>
      >();
    expect(ack.seq).toBe(1);
    expect(decodeServerUpdate(await viewer.nextBinary())).toEqual({
      seq: 1,
      payload: new Uint8Array([4, 5, 6]),
    });

    editor.close();
    viewer.close();
  });

  it("enforces 20-snapshot / 4 MB snapshot cap, list/get/delete, and wipes SQLite on 30-day alarm", async () => {
    const wsId = makeWorkspaceId("ws_snaps_alarm");
    const { readToken, editToken } = await createWorkspaceViaApi(wsId);

    const { client: editor } = await authWs(
      wsId,
      readToken,
      editToken,
      "ed-snap",
      0,
    );
    await editor.nextJson(); // sync_complete

    // Create 20 small snapshots
    for (let i = 0; i < LIMITS.MAX_SNAPSHOTS; i++) {
      editor.sendBinary(
        encodeSnapshotCreateFrame(
          `snap-${i}`,
          new Uint8Array([i]),
          new Uint8Array([i, i]),
        ),
      );
      const saved =
        await editor.nextJson<
          Extract<ServerControlMessage, { type: "snapshot_saved" }>
        >();
      expect(saved.snapshotCount).toBe(i + 1);
    }

    // 21st snapshot hits MAX_SNAPSHOTS
    editor.sendBinary(
      encodeSnapshotCreateFrame(
        "snap-21",
        new Uint8Array([1]),
        new Uint8Array([2]),
      ),
    );
    expect(await editor.nextJson()).toMatchObject({
      type: "error",
      code: "LIMIT_EXCEEDED",
    });

    // Delete one snapshot, then try a snapshot exceeding 4 MB cap
    editor.sendJson({ type: "snapshot_delete", id: "snap-0" });
    expect(await editor.nextJson()).toEqual({ type: "snapshot_changed" });

    editor.sendBinary(
      encodeSnapshotCreateFrame(
        "snap-huge",
        new Uint8Array([1]),
        new Uint8Array(LIMITS.SNAPSHOT_TOTAL_BYTES),
      ),
    );
    expect(await editor.nextJson()).toMatchObject({
      type: "error",
      code: "PAYLOAD_TOO_LARGE",
    });

    // List and get remaining snapshot
    editor.sendJson({ type: "snapshot_list" });
    const list =
      await editor.nextJson<
        Extract<ServerControlMessage, { type: "snapshot_list_res" }>
      >();
    expect(list.items).toHaveLength(19);

    editor.sendJson({ type: "snapshot_get", id: "snap-1" });
    const got =
      await editor.nextJson<
        Extract<ServerControlMessage, { type: "snapshot_get_res" }>
      >();
    expect(got.id).toBe("snap-1");
    expect(got.metaBase64).toBeTruthy();
    expect(got.bodyBase64).toBeTruthy();

    editor.close();

    // Run 30-day inactivity alarm and verify SQLite wiped
    const id = env.WORKSPACE_DO.idFromName(wsId);
    const stub = env.WORKSPACE_DO.get(id);
    expect(await stub.exists()).toBe(true);
    const alarmRan = await runDurableObjectAlarm(stub);
    expect(alarmRan).toBe(true);
    expect(await stub.exists()).toBe(false);

    // Subsequent WS connection returns 404
    const resAfter = await SELF.fetch(
      `https://example.com/api/workspaces/${wsId}/ws`,
      {
        headers: { Upgrade: "websocket" },
      },
    );
    expect(resAfter.status).toBe(404);
  });

  it("blocks Viewer from terminating workspace and lets Editor terminate, notify peers, close with 4010, and wipe DO", async () => {
    const wsId = makeWorkspaceId("ws_terminate");
    const { readToken, editToken } = await createWorkspaceViaApi(wsId);

    const { client: editor } = await authWs(
      wsId,
      readToken,
      editToken,
      "ed-term",
      0,
    );
    await editor.nextJson(); // sync_complete

    const { client: viewer } = await authWs(
      wsId,
      readToken,
      undefined,
      "vw-term",
      0,
    );
    await viewer.nextJson(); // sync_complete

    // Viewer cannot terminate
    viewer.sendJson({ type: "workspace_terminate" });
    expect(await viewer.nextJson()).toMatchObject({
      type: "error",
      code: "FORBIDDEN_READ_ONLY",
    });

    const id = env.WORKSPACE_DO.idFromName(wsId);
    const stub = env.WORKSPACE_DO.get(id);
    expect(await stub.exists()).toBe(true);

    // Editor terminates workspace -> broadcasts workspace_terminated, closes all sockets with 4010, wipes SQLite
    editor.sendJson({ type: "workspace_terminate" });
    expect(await editor.nextJson()).toEqual({ type: "workspace_terminated" });
    expect(await viewer.nextJson()).toEqual({ type: "workspace_terminated" });
    expect((await editor.waitForClose()).code).toBe(4010);
    expect((await viewer.waitForClose()).code).toBe(4010);

    expect(await stub.exists()).toBe(false);

    const resAfter = await SELF.fetch(
      `https://example.com/api/workspaces/${wsId}/ws`,
      {
        headers: { Upgrade: "websocket" },
      },
    );
    expect(resAfter.status).toBe(404);
  });
});
