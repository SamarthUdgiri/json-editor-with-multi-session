# Collaborative JSON & Markdown Workspace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a zero-knowledge, end-to-end encrypted real-time collaborative developer workbench for `.json` and `.md` Documents on Cloudflare Workers Free and SQLite Durable Objects.

**Architecture:** Browser clients manage a multi-Document `Y.Doc` (CodeMirror 6 + `y-codemirror.next` + two-way `jsonc-parser` Tree/Table patching + StackEdit-class Unified Markdown preview) backed by an AES-256-GCM encrypted IndexedDB offline cache. Updates are gzip-compressed, encrypted client-side using a key kept solely in the URL `#fragment`, and synced via 100 ms batched binary frames to a single SQLite-backed `WorkspaceDO` using the Cloudflare WebSocket Hibernation API and client-driven Compaction Checkpoints.

**Tech Stack:** `npm` (Node 24), Cloudflare Workers + Workers Static Assets + SQLite Durable Objects (`@cloudflare/vite-plugin`, `wrangler`), `vitest@^4.1.0` + `@cloudflare/vitest-plugin` (`workerd`), React 19, TypeScript, Vite, Tailwind CSS, `react-resizable-panels`, `lucide-react`, CodeMirror 6 (`@codemirror/*`, `y-codemirror.next`), `yjs`, `y-protocols`, `@jsonquerylang/jsonquery`, `jsonc-parser`, `jsonrepair`, `jsondiffpatch`, `ajv` + `ajv-formats`, `unified` / `remark-gfm` / `remark-math` / `rehype-katex` / `rehype-sanitize` / `shiki` / `mermaid`, `@testing-library/react`, `fake-indexeddb`.

**Spec:** [docs/superpowers/specs/2026-12-13-collab-json-md-workspace-design.md](../specs/2026-12-13-collab-json-md-workspace-design.md)

---

## Global Constraints

- Zero-Knowledge E2EE: `#k` and `#e` never leave the URL `#fragment` into HTTP query params, HTTP headers, `Referer`, analytics, or logs.
- Crypto: Web Crypto API (`crypto.subtle`) + `CompressionStream`/`DecompressionStream` only; gzip + AES-256-GCM (12-byte random IV, AAD `UTF8("${workspaceId}:${frameKind}")`); `readToken = HKDF-SHA-256(aesKey, salt=workspaceId, info="collab-ws-read-auth-v1", 256-bit)`; constant-time SHA-256 hash comparison via `crypto.subtle.timingSafeEqual`.
- Cloudflare Workers Free + SQLite Durable Objects: `new_sqlite_classes: ["WorkspaceDO"]`, `compatibility_date: "2026-12-13"`, `observability.enabled: true`, `observability.traces.enabled: true`, WebSocket Hibernation API (`ws.serializeAttachment()` + `setWebSocketAutoResponse("ping", "pong")`).
- Guardrails: `4 MB` (`4 * 1024 * 1024`) checkpoint soft cap, `5 MB` (`5 * 1024 * 1024`) hard ceiling (shrinking compaction always permitted), `4 MB` snapshots total cap, max `25` Documents, max `20` Snapshots, `30`-day (`30 * 24 * 60 * 60 * 1000` ms) inactivity DO Alarm (`deleteAll()`), `100 ms` Yjs update batching (flush on `visibilitychange`/`pagehide`), `200 ms` awareness throttle (in-memory relay only, never written to SQLite).
- Local persistence: AES-256-GCM encrypted IndexedDB only (no plaintext `y-indexeddb`).
- Root route `/` opens a local-only scratchpad and mints zero Durable Objects until the user clicks "Create & Share".
- Package manager: `npm` (Node 24). Configure `wrangler.jsonc` with `*.workers.dev` enabled by default and a commented custom-subdomain `routes` block.

## Review Focus

1. **Compaction race & out-of-order delta preservation** — Compacting at `upToSeq = N` while deltas `N+1..M` exist on the DO must keep `N+1..M` intact so joining Collaborators converge cleanly (pinned in Task 3 and Task 5 tests).
2. **Storage cap deadlock prevention** — When a Workspace is at or near the `4 MB` / `5 MB` ceiling, uploading a Compaction Checkpoint smaller than `checkpoint_bytes + delta_bytes` must succeed so Editors can delete Documents to recover space (pinned in Task 3 tests).
3. **Markdown XSS injection** — `<script>`, `<img onerror=...>`, and `javascript:` links must be stripped by `rehype-sanitize` while preserving GFM tables, KaTeX math markup, and Mermaid code blocks (pinned in Task 9 tests).
4. **Malformed JSON resilience during live editing** — Broken JSON typed in Code view must never throw unhandled exceptions in Tree, Table, Query, Schema, or Compare views, must keep `Y.Text` untouched, and must recover cleanly via `jsonrepair` (pinned in Task 6, Task 7, and Task 8 tests).
5. **Hibernation eviction & Viewer privilege escalation** — After `evictDurableObject`, socket `{ authenticated, role, clientId }` must persist via `deserializeAttachment()`, and Viewers sending binary `0x01` / `0x02` / `0x04` or `snapshot_delete` frames must receive `FORBIDDEN_READ_ONLY` with zero SQLite mutation (pinned in Task 3 tests).

---

## File Structure

- **Shared (`src/shared/`)**
  - `src/shared/constants.ts` — App guardrails, crypto info string, regexes, error codes.
  - `src/shared/protocol.ts` — Binary opcodes (`0x01`–`0x04`), binary frame encoders/decoders, JSON control message types.
- **Worker & Durable Object (`worker/`)**
  - `worker/workspace-do.ts` — `WorkspaceDO` SQLite schema, RPC methods, WS hibernation handlers, compaction, snapshots, 30-day alarm.
  - `worker/index.ts` — Worker `fetch` router (`POST /api/workspaces`, `GET /api/workspaces/:id/ws`, Turnstile verification, SPA assets fallback).
- **Cryptography & Offline Storage (`src/crypto/`, `src/storage/`)**
  - `src/crypto/e2ee.ts` — Key/token generation, HKDF `readToken`, SHA-256 hex, gzip + AES-256-GCM frame encryption/decryption, `#fragment` parser & Share Link builder.
  - `src/storage/encrypted-idb.ts` — AES-256-GCM encrypted IndexedDB store (`collab-ws-e2ee-v1`) with `lastSyncedSeq`, checkpoint, and outbox queue.
