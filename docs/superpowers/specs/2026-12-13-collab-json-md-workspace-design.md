# Design Specification: Real-Time Collaborative JSON & Markdown Workspace

- **Status:** Approved
- **Date:** 2026-12-13
- **Target Repo:** `d:\Code\json-editor-with-multi-session`
- **Glossary:** [GLOSSARY.md](../../../GLOSSARY.md)
- **ADRs:** [0001](../../adr/0001-single-do-encrypted-log.md), [0002](../../adr/0002-e2ee-capability-links.md), [0003](../../adr/0003-codemirror-yjs-unified-editor.md), [0004](../../adr/0004-npm-workspaces-monorepo.md)

---

## 1. Intent & Why

Software engineers constantly switch between single-user JSON tools (`jsoneditoronline.org`) and Markdown tools (`stackedit.io/app`), sharing snippets in chat with no live collaboration or zero-knowledge privacy.

This project builds a **zero-knowledge, real-time collaborative developer workbench** for `.json` and `.md` Documents that:

1. Opens immediately via shareable capability links (no login wall).
2. Encrypts all Workspace content client-side (E2EE) so Cloudflare only ever stores and relays ciphertext.
3. Combines **power JSON tooling** (Code/Tree/Table, `@jsonquerylang/jsonquery`, semantic Diff/Compare, Repair, JSON Schema validation) with **StackEdit-class Markdown authoring** (synced live preview, GFM, KaTeX, Mermaid, Shiki, TOC, export).
4. Runs 100% on a **Cloudflare Free account** under `*.workers.dev` (with a 1-line custom subdomain route ready to enable).

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals

- Character-level real-time collaboration + live cursors and presence across `.json` and `.md` Documents.
- Zero-Knowledge E2EE: all Document contents, metadata, Snapshots, and awareness states encrypted in the browser (AES-256-GCM) with the key kept solely in the URL `#fragment`.
- Server-enforced Editor vs. Viewer Share Links (Viewers cannot write updates, rename Documents, manage Snapshots, or trigger compaction).
- JSON workbench: Code, two-way Tree, and two-way Table views; Format, Minify, Repair, Sort Keys; live `@jsonquerylang/jsonquery` playground (filter, find, pluck, sort, map, export result to new Document or replace active); semantic JSON Compare/Diff with per-path apply; JSON Schema validation.
- Markdown workbench: StackEdit-style Split/Edit/Preview modes with line-mapped synchronized scroll, GFM tables & task lists, KaTeX math, Mermaid diagrams, Shiki syntax-highlighted code blocks, Outline/TOC, export `.md`, standalone `.html`, and Print-to-PDF.
- Cloudflare Free tier reliability via an `npm` workspaces monorepo (`packages/shared`, `apps/web`, `apps/worker`) deploying as a single Cloudflare Worker with Workers Static Assets, SQLite-backed Durable Objects (`new_sqlite_classes`), and the WebSocket Hibernation API.

### Non-Goals (Deferred to v2+)

- User accounts, OAuth login, personal dashboards, or team org management.
- Optional room passphrases / PBKDF2 key wrapping (capability URL is the secret in v1).
- External cloud sync integrations (Google Drive, Dropbox, GitHub push/pull).
- Server-side full-text search, server-side link previews, or webhooks.
- Collaborative editing of multi-tens-of-megabytes raw JSON dumps.

### Anti-Goals

- **Key leakage:** Never send `#k` or `#e` in HTTP query parameters, HTTP headers, `Referer` headers, analytics, or console logs.
- **Quota blowup on Cloudflare Free:** Never send unbatched keystroke-per-frame WebSocket traffic or persist ephemeral cursor/awareness messages to SQLite.
- **Silent data loss or deadlock:** Never lose offline edits on reload/reconnect, never clobber concurrent deltas during compaction, and never deadlock a Workspace at the storage limit when deleting Documents.
- **Broken JSON crashing UI:** Typing invalid JSON in Code view must degrade Tree/Table/Query/Schema/Compare views gracefully with inline diagnostics and a 1-click Repair option — never crash or overwrite `Y.Text`.

