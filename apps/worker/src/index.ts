import { SHA256_HEX_REGEX, WORKSPACE_ID_REGEX } from "@collab-ws/shared";
import { WorkspaceDO, type WorkerEnv } from "./workspace-do.js";

export { WorkspaceDO };

interface CreateWorkspaceBody {
  workspaceId?: unknown;
  readTokenHash?: unknown;
  editTokenHash?: unknown;
  turnstileToken?: unknown;
  "cf-turnstile-response"?: unknown;
}

const WS_ROUTE_REGEX = /^\/api\/workspaces\/([^/]+)\/ws$/;
const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const EXPECTED_TURNSTILE_ACTION = "create_workspace";
const MAX_TURNSTILE_TOKEN_LENGTH = 2048;
const TURNSTILE_TIMEOUT_MS = 10_000;
const MAX_CREATE_BODY_BYTES = 4096;

function getTurnstileSecret(env: WorkerEnv): string | undefined {
  return env.TURNSTILE_SECRET_KEY || env.TURNSTILE_SECRET || undefined;
}

function getExpectedTurnstileHostnames(env: WorkerEnv): Set<string> {
  const raw = env.TURNSTILE_HOSTNAMES ?? env.TURNSTILE_HOSTNAME ?? "";
  return new Set(
    raw
      .split(",")
      .map((hostname) => hostname.trim().toLowerCase())
      .filter(Boolean),
  );
}

function buildCspHeader(env: WorkerEnv, allowEvalForSchemaWorker = false): string {
  const turnstileEnabled = Boolean(getTurnstileSecret(env));
  const turnstileOrigin = turnstileEnabled ? " https://challenges.cloudflare.com" : "";
  const frameSrc = turnstileEnabled ? "https://challenges.cloudflare.com" : "'none'";
  const unsafeEval = allowEvalForSchemaWorker ? " 'unsafe-eval'" : "";
  return [
    "default-src 'self'",
    `script-src 'self'${unsafeEval}${turnstileOrigin}`,
    "worker-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' ws: wss: https://generativelanguage.googleapis.com",
    `frame-src ${frameSrc}`,
    "object-src 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function withSecurityHeaders(
  response: Response,
  env: WorkerEnv,
  allowEvalForSchemaWorker = false,
): Response {
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", buildCspHeader(env, allowEvalForSchemaWorker));
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(payload: unknown, status: number, env?: WorkerEnv): Response {
  const res = new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
  return env ? withSecurityHeaders(res, env) : res;
}

async function verifyTurnstile(
  secretKey: string,
  token: string,
  request: Request,
  env: WorkerEnv,
): Promise<boolean> {
  const expectedHostnames = getExpectedTurnstileHostnames(env);
  if (
    expectedHostnames.size === 0 ||
    token.length === 0 ||
    token.length > MAX_TURNSTILE_TOKEN_LENGTH
  ) {
    return false;
  }

  const params = new URLSearchParams({
    secret: secretKey,
    response: token,
  });
  const remoteIp = request.headers.get("CF-Connecting-IP");
  if (remoteIp) {
    params.set("remoteip", remoteIp);
  }

  let data: { success?: unknown; action?: unknown; hostname?: unknown };
  try {
    const res = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
      body: params,
    });
    if (!res.ok) {
      return false;
    }
    data = (await res.json()) as { success?: unknown; action?: unknown; hostname?: unknown };
  } catch {
    return false;
  }

  if (data.success !== true) {
    return false;
  }
  if (data.action !== EXPECTED_TURNSTILE_ACTION) {
    return false;
  }
  if (typeof data.hostname !== "string" || !expectedHostnames.has(data.hostname.toLowerCase())) {
    return false;
  }
  return true;
}