- **Collaboration (`src/collab/`)**
  - `src/collab/workspace-doc.ts` — `WorkspaceDoc` wrapper over `Y.Doc` (`meta`, `documents`, schema bindings, snapshot serialize/restore).
  - `src/collab/sync-provider.ts` — `E2EESyncProvider` (WebSocket state machine, 100 ms update batching, 200 ms awareness throttle, offline outbox flush, jittered compaction, snapshot RPC).
- **JSON Engine (`src/json/`)**
  - `src/json/json-ops.ts` — Format (2/4 spaces), Minify, Repair (`jsonrepair`), recursive Sort Keys.
  - `src/json/json-patch.ts` — Two-way `jsonc-parser` source-offset edits (`editValueAtPath`, `renameKeyAtPath`, `insertAtPath`, `deleteAtPath`) applied to `Y.Text`.
  - `src/json/json-query.ts` — Safe `@jsonquerylang/jsonquery` wrapper with timing, count, and structured errors.
  - `src/json/json-schema.ts` — `ajv` + `ajv-formats` validation mapped via `jsonc-parser` AST offsets to line/column diagnostics.
  - `src/json/json-diff.ts` — `jsondiffpatch` semantic compare + per-path Apply patch generator.
- **Markdown Engine (`src/markdown/`)**
  - `src/markdown/pipeline.ts` — `unified` + `remark-gfm` + `remark-math` + `rehype-katex` + `rehype-sanitize` + lazy Shiki/Mermaid + TOC extraction + `data-source-line` mapping.
  - `src/markdown/export.ts` — `.md` and standalone `.html` exporters + print styling helper.
- **UI Components (`src/components/`)**
  - `src/components/CodeEditorPane.tsx` — CodeMirror 6 + `y-codemirror.next` live cursors + schema/syntax diagnostics.
  - `src/components/json/` — `JsonWorkbench.tsx`, `JsonTreeView.tsx`, `JsonTableView.tsx`, `JsonQueryDrawer.tsx`, `JsonSchemaDrawer.tsx`, `JsonCompareView.tsx`.
  - `src/components/markdown/` — `MarkdownWorkbench.tsx` (Split/Edit/Preview, formatting toolbar, line-mapped synced scroll, Outline drawer, export menu).
  - Shell & Modals — `HeaderBar.tsx`, `FileSidebar.tsx`, `ShareModal.tsx`, `SnapshotsModal.tsx`, `CommandPalette.tsx`, `StorageMeter.tsx`, `src/App.tsx`, `src/main.tsx`.
- **Tests (`tests/`)**
  - `tests/shared/`, `tests/crypto/`, `tests/worker/`, `tests/storage/`, `tests/collab/`, `tests/json/`, `tests/markdown/`, `tests/components/`, `tests/integration/`.

---

### Task 1: Project Scaffold, Cloudflare Config & Shared Constants

**Files:**
- Create: `package.json`
- Create: `wrangler.jsonc`
- Create: `vite.config.ts`
- Create: `vitest.config.ts`
- Create: `tsconfig.json`
- Create: `tsconfig.worker.json`
- Create: `index.html`
- Create: `src/index.css`
- Create: `src/shared/constants.ts`
- Test: `tests/shared/constants.test.ts`

**Interfaces:**
- Produces (`src/shared/constants.ts`):
  - `WORKSPACE_ID_REGEX: RegExp` (`^[A-Za-z0-9_-]{22}$`)
  - `SHA256_HEX_REGEX: RegExp` (`^[a-f0-9]{64}$`)
  - `HKDF_READ_AUTH_INFO: "collab-ws-read-auth-v1"`
  - `LIMITS`: `{ CHECKPOINT_SOFT_BYTES: 4194304, HARD_CEILING_BYTES: 5242880, SNAPSHOT_TOTAL_BYTES: 4194304, MAX_DOCUMENTS: 25, MAX_SNAPSHOTS: 20, INACTIVITY_TTL_MS: 2592000000, COMPACT_DELTA_COUNT: 100, COMPACT_DELTA_BYTES: 524288, UPDATE_BATCH_MS: 100, AWARENESS_THROTTLE_MS: 200 }`
  - `FrameKind`: `"update" | "checkpoint" | "awareness" | "snapshot"`
  - `WsErrorCode`: `"UNAUTHORIZED" | "FORBIDDEN_READ_ONLY" | "PAYLOAD_TOO_LARGE" | "INVALID_FRAME" | "NOT_FOUND" | "LIMIT_EXCEEDED"`

- [ ] **Step 1: Scaffold npm dependencies and Cloudflare/Vite/Vitest configuration**
  Install runtime and dev dependencies (`react@19`, `react-dom@19`, `@cloudflare/vite-plugin`, `wrangler`, `vitest@^4.1.0`, `@cloudflare/vitest-plugin`, `yjs`, `y-protocols`, `y-codemirror.next`, `codemirror`, `@codemirror/lang-json`, `@codemirror/lang-markdown`, `@codemirror/lint`, `@jsonquerylang/jsonquery`, `jsonc-parser`, `jsonrepair`, `jsondiffpatch`, `ajv`, `ajv-formats`, `unified`, `remark-parse`, `remark-gfm`, `remark-math`, `remark-rehype`, `rehype-katex`, `rehype-sanitize`, `shiki`, `mermaid`, `react-resizable-panels`, `lucide-react`, `tailwindcss`, `@tailwindcss/vite`, `@testing-library/react`, `@testing-library/jest-dom`, `jsdom`, `fake-indexeddb`).
  Configure `wrangler.jsonc` with `compatibility_date: "2026-12-13"`, `main: "worker/index.ts"`, `observability: { enabled: true, traces: { enabled: true } }`, `durable_objects.bindings` (`WORKSPACE_DO` -> `WorkspaceDO`), `migrations` (`new_sqlite_classes: ["WorkspaceDO"]`), `assets: { not_found_handling: "single-page-application", binding: "ASSETS" }`, and a commented `routes` custom-subdomain block.
  Configure `vitest.config.ts` with two projects: `unit` (jsdom environment for client/shared/component tests) and `worker` (`@cloudflare/vitest-plugin` reading `wrangler.jsonc` for `tests/worker/**` and `tests/integration/**`).