---

## 3. Cloudflare Free Constraints & App Guardrails

Verified Cloudflare Workers & Durable Objects Free plan limits:

- **Durable Object Requests:** `100,000 / day` (HTTP requests, WS upgrades, incoming WS messages, alarms count; outgoing WS broadcasts and auto-response pings do not).
- **Durable Object Compute Duration:** `13,000 GB-s / day` (WebSocket Hibernation API mandatory so idle connections consume 0 active duration).
- **Durable Object SQLite:** `50M` rows read/day, `100,000` rows written/day, `5 GB` account storage, `8 MB` max single row/BLOB size.
- **WebSocket Frame Size:** `32 MiB` max received message.

**Application-Enforced Guardrails (v1):**

- **Live Workspace Cap:** `4 MB` (`4 * 1024 * 1024` bytes) compressed/encrypted Compaction Checkpoint soft cap + `1 MB` uncompacted delta headroom (`5 MB` / `5 * 1024 * 1024` bytes hard ceiling). Shrinking compactions (`newCheckpointBytes < currentTotalBytes`) are **always permitted** even above soft/hard limits so a Workspace can never deadlock when users delete Documents to free space.
- **Documents:** Max `25` Documents per Workspace.
- **Snapshots:** Max `20` Snapshots per Workspace stored in a separate encrypted SQLite `snapshots` table with a `4 MB` total Snapshot cap (does not bloat live `Y.Doc` joins or trigger full-state re-encryption).
- **Inactivity Retention TTL:** `30 days` (`30 * 24 * 60 * 60 * 1000` ms) via Durable Object Alarm (`setAlarm`). Every authenticated join or write resets the 30-day alarm; when it fires after 30 days of zero activity, the DO wipes SQLite (`ctx.storage.deleteAll()`).
- **Client Sync Throttling:**
  - Yjs document updates gzip-compressed and batched/debounced at **`100 ms`** (flushed immediately on `visibilitychange: hidden` and `pagehide`).
  - Presence/cursor awareness throttled at **`200 ms`**; relayed in-memory only and **never written to SQLite**.

---

## 4. Technical Architecture & Protocols

### 4.1 High-Level System Diagram

```mermaid
flowchart LR
  subgraph Browser["Browser Client (React 19 + Vite SPA)"]
    UI["Workbench UI<br/>(CodeMirror 6, Tree/Table, Query, Diff, MD Preview)"]
    YDoc["Y.Doc (Meta + Documents)<br/>+ Encrypted IndexedDB Cache"]
    Crypto["Web Crypto + Gzip Layer<br/>(AES-256-GCM + HKDF-SHA-256)"]
    Sync["Batching Sync Provider<br/>(100ms updates / 200ms awareness)"]
    UI <--> YDoc
    YDoc <--> Sync
    Sync <--> Crypto
  end

  subgraph CF["Cloudflare Workers (Free Plan)"]
    Worker["Worker Entrypoint + Static Assets<br/>(HTTPS / WSS on Subdomain)"]
    DO["WorkspaceDO (SQLite + WS Hibernation)<br/>Auth · Encrypted Relay · Snapshots · 30d Alarm"]
    SQL[("DO SQLite<br/>meta · checkpoint · updates · snapshots")]
    Worker -->|"RPC / WS Upgrade"| DO
    DO <--> SQL
  end

  Crypto <-->|"WSS (Ciphertext Frames Only)"| Worker
```

### 4.2 Cryptography Specification (Browser Web Crypto API)

All cryptography uses native `crypto.subtle` and Web Streams (`CompressionStream` / `DecompressionStream`) with zero external crypto dependencies:

- **`workspaceId`**: 16 random bytes -> base64url (22 chars, validated by `^[A-Za-z0-9_-]{22}$`).
- **`aesKey`**: 32 random bytes (256-bit AES-GCM key, base64url encoded in `#k=`).
- **`editToken`**: 32 random bytes -> base64url (encoded in `#e=`).
- **`readToken`**: `HKDF-SHA-256(ikm = aesKeyRaw, salt = UTF8(workspaceId), info = UTF8("collab-ws-read-auth-v1"), length = 256 bits)` -> base64url.
- **Server-Stored Hashes**: `SHA-256(UTF8(readToken))` and `SHA-256(UTF8(editToken))` encoded as 64-char lowercase hex, compared with constant-time byte comparison (`crypto.subtle.timingSafeEqual`).
- **Frame Compression & Encryption**:
  - Plaintext bytes -> gzip compress (`CompressionStream("gzip")`).
  - Encrypt with `AES-GCM` using a fresh random **12-byte IV** per frame.
  - **AAD (Additional Authenticated Data):** `UTF8("${workspaceId}:${frameKind}")` where `frameKind` is `"update" | "checkpoint" | "awareness" | "snapshot"`. Prevents cross-Workspace replay and frame-type confusion.
  - Binary encrypted blob layout: `[12-byte IV][ciphertext + 16-byte GCM auth tag]`.

### 4.3 Root Route (`/`) & Workspace Creation Flow

- Visiting `/` opens a **local-only scratchpad workbench** (no `POST /api/workspaces` call, zero Durable Objects minted for bots/crawlers/bounces) preloaded with sample `.json` and `.md` Documents.
- Clicking **"Create & Share Live Workspace"** generates `(workspaceId, aesKey, editToken, readToken)`, optionally attaches a Cloudflare Turnstile token if `VITE_TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` are configured, calls `POST /api/workspaces` with `{ workspaceId, readTokenHash, editTokenHash, turnstileToken? }`, promotes the local `Y.Doc` as the initial encrypted update over WebSocket, and updates the browser URL via `history.replaceState` to `/w/<workspaceId>#k=<aesKey>&e=<editToken>`.

### 4.4 Durable Object SQLite Schema (`WorkspaceDO`)

```sql
CREATE TABLE IF NOT EXISTS workspace_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  read_token_hash TEXT NOT NULL,
  edit_token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  checkpoint_seq INTEGER NOT NULL DEFAULT 0,
  checkpoint_bytes INTEGER NOT NULL DEFAULT 0,
  delta_bytes INTEGER NOT NULL DEFAULT 0,
  snapshot_bytes INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS checkpoint (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  up_to_seq INTEGER NOT NULL,
  payload BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS updates (
  seq INTEGER PRIMARY KEY,
  payload BLOB NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY,
  meta_payload BLOB NOT NULL,
  body_payload BLOB NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
```

### 4.5 HTTP API & WebSocket Wire Protocol

**HTTP Endpoints (Worker Entrypoint):**

- `POST /api/workspaces`
  - Body: `{ workspaceId: string, readTokenHash: string, editTokenHash: string, turnstileToken?: string }`
  - Validates `workspaceId` (`^[A-Za-z0-9_-]{22}$`) and 64-char hex SHA-256 hashes. If `env.TURNSTILE_SECRET_KEY` is set, verifies `turnstileToken` against Cloudflare Siteverify.
  - Calls DO RPC `initWorkspace(readTokenHash, editTokenHash)`.
  - Returns `201 Created { ok: true }` or `409 Conflict` if already initialized.
- `GET /api/workspaces/:id/ws`
  - Validates `workspaceId` format and `Upgrade: websocket` header.
  - Checks DO `exists()` via RPC; returns `404` if uninitialized.
  - Upgrades via `this.ctx.acceptWebSocket(server)` with initial attachment `{ authenticated: false, role: null, clientId: null }`.
- All other `GET` routes serve SPA Static Assets (`not_found_handling: "single-page-application"` so `/w/:id` loads `index.html`).

**WebSocket Protocol (Text JSON for control/auth/ack/error/snapshot-RPC; Binary with 1-byte opcode prefix for encrypted frames):**

