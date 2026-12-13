import { SHA256_HEX_REGEX, WORKSPACE_ID_REGEX } from "@collab-ws/shared";
import { WorkspaceDO, type WorkerEnv } from "./workspace-do.js";

export { WorkspaceDO };

interface CreateWorkspaceBody {
  workspaceId?: unknown;
  readTokenHash?: unknown;
  editTokenHash?: unknown;
  turnstileToken?: unknown;
}

const WS_ROUTE_REGEX = /^\/api\/workspaces\/([^/]+)\/ws$/;
const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

function jsonResponse(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function verifyTurnstile(secretKey: string, token: string): Promise<boolean> {
  const res = await fetch(TURNSTILE_VERIFY_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      secret: secretKey,
      response: token,
    }),
  });
  if (!res.ok) {
    return false;
  }
  const data = (await res.json()) as { success?: boolean };
  return data.success === true;
}

async function handleCreateWorkspace(request: Request, env: WorkerEnv): Promise<Response> {
  let body: CreateWorkspaceBody;
  try {
    body = (await request.json()) as CreateWorkspaceBody;
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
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
    return jsonResponse({ ok: false, error: "Invalid workspaceId or token hashes" }, 400);
  }

  if (env.TURNSTILE_SECRET_KEY) {
    if (typeof body.turnstileToken !== "string" || body.turnstileToken.length === 0) {
      return jsonResponse({ ok: false, error: "Missing Turnstile token" }, 400);
    }
    const verified = await verifyTurnstile(env.TURNSTILE_SECRET_KEY, body.turnstileToken);
    if (!verified) {
      return jsonResponse({ ok: false, error: "Turnstile verification failed" }, 403);
    }
  }

  const stub = env.WORKSPACE_DO.get(env.WORKSPACE_DO.idFromName(body.workspaceId));
  const { created } = await stub.initWorkspace(
    body.readTokenHash,
    body.editTokenHash,
    body.workspaceId,
  );

  if (!created) {
    return jsonResponse({ ok: false, error: "Workspace already exists" }, 409);
  }

  return jsonResponse({ ok: true }, 201);
}

async function handleWebSocketUpgrade(
  request: Request,
  env: WorkerEnv,
  workspaceId: string,
): Promise<Response> {
  if (!WORKSPACE_ID_REGEX.test(workspaceId)) {
    return jsonResponse({ error: "Invalid workspaceId" }, 400);
  }
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return jsonResponse({ error: "Expected WebSocket upgrade" }, 426);
  }

  const stub = env.WORKSPACE_DO.get(env.WORKSPACE_DO.idFromName(workspaceId));
  if (!(await stub.exists())) {
    return jsonResponse({ error: "Workspace not found" }, 404);
  }

  return stub.fetch(request);
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/workspaces") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405);
      }
      return handleCreateWorkspace(request, env);
    }

    const wsMatch = WS_ROUTE_REGEX.exec(url.pathname);
    if (wsMatch) {
      if (request.method !== "GET") {
        return jsonResponse({ error: "Method not allowed" }, 405);
      }
      return handleWebSocketUpgrade(request, env, wsMatch[1]);
    }

    if (url.pathname.startsWith("/api/")) {
      return jsonResponse({ error: "Not found" }, 404);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Not Found", { status: 404 });
  },
};