- [ ] **Step 2: Write the failing test** (`tests/shared/constants.test.ts`)
  Assert `LIMITS` exact byte/count/TTL/throttle numbers from Global Constraints, `WORKSPACE_ID_REGEX` accepts 22-char base64url and rejects shorter/invalid strings, and `SHA256_HEX_REGEX` accepts 64-char lowercase hex.

- [ ] **Step 3: Run test to verify it fails**
  Run: `npx vitest run --project unit tests/shared/constants.test.ts`
  Expected: FAIL (`src/shared/constants.ts` not found).

- [ ] **Step 4: Implement `src/shared/constants.ts`, `index.html`, and `src/index.css`**
  Export `WORKSPACE_ID_REGEX`, `SHA256_HEX_REGEX`, `HKDF_READ_AUTH_INFO`, `LIMITS`, `FrameKind`, and `WsErrorCode`. Add minimal Tailwind v4 `@import "tailwindcss";` and dark-first theme tokens in `src/index.css`.

- [ ] **Step 5: Run test to verify it passes**
  Run: `npx vitest run --project unit tests/shared/constants.test.ts`
  Expected: PASS.

- [ ] **Step 6: Commit**
  ```powershell
  git add package.json package-lock.json wrangler.jsonc vite.config.ts vitest.config.ts tsconfig.json tsconfig.worker.json index.html src/index.css src/shared/constants.ts tests/shared/constants.test.ts
  git commit -m "chore: scaffold project config, Cloudflare setup, and shared constants"
  ```

---

### Task 2: Binary Wire Protocol Codecs & Browser E2EE + Gzip Crypto Layer

**Files:**
- Create: `src/shared/protocol.ts`
- Create: `src/crypto/e2ee.ts`
- Test: `tests/shared/protocol.test.ts`
- Test: `tests/crypto/e2ee.test.ts`

**Interfaces:**
- Consumes: `src/shared/constants.ts` (`FrameKind`, `WsErrorCode`, `HKDF_READ_AUTH_INFO`, `WORKSPACE_ID_REGEX`)
- Produces (`src/shared/protocol.ts`):
  - `Opcode`: `{ UPDATE: 0x01, CHECKPOINT: 0x02, AWARENESS: 0x03, SNAPSHOT_CREATE: 0x04 }`
  - `ClientControlMessage` & `ServerControlMessage` union types (`auth`, `auth_ok`, `sync_complete`, `update_ack`, `compact_ack`, `snapshot_list`, `snapshot_list_res`, `snapshot_get`, `snapshot_get_res`, `snapshot_delete`, `snapshot_saved`, `snapshot_changed`, `error`)
  - `encodeClientUpdate(payload: Uint8Array): Uint8Array` / `decodeClientUpdate(frame: Uint8Array): Uint8Array`
  - `encodeServerUpdate(seq: number, payload: Uint8Array): Uint8Array` / `decodeServerUpdate(frame: Uint8Array): { seq: number; payload: Uint8Array }`
  - `encodeCheckpointFrame(upToSeq: number, payload: Uint8Array): Uint8Array` / `decodeCheckpointFrame(frame: Uint8Array): { upToSeq: number; payload: Uint8Array }`
  - `encodeAwarenessFrame(payload: Uint8Array): Uint8Array` / `decodeAwarenessFrame(frame: Uint8Array): Uint8Array`
  - `encodeSnapshotCreateFrame(id: string, encMeta: Uint8Array, encBody: Uint8Array): Uint8Array` / `decodeSnapshotCreateFrame(frame: Uint8Array): { id: string; encMeta: Uint8Array; encBody: Uint8Array }`
- Produces (`src/crypto/e2ee.ts`):
  - `WorkspaceSecrets`: `{ workspaceId: string; aesKeyBytes: Uint8Array; aesKeyBase64Url: string; editToken?: string; readToken: string; readTokenHash: string; editTokenHash?: string; role: "editor" | "viewer" }`
  - `generateWorkspaceSecrets(): Promise<Required<WorkspaceSecrets>>`
  - `deriveReadToken(aesKeyBytes: Uint8Array, workspaceId: string): Promise<string>`
  - `sha256Hex(input: string): Promise<string>`
  - `parseShareFragment(pathname: string, hash: string): Promise<WorkspaceSecrets | null>`
  - `buildShareUrls(origin: string, secrets: WorkspaceSecrets): { editorUrl?: string; viewerUrl: string }`
  - `encryptFrame(aesKeyBytes: Uint8Array, workspaceId: string, frameKind: FrameKind, plaintext: Uint8Array): Promise<Uint8Array>`
  - `decryptFrame(aesKeyBytes: Uint8Array, workspaceId: string, frameKind: FrameKind, encrypted: Uint8Array): Promise<Uint8Array>`

- [ ] **Step 1: Write failing protocol and crypto tests**
  - In `tests/shared/protocol.test.ts`: test roundtrip for `encodeServerUpdate`/`decodeServerUpdate`, `encodeCheckpointFrame`/`decodeCheckpointFrame`, `encodeAwarenessFrame`/`decodeAwarenessFrame`, `encodeSnapshotCreateFrame`/`decodeSnapshotCreateFrame`, and reject truncated/unknown opcode frames.
  - In `tests/crypto/e2ee.test.ts`: test `generateWorkspaceSecrets` creates 22-char `workspaceId` and 64-char hex hashes; `deriveReadToken` is deterministic for same `(aesKey, workspaceId)` and differs if `workspaceId` differs; `buildShareUrls` puts `#k` and `#e` strictly in fragment (zero secrets in `pathname` or `search`); `parseShareFragment` yields `editor` when `#k`+`#e` present and `viewer` when only `#k` present; `encryptFrame`/`decryptFrame` roundtrips gzip+AES-GCM and throws on wrong key, wrong `workspaceId`, wrong `frameKind` AAD, or tampered ciphertext.