1. **Client -> Server `auth` (Text JSON — MUST be first frame):**

   ```json
   { "type": "auth", "readToken": "...", "editToken": "...", "clientId": "uuid", "sinceSeq": 0 }
   ```
   - Unauthenticated sockets sending any other frame receive `{ "type": "error", "code": "UNAUTHORIZED" }` and close `4001`.
   - DO verifies `SHA-256(readToken) === meta.read_token_hash` via `crypto.subtle.timingSafeEqual`. Mismatch -> `4001` close.
   - If `editToken` matches `meta.edit_token_hash`: `role = "editor"`; else `role = "viewer"`.
   - Persists `{ authenticated: true, role, clientId }` via `ws.serializeAttachment(...)`, updates `last_active_at`, resets 30-day Alarm.
   - Replies:
     - `{ "type": "auth_ok", "role": "editor" | "viewer", "lastSeq": N, "checkpointSeq": C, "checkpointBytes": CB, "deltaBytes": DB, "snapshotBytes": SB, "peerCount": P }`
     - If `sinceSeq < checkpointSeq` and checkpoint exists: binary `0x02` `[0x02][uint32BE upToSeq][encryptedBlob]`.
     - For each row in `updates` where `seq > max(sinceSeq, checkpointSeq)`: binary `0x01` `[0x01][uint32BE seq][encryptedBlob]`.
     - `{ "type": "sync_complete", "lastSeq": N }`

2. **Binary `0x01` — Update:**
   - Client -> Server: `[0x01][encryptedBlob]`
   - Requires `role === "editor"`; Viewers receive `{ "type": "error", "code": "FORBIDDEN_READ_ONLY" }`.
   - Checks `checkpoint_bytes + delta_bytes + payload.byteLength <= 5 * 1024 * 1024` (5 MB hard ceiling); rejects with `PAYLOAD_TOO_LARGE` if exceeded.
   - Inside `transactionSync`: increments `last_seq`, inserts `(seq, payload, now)` into `updates`, increments `delta_bytes`, updates `last_active_at`.
   - Broadcasts `[0x01][uint32BE seq][encryptedBlob]` to all other authenticated sockets; sends `{ "type": "update_ack", "seq": newSeq, "deltaCount": count, "deltaBytes": deltaBytes, "checkpointBytes": checkpointBytes }` to sender.

3. **Binary `0x02` — Compaction Checkpoint:**
   - Triggered by an Editor when `deltaCount >= 100` OR `deltaBytes >= 512 * 1024` (with random `0–2000 ms` jitter to minimize simultaneous compaction races).
   - **Client invariant:** `upToSeq` MUST be `<=` the highest contiguous `seq` decrypted and applied to the local `Y.Doc`, and the uploaded state MUST incorporate all updates through `upToSeq`.
   - Client -> Server: `[0x02][uint32BE upToSeq][encryptedFullStateBlob]`
   - Server checks `role === "editor"`, `upToSeq > checkpoint_seq && upToSeq <= last_seq`.
   - Size check: allowed if `encryptedFullStateBlob.byteLength <= 4 * 1024 * 1024` OR `encryptedFullStateBlob.byteLength < checkpoint_bytes + delta_bytes` (shrinking compaction always permitted to prevent deadlock).
   - Inside `transactionSync`: upserts `checkpoint`, deletes `updates WHERE seq <= upToSeq`, recomputes `checkpoint_bytes` and `delta_bytes`, updates `checkpoint_seq = upToSeq`.
   - Replies `{ "type": "compact_ack", "checkpointSeq": upToSeq, "checkpointBytes": CB, "deltaBytes": DB }`.

4. **Binary `0x03` — Awareness / Cursors:**
   - `[0x03][encryptedAwarenessBlob]` — requires `authenticated === true`; relayed in-memory to all other authenticated sockets, **never persisted to SQLite**.