async function readBodyTextWithLimit(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; status: 400 | 413; error: string }> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return { ok: false, status: 413, error: "Request body too large" };
    }
  }

  if (!request.body) {
    return { ok: true, text: "" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("Request body too large").catch(() => {});
        return { ok: false, status: 413, error: "Request body too large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, error: "Invalid request body" };
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

async function handleCreateWorkspace(request: Request, env: WorkerEnv): Promise<Response> {
  const bodyRead = await readBodyTextWithLimit(request, MAX_CREATE_BODY_BYTES);
  if (!bodyRead.ok) {
    return jsonResponse({ ok: false, error: bodyRead.error }, bodyRead.status, env);
  }
  const rawBody = bodyRead.text;

  let body: CreateWorkspaceBody;
  try {
    body = JSON.parse(rawBody) as CreateWorkspaceBody;
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400, env);
  }

  if (
    !body ||
    typeof body.workspaceId !== "string" ||
    !WORKSPACE_ID_REGEX.test(body.workspaceId) ||
    typeof body.readTokenHash !== "string" ||
    !SHA256_HEX_REGEX.test(body.readTokenHash) ||
    typeof body.editTokenHash !== "string" ||
    !SHA256_HEX_REGEX.test(body.editTokenHash)
  ) {
    return jsonResponse({ ok: false, error: "Invalid workspaceId or token hashes" }, 400, env);
  }

  const turnstileSecret = getTurnstileSecret(env);
  if (turnstileSecret) {
    const rawToken =
      body["cf-turnstile-response"] !== undefined
        ? body["cf-turnstile-response"]
        : body.turnstileToken;
    if (typeof rawToken !== "string" || rawToken.length === 0) {
      return jsonResponse({ ok: false, error: "Missing Turnstile token" }, 400, env);
    }
    if (rawToken.length > MAX_TURNSTILE_TOKEN_LENGTH) {
      return jsonResponse({ ok: false, error: "Turnstile verification failed" }, 403, env);
    }
    const verified = await verifyTurnstile(turnstileSecret, rawToken, request, env);
    if (!verified) {
      return jsonResponse({ ok: false, error: "Turnstile verification failed" }, 403, env);
    }
  } else if (env.ALLOW_UNAUTH_CREATE !== "1") {
    return jsonResponse(
      { ok: false, error: "Workspace creation requires Turnstile configuration" },
      503,
      env,
    );
  }

  try {
    const stub = env.WORKSPACE_DO.get(env.WORKSPACE_DO.idFromName(body.workspaceId));
    const { created } = await stub.initWorkspace(
      body.readTokenHash,
      body.editTokenHash,
      body.workspaceId,
    );

    if (!created) {
      return jsonResponse({ ok: false, error: "Workspace already exists" }, 409, env);
    }

    return jsonResponse({ ok: true }, 201, env);
  } catch {
    return jsonResponse({ ok: false, error: "Internal server error" }, 500, env);
  }
}

async function handleWebSocketUpgrade(
  request: Request,
  env: WorkerEnv,
  workspaceId: string,
): Promise<Response> {
  if (!WORKSPACE_ID_REGEX.test(workspaceId)) {
    return jsonResponse({ error: "Invalid workspaceId" }, 400, env);
  }
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return jsonResponse({ error: "Expected WebSocket upgrade" }, 426, env);
  }

  try {
    const stub = env.WORKSPACE_DO.get(env.WORKSPACE_DO.idFromName(workspaceId));
    if (!(await stub.exists())) {
      return jsonResponse({ error: "Workspace not found" }, 404, env);
    }

    return await stub.fetch(request);
  } catch {
    return jsonResponse({ error: "Internal server error" }, 500, env);
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/workspaces") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405, env);
      }
      return handleCreateWorkspace(request, env);
    }

    const wsMatch = WS_ROUTE_REGEX.exec(url.pathname);
    if (wsMatch) {
      if (request.method !== "GET") {
        return jsonResponse({ error: "Method not allowed" }, 405, env);
      }
      return handleWebSocketUpgrade(request, env, wsMatch[1]);
    }

    if (url.pathname.startsWith("/api/")) {
      return jsonResponse({ error: "Not found" }, 404, env);
    }

    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      const isSchemaWorkerAsset = /^\/assets\/json-schema\.worker-[A-Za-z0-9_-]+\.js$/.test(
        url.pathname,
      );
      return withSecurityHeaders(assetRes, env, isSchemaWorkerAsset);
    }
    return withSecurityHeaders(new Response("Not Found", { status: 404 }), env);
  },
};
