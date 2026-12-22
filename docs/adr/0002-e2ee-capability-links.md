# 0002: Zero-Knowledge E2EE Capability Links with First-Frame WebSocket Auth

Status: accepted

## Context

Software engineers frequently paste sensitive API responses, schemas, configuration files, and internal runbooks into collaborative editors. Requiring user accounts adds friction, whereas plain unencrypted room IDs expose payloads to server logs, proxies, and storage inspection.

## Decision

Workspaces use capability Share Links where secrets stay strictly in the URL `#fragment` (never transmitted in HTTP paths, query strings, `Referer` headers, or logs):

- Editor Link: `/w/<workspaceId>#k=<base64url(aesKey256)>&e=<base64url(editToken256)>`
- Viewer Link: `/w/<workspaceId>#k=<base64url(aesKey256)>`

The client derives `readToken = HKDF-SHA-256(ikm=aesKey, salt=workspaceId, info="collab-ws-read-auth-v1", len=32)` locally. On `POST /api/workspaces`, only `SHA-256(readToken)` and `SHA-256(editToken)` are stored by the Durable Object. WebSocket connections upgrade at `/api/workspaces/<workspaceId>/ws` with no secrets in the URL; the client authenticates in the first WebSocket text frame (`auth`), and the DO validates token hashes in constant time (`crypto.subtle.timingSafeEqual`) before persisting `{ authenticated, role, clientId }` via `ws.serializeAttachment()`. All payloads are gzip-compressed and encrypted with AES-256-GCM (random 12-byte IV, AAD `UTF8("${workspaceId}:${frameKind}")`). Local browser offline persistence uses a custom AES-GCM encrypted IndexedDB store rather than plaintext `y-indexeddb`.

## Considered Options

- **TLS + Unguessable Room IDs + Optional Passphrase:** Simpler server storage, but server and storage administrators can read plaintext Documents.
- **Query-String Tokens + Stock `y-indexeddb`:** Leaks secrets into HTTP/proxy logs and persists unencrypted plaintext on local browser disk.

## Consequences

Cloudflare never sees encryption keys or plaintext content, Viewers are cryptographically and server-side prevented from mutating DO state, and browser disk cache remains encrypted at rest. Recovery is impossible if the Share Link `#k` fragment is lost, and server-side full-text search across Workspaces is intentionally unsupported.