5. **Snapshots (Binary `0x04` Create + Text JSON List/Get/Delete):**
   - `0x04` Create (Editor only): `[0x04][uint16BE metaLen][uint8 idLen][idUtf8][encMeta][encBody]`. Enforces max `20` snapshots and `snapshot_bytes + size <= 4 * 1024 * 1024`. Server replies `{ "type": "snapshot_saved", "id", "snapshotCount", "snapshotBytes" }` and broadcasts `{ "type": "snapshot_changed" }`.
   - `snapshot_list` -> `{ "type": "snapshot_list_res", "items": Array<{ id, metaBase64, sizeBytes, createdAt }> }` (authenticated read).
   - `snapshot_get` `{ "type": "snapshot_get", "id": "..." }` -> `{ "type": "snapshot_get_res", "id", "metaBase64", "bodyBase64" }`.
   - `snapshot_delete` `{ "type": "snapshot_delete", "id": "..." }` (Editor only) -> deletes row, updates `snapshot_bytes`, broadcasts `{ "type": "snapshot_changed" }`.

6. **WebSocket Keepalive (Hibernation-Friendly):**
   - `this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))` in `WorkspaceDO` constructor so heartbeats do not wake the hibernated Durable Object.

### 4.6 Y.Doc Structure & Encrypted Offline Storage

**`Y.Doc` Schema:**

- `ydoc.getMap("meta")`:
  - `workspaceName: string` (default `"Untitled Workspace"`)
  - `createdAt: number`
  - `schemaBindings: Y.Map<string>` (`jsonDocId -> schemaDocId`)
- `ydoc.getMap("documents")`: `Y.Map<Y.Map<unknown>>` (max `25` entries)
  - `id: string`, `name: string`, `kind: "json" | "markdown"`, `order: number`, `createdAt: number`, `content: Y.Text`

**Encrypted IndexedDB Store (`src/storage/encrypted-idb.ts`):**

- Replaces plaintext `y-indexeddb` so local browser storage never contains unencrypted Documents.
- Database `collab-ws-e2ee-v1`, object store `workspaces` keyed by `workspaceId`, storing `{ lastSyncedSeq: number, encryptedCheckpoint: Uint8Array | null, encryptedOutbox: Uint8Array[], updatedAt: number }`.
- Every local edit appends an encrypted update to `encryptedOutbox`; on reconnect, the provider syncs from `lastSyncedSeq` and flushes queued `encryptedOutbox` frames cleanly.

---

## 5. Workbench Feature Specification

### A. JSON Workbench

- **View Switcher (per JSON Pane):** `Code` | `Tree` | `Table`
  - **Code View:** CodeMirror 6 (`@codemirror/lang-json`, bracket matching, folding, search/replace, inline syntax & JSON Schema diagnostics, live Yjs cursors via `y-codemirror.next`).
  - **Two-Way Tree View:** Virtualized collapsible tree with inline value editing, type switcher, key rename, add/delete/duplicate node, copy JSONPath, and search/filter. Structural mutations translate via `jsonc-parser` (`parseTree`, `modify`, `applyEdits`) into minimal source-offset `Y.Text` edits inside `ydoc.transact()`. Invalid JSON shows a non-destructive banner with 1-click **Repair JSON** (`jsonrepair`).
  - **Two-Way Table View:** Auto-detects arrays of objects (or selectable array JSONPath / flat root object rows) with sortable/filterable columns and inline cell edits patched back to `Y.Text` via `jsonc-parser`.
- **JSON Toolbar:** Format (2/4 spaces), Minify, Repair (`jsonrepair`), Sort Keys (recursive asc/desc), Copy, Download `.json`.
- **Live Query Drawer (`@jsonquerylang/jsonquery`):** Debounced (`150 ms`) query bar with quick-insert recipe chips (`filter`, `pick`, `sort`, `map`, `groupBy`, `uniq`), execution timing & item count, and **Copy Result / Open as New Document / Replace Active Document** (Editors only).
- **Semantic JSON Compare (`jsondiffpatch`):** Compare any two JSON Documents (or pasted JSON / loaded Snapshot) side-by-side, ignoring whitespace and optionally key order, with next/prev diff navigation and per-path **Apply** for Editors.
- **JSON Schema Validation (`ajv` + `ajv-formats`):** Bind any `.json` Document in the Workspace as the schema for another JSON Document; debounced (`250 ms`) validation errors mapped via `jsonc-parser` offsets to CodeMirror diagnostics and Tree badges.