- [ ] **Step 2: Run tests to verify they fail**
  Run: `npx vitest run --project unit tests/shared/protocol.test.ts tests/crypto/e2ee.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `src/shared/protocol.ts` and `src/crypto/e2ee.ts`**
  Use `DataView` big-endian `uint32`/`uint16` headers in `protocol.ts`. Use `crypto.subtle` (`HKDF`, `AES-GCM`, `SHA-256`) and `CompressionStream("gzip")` / `DecompressionStream("gzip")` with `UTF8("${workspaceId}:${frameKind}")` as AES-GCM `additionalData`.

- [ ] **Step 4: Run tests to verify they pass**
  Run: `npx vitest run --project unit tests/shared/protocol.test.ts tests/crypto/e2ee.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```powershell
  git add src/shared/protocol.ts src/crypto/e2ee.ts tests/shared/protocol.test.ts tests/crypto/e2ee.test.ts
  git commit -m "feat: add binary wire protocol codecs and browser E2EE crypto layer"
  ```

---

### Task 3: `WorkspaceDO` (SQLite, Hibernation Auth, Relay, Compaction, Snapshots, 30-Day Alarm) & Worker Entrypoint

**Files:**
- Create: `worker/workspace-do.ts`
- Create: `worker/index.ts`
- Test: `tests/worker/workspace-do.test.ts`

**Interfaces:**
- Consumes: `src/shared/constants.ts`, `src/shared/protocol.ts`
- Produces:
  - `WorkspaceDO` class extending `DurableObject<Env>`:
    - `initWorkspace(readTokenHash: string, editTokenHash: string): Promise<{ created: boolean }>`
    - `exists(): Promise<boolean>`
    - `fetch(request: Request): Promise<Response>`
    - `webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void>`
    - `webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void>`
    - `alarm(): Promise<void>`
  - Default Worker export `{ fetch(request: Request, env: Env): Promise<Response> }` handling `POST /api/workspaces`, `GET /api/workspaces/:id/ws`, and `env.ASSETS.fetch(request)`.

