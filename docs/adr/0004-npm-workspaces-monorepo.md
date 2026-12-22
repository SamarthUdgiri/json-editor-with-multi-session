# 0004: npm Workspaces Monorepo (`packages/shared`, `apps/web`, `apps/worker`)

Status: accepted

## Context

The project pairs a browser React 19 SPA (`jsdom` + DOM APIs) with a Cloudflare Workers + SQLite Durable Objects backend (`@cloudflare/workers-types` + `workerd` runtime) that must share exact binary wire-protocol codecs and application guardrail constants without type conflicts or duplicated definitions.

## Decision

Organize the repository as a native `npm` workspaces monorepo:

- `packages/shared` (`@collab-ws/shared`) — zero-dependency TypeScript constants and binary/control wire-protocol codecs.
- `apps/web` (`@collab-ws/web`) — React 19 + Vite + Tailwind SPA, CodeMirror 6, Yjs, JSON/Markdown tooling, and browser E2EE crypto/IndexedDB. Locally, Vite (`:5173`) proxies `/api` (HTTP + WebSocket) to `wrangler dev` (`:8787`).
- `apps/worker` (`@collab-ws/worker`) — Cloudflare Worker entrypoint + `WorkspaceDO` SQLite Durable Object, whose `wrangler.jsonc` serves `../web/dist` via Workers Static Assets in production.

## Considered Options

- **Single root package:** Mixes DOM and Cloudflare Workers global types in one `tsconfig.json` and one Vitest environment, causing type collisions (`WebSocket`, `Request`, `Response`, `crypto`).
- **Separate frontend and backend repositories:** Requires publishing or duplicating the binary wire protocol and makes atomic full-stack commits and single-Worker deployment harder.

## Consequences

Clean `tsconfig` and Vitest runtime isolation (`node` for `shared`, `jsdom` for `web`, `workerd` for `worker`) with zero external monorepo tool overhead (`npm` workspaces only) and a single-Worker production deployment (`npm run deploy`).