### B. Markdown Workbench (StackEdit-Inspired)

- **View Modes (per Markdown Pane):** `Split` (default, line-mapped synced scroll) | `Edit` | `Preview`.
- **Editor:** CodeMirror 6 (`@codemirror/lang-markdown`) + formatting toolbar (Bold, Italic, Heading, Code, Link, Table, Task List, Callout) + live Yjs cursors.
- **Live Preview Pipeline:** `unified` + `remark-parse` + `remark-gfm` + `remark-math` + `remark-rehype` + `rehype-katex` + `rehype-sanitize` (strict XSS sanitization allowing KaTeX/code classes while stripping `<script>`, event handlers, and `javascript:` URLs) + lazy-loaded **Shiki** syntax highlighting + async **Mermaid** diagram rendering with isolated syntax-error fallback.
- **Outline / TOC & Export:** Auto-extracted `H1–H4` Outline drawer with jump-to-heading; export `.md`, standalone styled `.html`, and clean **Print / Save as PDF** stylesheet.

### C. Collaboration, Layout & Deployment

- **Layout:** Dark-first IDE theme (+ Light mode toggle), collapsible File Sidebar + 1–2 resizable Panes (`react-resizable-panels`) + collapsible bottom Drawer (`Query` | `Schema` | `Compare`), `Cmd/Ctrl+K` Command Palette.
- **Header:** Inline Workspace Name, `[E2EE 🔒]` security popover, active Collaborator avatars + local display name editor, **Snapshots** modal, **Share** modal (Edit Link vs. View-Only Link with fragment security note), **Storage Meter** (against 4 MB cap), connection badge (`Local Scratchpad` / `Synced` / `Syncing` / `Offline` / `Read-Only`).
- **View-Only Mode UX:** Viewers see a `"View Only"` pill, CodeMirror is read-only, and mutating buttons are disabled — while Viewers can still switch Code/Tree/Table/Preview, run `jsonquery`, compare Documents, and export locally.
- **Monorepo Layout (`npm` workspaces):**
  - `packages/shared` (`@collab-ws/shared`): Wire protocol binary codecs, control message types, and guardrail constants.
  - `apps/web` (`@collab-ws/web`): React 19 + Vite 6 + TypeScript + Tailwind SPA (`npm run dev` runs Vite on `:5173` with `/api` HTTP + WebSocket proxy to `127.0.0.1:8787`).
  - `apps/worker` (`@collab-ws/worker`): Cloudflare Worker + `WorkspaceDO` (`wrangler dev --port 8787` locally, `workerd` runtime tests via `@cloudflare/vitest-plugin`).
- **Deployment (`apps/worker/wrangler.jsonc`):** `main: "src/index.ts"`, `compatibility_date: "2026-12-13"`, `observability.enabled: true`, `observability.traces.enabled: true` (structured JSON logs emitting only workspaceId prefix, status, and byte counts — never tokens or payloads), `new_sqlite_classes: ["WorkspaceDO"]`, `assets: { directory: "../web/dist", not_found_handling: "single-page-application", binding: "ASSETS" }`, `*.workers.dev` default + commented custom subdomain `routes` block.

---

## 6. What's Left to the Builder

- Exact Tailwind CSS color tokens, typography pairing, and `lucide-react` icon selection.
- Exact CodeMirror 6 dark/light themes and secondary keyboard shortcuts beyond `Cmd/Ctrl+K` and `Cmd/Ctrl+S`.
- Exact Vite manual-chunks configuration so `mermaid`, `shiki`, and `katex` load asynchronously without bloating the initial bundle.