- [ ] **Step 1: Write failing `workerd` Durable Object & Worker tests** (`tests/worker/workspace-do.test.ts`)
  Using `env`, `SELF`, `runDurableObjectAlarm`, `evictDurableObject` from `cloudflare:test`:
  1. `POST /api/workspaces` returns `201` on first create, `409` on duplicate, `400` on invalid `workspaceId`/hash, and enforces Turnstile verification when `TURNSTILE_SECRET_KEY` is bound (mocking global `fetch` for Siteverify).
  2. Uninitialized `GET /api/workspaces/:id/ws` returns `404`.
  3. WS first-frame `auth`: wrong `readToken` closes with `4001`; valid `readToken` without `editToken` gets `auth_ok { role: "viewer" }`; valid `editToken` gets `auth_ok { role: "editor" }`.
  4. **Viewer privilege escalation guard (Review Focus #5):** Viewer sending `0x01` update, `0x02` compact, `0x04` snapshot create, or `snapshot_delete` receives `FORBIDDEN_READ_ONLY` and leaves SQLite `last_seq` / `snapshots` unchanged.
  5. Update broadcast & `sinceSeq` catch-up + awareness `0x03` in-memory relay (never stored in SQLite).
  6. **Compaction race & out-of-order delta preservation (Review Focus #1):** Editor sends updates `seq=1,2,3`, compacts with `upToSeq=2`; `updates` still contains `seq=3`, `checkpoint.up_to_seq == 2`, and a newly connecting client receives checkpoint `2` plus delta `3`.
  7. **Storage cap deadlock recovery (Review Focus #2):** Near `5 MB` hard ceiling, sending a `0x01` update that exceeds `5 MB` returns `PAYLOAD_TOO_LARGE`, while sending a `0x02` compaction smaller than `checkpoint_bytes + delta_bytes` succeeds and frees capacity.
  8. **Hibernation eviction recovery (Review Focus #5):** After `await evictDurableObject(stub)`, connected Editor & Viewer sockets retain their roles via `deserializeAttachment()`.
  9. **Snapshots & 30-day Alarm:** Save/list/get/delete snapshots enforcing max `20` and `4 MB` snapshots cap; `await runDurableObjectAlarm(stub)` wipes all SQLite tables (`exists()` becomes `false`).

- [ ] **Step 2: Run tests to verify they fail**
  Run: `npx vitest run --project worker tests/worker/workspace-do.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `worker/workspace-do.ts` and `worker/index.ts`**
  - Initialize SQLite schema in constructor inside `blockConcurrencyWhile`.
  - Configure `this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))`.
  - Use `crypto.subtle.timingSafeEqual` on decoded SHA-256 bytes for token checks.
  - Wrap SQLite multi-step mutations in `this.ctx.storage.transactionSync(...)`.
  - Emit structured JSON logs (`console.log(JSON.stringify(...))`) logging only 6-char workspaceId prefix, event, role, and byte counts — never tokens or payloads.

- [ ] **Step 4: Run tests to verify they pass**
  Run: `npx vitest run --project worker tests/worker/workspace-do.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```powershell
  git add worker/workspace-do.ts worker/index.ts tests/worker/workspace-do.test.ts
  git commit -m "feat: implement WorkspaceDO SQLite storage, hibernation auth, compaction, and Worker router"
  ```

---

### Task 4: Multi-Document `Y.Doc` Model & AES-GCM Encrypted IndexedDB Offline Store

**Files:**
- Create: `src/collab/workspace-doc.ts`
- Create: `src/storage/encrypted-idb.ts`
- Test: `tests/collab/workspace-doc.test.ts`
- Test: `tests/storage/encrypted-idb.test.ts`

**Interfaces:**
- Consumes: `src/shared/constants.ts` (`LIMITS`), `src/crypto/e2ee.ts` (`encryptFrame`, `decryptFrame`)
- Produces (`src/collab/workspace-doc.ts`):
  - `DocKind`: `"json" | "markdown"`
  - `WorkspaceDocumentMeta`: `{ id: string; name: string; kind: DocKind; order: number; createdAt: number }`
  - `SnapshotPayload`: `{ id: string; label: string; authorName: string; createdAt: number; documents: Array<{ id: string; name: string; kind: DocKind; order: number; content: string }> }`
  - `WorkspaceDoc` class wrapping `Y.Doc`:
    - `createInitialScratchpad(): void`
    - `listDocuments(): WorkspaceDocumentMeta[]`
    - `getDocumentText(docId: string): Y.Text | null`
    - `createDocument(name: string, kind: DocKind, initialContent?: string): string` (throws if `>= LIMITS.MAX_DOCUMENTS`)
    - `renameDocument(docId: string, name: string): void`
    - `deleteDocument(docId: string): void`
    - `getWorkspaceName(): string` / `setWorkspaceName(name: string): void`
    - `bindSchema(jsonDocId: string, schemaDocId: string | null): void` / `getSchemaDocId(jsonDocId: string): string | null`
    - `exportSnapshot(label: string, authorName: string): SnapshotPayload`
    - `restoreSnapshot(snapshot: SnapshotPayload): void`
- Produces (`src/storage/encrypted-idb.ts`):
  - `LocalWorkspaceRecord`: `{ lastSyncedSeq: number; checkpoint: Uint8Array | null; outbox: Uint8Array[]; updatedAt: number }`
  - `EncryptedIdbStore` class (`open()`, `load(workspaceId, aesKeyBytes): Promise<LocalWorkspaceRecord>`, `saveCheckpoint(workspaceId, aesKeyBytes, seq, fullState)`, `appendOutbox(workspaceId, aesKeyBytes, update)`, `markSynced(workspaceId, seq)`, `clearWorkspace(workspaceId)`).

- [ ] **Step 1: Write failing tests**
  - `tests/collab/workspace-doc.test.ts`: create/rename/delete Documents, enforce `25` Document limit, schema bindings, `exportSnapshot` + `restoreSnapshot` updating `Y.Text` inside a single `ydoc.transact()` and recreating deleted Documents so a second synced `Y.Doc` converges identically.
  - `tests/storage/encrypted-idb.test.ts` (using `fake-indexeddb/auto`): save checkpoint and outbox updates, inspect raw IndexedDB record directly to prove zero plaintext Document strings appear on disk, reload via `load()` with `aesKeyBytes`, and assert wrong `aesKeyBytes` rejects decryption.

- [ ] **Step 2: Run tests to verify they fail**
  Run: `npx vitest run --project unit tests/collab/workspace-doc.test.ts tests/storage/encrypted-idb.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `src/collab/workspace-doc.ts` and `src/storage/encrypted-idb.ts`**

- [ ] **Step 4: Run tests to verify they pass**
  Run: `npx vitest run --project unit tests/collab/workspace-doc.test.ts tests/storage/encrypted-idb.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```powershell
  git add src/collab/workspace-doc.ts src/storage/encrypted-idb.ts tests/collab/workspace-doc.test.ts tests/storage/encrypted-idb.test.ts
  git commit -m "feat: add multi-document Y.Doc model and encrypted IndexedDB offline store"
  ```

---

### Task 5: `E2EESyncProvider` (Batching, Awareness Throttle, Offline Outbox, Jittered Compaction & Snapshot RPC)

**Files:**
- Create: `src/collab/sync-provider.ts`
- Test: `tests/collab/sync-provider.test.ts`

**Interfaces:**
- Consumes: `src/shared/constants.ts`, `src/shared/protocol.ts`, `src/crypto/e2ee.ts`, `src/collab/workspace-doc.ts`, `src/storage/encrypted-idb.ts`
- Produces (`src/collab/sync-provider.ts`):
  - `ConnectionStatus`: `"local" | "connecting" | "synced" | "syncing" | "offline" | "error"`
  - `E2EESyncProvider` class:
    - `constructor(options: { workspaceDoc: WorkspaceDoc; secrets: WorkspaceSecrets; idbStore: EncryptedIdbStore; wsFactory?: (url: string) => WebSocket })`
    - `awareness: Awareness` (from `y-protocols/awareness`)
    - `connect(): Promise<void>` / `disconnect(): void` / `flushNow(): Promise<void>`
    - `getStatus(): ConnectionStatus` / `getStorageStats(): { checkpointBytes: number; deltaBytes: number; snapshotBytes: number }`
    - `createSnapshot(label: string, authorName: string): Promise<void>`
    - `listSnapshots(): Promise<Array<{ id: string; label: string; authorName: string; createdAt: number; sizeBytes: number }>>`
    - `loadSnapshot(id: string): Promise<SnapshotPayload>`
    - `deleteSnapshot(id: string): Promise<void>`
    - `on(event, listener)` / `off(event, listener)`

- [ ] **Step 1: Write failing tests** (`tests/collab/sync-provider.test.ts`)
  Using fake timers and an in-memory relay WebSocket pair:
  1. Rapid local `Y.Text` inserts within `100 ms` are merged via `Y.mergeUpdates` and sent as **one** encrypted `0x01` frame; dispatching `visibilitychange` (`hidden`) flushes pending edits immediately.
  2. Awareness updates are throttled to `200 ms` intervals.
  3. Two `E2EESyncProvider` instances with identical `WorkspaceSecrets` converge across JSON & Markdown edits and receive peer awareness states.
  4. Offline edits made while disconnected persist into `EncryptedIdbStore` outbox and flush cleanly upon reconnect.
  5. **Compaction invariant (Review Focus #1):** When `deltaCount >= 100` (or `deltaBytes >= 512 KB`), Editor schedules compaction with `upToSeq <= highestContiguousAppliedSeq` and excludes any out-of-order/unapplied tail.
  6. Viewer role (`secrets.role === "viewer"`) drops local outgoing `0x01` / compaction / snapshot-create writes cleanly.

- [ ] **Step 2: Run test to verify it fails**
  Run: `npx vitest run --project unit tests/collab/sync-provider.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `src/collab/sync-provider.ts`**
  Include `25s` `"ping"` heartbeat matching `WorkspaceDO` auto-response, exponential backoff reconnect (`1s` -> `30s`), `0–2000ms` compaction jitter, and `pagehide`/`visibilitychange` flush listeners.

- [ ] **Step 4: Run test to verify it passes**
  Run: `npx vitest run --project unit tests/collab/sync-provider.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```powershell
  git add src/collab/sync-provider.ts tests/collab/sync-provider.test.ts
  git commit -m "feat: implement E2EE Yjs sync provider with batching, outbox, and compaction"
  ```

---

### Task 6: JSON Core Operations & `jsonc-parser` Minimal Source-Offset `Y.Text` Patcher

**Files:**
- Create: `src/json/json-ops.ts`
- Create: `src/json/json-patch.ts`
- Test: `tests/json/json-ops.test.ts`
- Test: `tests/json/json-patch.test.ts`

**Interfaces:**
- Produces (`src/json/json-ops.ts`):
  - `formatJson(source: string, indent?: 2 | 4): { ok: true; text: string } | { ok: false; error: string }`
  - `minifyJson(source: string): { ok: true; text: string } | { ok: false; error: string }`
  - `repairJson(source: string): { ok: true; text: string } | { ok: false; error: string }`
  - `sortJsonKeys(source: string, direction: "asc" | "desc", indent?: 2 | 4): { ok: true; text: string } | { ok: false; error: string }`
  - `applyMinimalTextReplacement(ytext: Y.Text, nextText: string, origin?: unknown): void`
- Produces (`src/json/json-patch.ts`):
  - `JsonPath`: `Array<string | number>`
  - `parseJsonTreeSafe(source: string): { root: Node | undefined; value: unknown; parseErrors: ParseError[]; valid: boolean }`
  - `editValueAtPath(ytext: Y.Text, path: JsonPath, newValue: unknown, origin?: unknown): boolean`
  - `renameKeyAtPath(ytext: Y.Text, path: JsonPath, newKey: string, origin?: unknown): boolean`
  - `insertAtPath(ytext: Y.Text, parentPath: JsonPath, keyOrIndex: string | number, value: unknown, origin?: unknown): boolean`
  - `deleteAtPath(ytext: Y.Text, path: JsonPath, origin?: unknown): boolean`

- [ ] **Step 1: Write failing tests**
  - `tests/json/json-ops.test.ts`: format (2 & 4 spaces), minify, `repairJson` fixing trailing commas/single quotes/unquoted keys/truncated braces, recursive `sortJsonKeys` asc & desc, and returning `{ ok: false }` gracefully on completely non-JSON garbage (**Review Focus #4**).
  - `tests/json/json-patch.test.ts`: verify `editValueAtPath`, `renameKeyAtPath`, `insertAtPath`, `deleteAtPath` produce minimal `jsonc-parser` offset edits on `Y.Text`; verify concurrent Code-view edit to `"meta.author"` and Tree-view edit to `"items[0].price"` in two synced `Y.Doc`s merge cleanly without clobbering each other; verify broken JSON returns `false` without throwing or mutating `Y.Text`.

- [ ] **Step 2: Run tests to verify they fail**
  Run: `npx vitest run --project unit tests/json/json-ops.test.ts tests/json/json-patch.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `src/json/json-ops.ts` and `src/json/json-patch.ts`**

- [ ] **Step 4: Run tests to verify they pass**
  Run: `npx vitest run --project unit tests/json/json-ops.test.ts tests/json/json-patch.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```powershell
  git add src/json/json-ops.ts src/json/json-patch.ts tests/json/json-ops.test.ts tests/json/json-patch.test.ts
  git commit -m "feat: add JSON operations and minimal CRDT source-offset patcher"
  ```

---

### Task 7: JSON Query (`@jsonquerylang/jsonquery`), Schema Validation (`ajv`) & Semantic Compare (`jsondiffpatch`)

**Files:**
- Create: `src/json/json-query.ts`
- Create: `src/json/json-schema.ts`
- Create: `src/json/json-diff.ts`
- Test: `tests/json/json-query.test.ts`
- Test: `tests/json/json-schema.test.ts`
- Test: `tests/json/json-diff.test.ts`

**Interfaces:**
- Consumes: `src/json/json-patch.ts` (`JsonPath`, `editValueAtPath`, `insertAtPath`, `deleteAtPath`)
- Produces (`src/json/json-query.ts`):
  - `QueryResult`: `{ ok: true; value: unknown; formatted: string; itemCount: number; durationMs: number } | { ok: false; error: string; durationMs: number }`
  - `runJsonQuery(sourceJson: string, query: string): QueryResult`
  - `QUERY_PRESETS: Array<{ label: string; snippet: string }>`
- Produces (`src/json/json-schema.ts`):
  - `SchemaDiagnostic`: `{ message: string; path: string; from: number; to: number; line: number; column: number }`
  - `validateWithJsonSchema(sourceJson: string, schemaJson: string): { ok: true; valid: boolean; diagnostics: SchemaDiagnostic[] } | { ok: false; error: string }`
- Produces (`src/json/json-diff.ts`):
  - `DiffEntry`: `{ id: string; path: JsonPath; kind: "added" | "removed" | "modified"; leftValue: unknown; rightValue: unknown }`
  - `compareJsonDocuments(leftJson: string, rightJson: string, options?: { ignoreKeyOrder?: boolean }): { ok: true; entries: DiffEntry[]; delta: unknown } | { ok: false; error: string }`
  - `applyDiffEntryToTarget(targetYText: Y.Text, entry: DiffEntry, origin?: unknown): boolean`

- [ ] **Step 1: Write failing tests**
  - `tests/json/json-query.test.ts`: test `@jsonquerylang/jsonquery` pipelines (`filter(.active == true) | pick(.name, .age) | sort(.age)`, `groupBy`, `uniq`), empty query returns parsed root, invalid query & invalid source JSON return `{ ok: false }` without throwing (**Review Focus #4**).
  - `tests/json/json-schema.test.ts`: valid payload returns `valid: true`, invalid payload returns `SchemaDiagnostic` with exact `from`/`to`/`line`/`column` pointing at the offending JSON node, invalid schema JSON returns `{ ok: false }` gracefully.
  - `tests/json/json-diff.test.ts`: identical JSON with different whitespace/key order reports 0 diffs; added/removed/modified paths produce `DiffEntry[]`; `applyDiffEntryToTarget` patches `Y.Text` cleanly per path.

- [ ] **Step 2: Run tests to verify they fail**
  Run: `npx vitest run --project unit tests/json/json-query.test.ts tests/json/json-schema.test.ts tests/json/json-diff.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `src/json/json-query.ts`, `src/json/json-schema.ts`, and `src/json/json-diff.ts`**

- [ ] **Step 4: Run tests to verify they pass**
  Run: `npx vitest run --project unit tests/json/json-query.test.ts tests/json/json-schema.test.ts tests/json/json-diff.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```powershell
  git add src/json/json-query.ts src/json/json-schema.ts src/json/json-diff.ts tests/json/json-query.test.ts tests/json/json-schema.test.ts tests/json/json-diff.test.ts
  git commit -m "feat: add jsonquery engine, AJV schema diagnostics, and semantic JSON diff"
  ```

---

### Task 8: JSON Workbench UI (CodeMirror 6 + Live Cursors, Two-Way Tree & Table Views, Query/Schema Drawers & Compare View)

**Files:**
- Create: `src/components/CodeEditorPane.tsx`
- Create: `src/components/json/JsonWorkbench.tsx`
- Create: `src/components/json/JsonTreeView.tsx`
- Create: `src/components/json/JsonTableView.tsx`
- Create: `src/components/json/JsonQueryDrawer.tsx`
- Create: `src/components/json/JsonSchemaDrawer.tsx`
- Create: `src/components/json/JsonCompareView.tsx`
- Test: `tests/components/json-workbench.test.tsx`

**Interfaces:**
- Consumes: `src/json/*`, `src/collab/workspace-doc.ts`, `y-protocols/awareness`
- Produces:
  - `CodeEditorPane` (`ytext`, `awareness`, `language: "json" | "markdown"`, `readOnly`, `diagnostics`, `theme`, `onViewReady`)
  - `JsonWorkbench` (`workspaceDoc`, `docId`, `awareness`, `readOnly`, `theme`, `onCreateDocFromResult`, `activeDrawer`, `onOpenDrawer`)
  - `JsonCompareView` (`workspaceDoc`, `leftDocId`, `readOnly`)

- [ ] **Step 1: Write failing component tests** (`tests/components/json-workbench.test.tsx`)
  1. Switching between `Code`, `Tree`, and `Table` views renders expected nodes/rows from `Y.Text`.
  2. **Malformed JSON resilience (Review Focus #4):** Setting `Y.Text` to `{ "a": 1, }` (trailing comma) displays the non-destructive Repair banner in Tree/Table view without throwing, and clicking **Repair JSON** fixes `Y.Text`.
  3. Editing a value in `JsonTreeView` mutates `Y.Text` at that path.
  4. `JsonQueryDrawer` runs `filter(...)` query and **Open as New Document** invokes `onCreateDocFromResult` with formatted result.
  5. When `readOnly={true}` (Viewer mode), Tree/Table inline editors and Format/Minify/Repair/Replace buttons are disabled, while View switching, Query execution, and Copy/Download remain active.

- [ ] **Step 2: Run test to verify it fails**
  Run: `npx vitest run --project unit tests/components/json-workbench.test.tsx`
  Expected: FAIL.

- [ ] **Step 3: Implement `CodeEditorPane.tsx` and `src/components/json/*`**
  Use `@codemirror/lint` for inline JSON syntax + AJV schema diagnostics and `y-codemirror.next` (`yCollab(ytext, awareness)`) for live cursors.

- [ ] **Step 4: Run test to verify it passes**
  Run: `npx vitest run --project unit tests/components/json-workbench.test.tsx`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```powershell
  git add src/components/CodeEditorPane.tsx src/components/json/ tests/components/json-workbench.test.tsx
  git commit -m "feat: build JSON workbench UI with CodeMirror 6, two-way Tree/Table, Query, Schema, and Compare"
  ```

---

### Task 9: Markdown Engine (Unified/GFM/KaTeX/Sanitize/Shiki/Mermaid), Export & StackEdit-Style Workbench UI

**Files:**
- Create: `src/markdown/pipeline.ts`
- Create: `src/markdown/export.ts`
- Create: `src/components/markdown/MarkdownWorkbench.tsx`
- Test: `tests/markdown/pipeline.test.ts`
- Test: `tests/components/markdown-workbench.test.tsx`

**Interfaces:**
- Consumes: `src/components/CodeEditorPane.tsx`
- Produces (`src/markdown/pipeline.ts`):
  - `TocHeading`: `{ id: string; depth: number; text: string; line: number }`
  - `renderMarkdownToSafeHtml(markdown: string): Promise<{ html: string; toc: TocHeading[] }>`
- Produces (`src/markdown/export.ts`):
  - `buildStandaloneHtmlDocument(title: string, bodyHtml: string, theme: "dark" | "light"): string`
- Produces (`src/components/markdown/MarkdownWorkbench.tsx`):
  - `MarkdownWorkbench` (`ytext`, `docName`, `awareness`, `readOnly`, `theme`)

- [ ] **Step 1: Write failing tests**
  - `tests/markdown/pipeline.test.ts`:
    1. Renders GFM tables, task lists, KaTeX math (`$E=mc^2$`), `data-source-line` attributes on block elements, and extracts `H1–H4` `TocHeading[]`.
    2. **XSS protection (Review Focus #3):** `<script>alert(1)</script>`, `<img src=x onerror="alert(1)">`, and `[x](javascript:alert(1))` are stripped by `rehype-sanitize`, while KaTeX classes and `language-mermaid` fenced blocks survive.
    3. `buildStandaloneHtmlDocument` emits complete self-contained HTML without executing unescaped scripts.
  - `tests/components/markdown-workbench.test.tsx`: renders `Split` mode by default, switches `Split` / `Edit` / `Preview`, toggles Outline/TOC drawer, and disables formatting toolbar buttons when `readOnly={true}`.

- [ ] **Step 2: Run tests to verify they fail**
  Run: `npx vitest run --project unit tests/markdown/pipeline.test.ts tests/components/markdown-workbench.test.tsx`
  Expected: FAIL.

- [ ] **Step 3: Implement `src/markdown/pipeline.ts`, `src/markdown/export.ts`, and `src/components/markdown/MarkdownWorkbench.tsx`**
  Lazy-load `shiki` and `mermaid` cleanly, catch Mermaid parse errors per diagram block with an inline fallback card, and wire proportional line-mapped scroll sync between CodeMirror and the preview container.

- [ ] **Step 4: Run tests to verify they pass**
  Run: `npx vitest run --project unit tests/markdown/pipeline.test.ts tests/components/markdown-workbench.test.tsx`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```powershell
  git add src/markdown/pipeline.ts src/markdown/export.ts src/components/markdown/MarkdownWorkbench.tsx tests/markdown/pipeline.test.ts tests/components/markdown-workbench.test.tsx
  git commit -m "feat: add sanitized Unified/KaTeX/Shiki/Mermaid Markdown workbench and export"
  ```

---

### Task 10: Workspace Shell, Resizable Split Panes, `/` Local Scratchpad -> Live Share Promotion, Modals & Command Palette

**Files:**
- Create: `src/components/HeaderBar.tsx`
- Create: `src/components/FileSidebar.tsx`
- Create: `src/components/ShareModal.tsx`
- Create: `src/components/SnapshotsModal.tsx`
- Create: `src/components/CommandPalette.tsx`
- Create: `src/components/StorageMeter.tsx`
- Create: `src/App.tsx`
- Create: `src/main.tsx`
- Test: `tests/components/app-shell.test.tsx`

**Interfaces:**
- Consumes: `src/crypto/e2ee.ts`, `src/storage/encrypted-idb.ts`, `src/collab/workspace-doc.ts`, `src/collab/sync-provider.ts`, `src/components/json/*`, `src/components/markdown/*`
- Produces: Complete `/` scratchpad and `/w/<id>#k=...` live collaborative workbench entrypoints.

- [ ] **Step 1: Write failing shell tests** (`tests/components/app-shell.test.tsx`)
  1. Mounting `<App />` at `/` renders the local scratchpad with sample `.json` & `.md` Documents and makes **zero** `fetch("/api/workspaces")` calls.
  2. Clicking **"Create & Share Live Workspace"** generates secrets, calls `POST /api/workspaces` once with `{ workspaceId, readTokenHash, editTokenHash }` (no `#k` or `#e` in request body/headers), transitions status to live, and calls `history.replaceState` with `/w/<id>#k=...&e=...`.
  3. `ShareModal` shows both Editor and View-Only Share Links (View-Only omits `&e=`).
  4. `Cmd/Ctrl+K` opens `CommandPalette` and switches active Document or toggles Theme.
  5. `StorageMeter` displays warning state at `>= 87.5%` (`3.5 MB / 4 MB`).

- [ ] **Step 2: Run test to verify it fails**
  Run: `npx vitest run --project unit tests/components/app-shell.test.tsx`
  Expected: FAIL.

- [ ] **Step 3: Implement shell components, modals, `src/App.tsx`, and `src/main.tsx`**
  Include `react-resizable-panels` for Sidebar + 1–2 Panes + bottom Drawer, explicit E2EE info popover, Collaborator avatar pills + display name persistence, and Print-PDF `@media print` rules.

- [ ] **Step 4: Run test to verify it passes**
  Run: `npx vitest run --project unit tests/components/app-shell.test.tsx`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```powershell
  git add src/components/HeaderBar.tsx src/components/FileSidebar.tsx src/components/ShareModal.tsx src/components/SnapshotsModal.tsx src/components/CommandPalette.tsx src/components/StorageMeter.tsx src/App.tsx src/main.tsx tests/components/app-shell.test.tsx
  git commit -m "feat: assemble workspace shell, local scratchpad promotion, modals, and command palette"
  ```

---

### Task 11: Full-Stack Integration & Verification Suite

**Files:**
- Create: `tests/integration/collab-e2e.test.ts`

**Interfaces:**
- Exercises: `worker/index.ts`, `worker/workspace-do.ts`, `src/crypto/e2ee.ts`, `src/collab/workspace-doc.ts`, `src/collab/sync-provider.ts`, `src/storage/encrypted-idb.ts`.

- [ ] **Step 1: Write end-to-end encrypted multi-client integration test** (`tests/integration/collab-e2e.test.ts`)
  Run inside `workerd` (`@cloudflare/vitest-plugin`) using `SELF.fetch`:
  1. Client A generates secrets and creates workspace via `POST /api/workspaces`.
  2. Client A connects via `GET /api/workspaces/:id/ws` with Editor link (`#k` + `#e`) and edits both a `.json` and a `.md` Document.
  3. Client B joins via Viewer link (`#k` only), receives encrypted checkpoint/updates, decrypts them, and converges to identical JSON & Markdown text.
  4. Client B attempts an edit -> blocked locally and by DO (`FORBIDDEN_READ_ONLY`); Client A goes offline, edits, reconnects, and flushes outbox; Client A saves and restores a Snapshot.

- [ ] **Step 2: Run full test suite, typecheck, and Vite production build**
  Run:
  ```powershell
  npx vitest run
  npx tsc --noEmit
  npm run build
  ```
  Expected: All unit and worker tests PASS, zero TypeScript errors, production `dist/` and Worker bundle build cleanly.

- [ ] **Step 3: Commit**
  ```powershell
  git add tests/integration/collab-e2e.test.ts
  git commit -m "test: add end-to-end encrypted collaboration integration suite"
  ```

---

### Task 12: Cloudflare Free Subdomain Deployment Readiness & Documentation

**Files:**
- Modify: `wrangler.jsonc`
- Modify: `vite.config.ts` (verify manual chunk splitting for `shiki`, `mermaid`, `katex`)
- Modify: `README.md`

- [ ] **Step 1: Audit `wrangler.jsonc` and `vite.config.ts`**
  Confirm `wrangler.jsonc` includes `compatibility_date`, `observability.enabled: true`, `observability.traces.enabled: true`, `new_sqlite_classes: ["WorkspaceDO"]`, `assets.not_found_handling: "single-page-application"`, and the commented custom-subdomain `routes` example. Confirm `vite.config.ts` splits heavy async visualization bundles (`mermaid`, `shiki`, `katex`).

- [ ] **Step 2: Update `README.md` with setup, testing, and Cloudflare deployment guide**
  Document `npm run dev`, `npm test`, `npx wrangler deploy` (`*.workers.dev`), enabling a custom subdomain route on a Cloudflare zone, and optional `TURNSTILE_SECRET_KEY` / `VITE_TURNSTILE_SITE_KEY` setup.

- [ ] **Step 3: Verify build and Wrangler dry-run**
  Run:
  ```powershell
  npm run build
  npx wrangler deploy --dry-run
  ```
  Expected: Build and dry-run bundle succeed without errors or missing bindings.

- [ ] **Step 4: Commit**
  ```powershell
  git add wrangler.jsonc vite.config.ts README.md
  git commit -m "docs: finalize Cloudflare Free subdomain deployment configuration and README"
  ```
