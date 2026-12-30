# Collaborative JSON & Markdown Workspace

Zero-knowledge, end-to-end encrypted real-time collaborative workbench for `.json` and `.md` documents, structured as an `npm` workspaces monorepo deployed as a single Cloudflare Worker (Workers Static Assets + SQLite Durable Objects).

## Monorepo Structure

```text
.
├── package.json                        # Root npm workspaces ("packages/*", "apps/*")
├── tsconfig.base.json                  # Shared strict TypeScript configuration
├── eslint.config.mjs                   # Root ESLint flat config (workspace-scoped globals)
├── .prettierrc.json                    # Shared Prettier formatting rules
├── .fallowrc.json                      # Fallow dead-code, duplication & complexity config
├── packages/
│   └── shared/                         # @collab-ws/shared — wire protocol & guardrail constants
└── apps/
    ├── web/                            # @collab-ws/web — React 19 + Vite SPA + E2EE + editors
    └── worker/                         # @collab-ws/worker — Cloudflare Worker + WorkspaceDO (SQLite)
```

## Documentation & Architecture

- [Domain Glossary](./GLOSSARY.md)
- [Architecture Decision Records](./docs/adr/)
  - [0001: Single SQLite Durable Object with Encrypted Log & Client Compaction](./docs/adr/0001-single-do-encrypted-log.md)
  - [0002: Zero-Knowledge E2EE Capability Links & First-Frame WebSocket Auth](./docs/adr/0002-e2ee-capability-links.md)
  - [0003: Unified React 19 + CodeMirror 6 + Yjs Engine](./docs/adr/0003-codemirror-yjs-unified-editor.md)
  - [0004: npm Workspaces Monorepo](./docs/adr/0004-npm-workspaces-monorepo.md)
- [Design Specification](./docs/superpowers/specs/2026-12-13-collab-json-md-workspace-design.md)
- [Implementation Plan](./docs/superpowers/plans/2026-12-13-collab-json-md-workspace.md)

## Prerequisites

- **Node.js** `>= 22.0.0` (with `npm`)
- A **Cloudflare account** (Cloudflare Workers Free plan supports SQLite-backed Durable Objects and Workers Static Assets) when deploying

## Local Development

Install dependencies across all workspaces:

```bash
npm install
```

Start the local Worker (`wrangler dev` on `http://127.0.0.1:8787`) and Vite HMR frontend (`http://localhost:5173`, proxying `/api` HTTP and WebSocket traffic to the Worker) together:

```bash
npm run dev
```

- Opening `http://localhost:5173/` starts a **local scratchpad** in-browser with zero backend requests.
- Clicking **Create & Share Live Workspace** provisions a workspace via `POST /api/workspaces` and promotes the URL to `/w/<workspaceId>#k=<aesKey>&e=<editToken>`.
- The `#k` encryption key and `#e` edit capability stay strictly in the browser URL fragment and are never transmitted to the server.

## Testing, Typechecking & Production Build

Run all workspace test suites (`@collab-ws/shared`, `@collab-ws/web` in `jsdom`, and `@collab-ws/worker` including full E2EE multi-client tests inside `workerd`):

```bash
npm test
```

Run strict TypeScript checks (`tsc --noEmit`) across all workspaces:

```bash
npm run typecheck
```

Build the optimized SPA bundle (splitting `mermaid`, `shiki`, `katex`, and `codemirror` chunks) into `apps/web/dist`:

```bash
npm run build
```

Verify the Worker + Static Assets bundle without uploading:

```bash
npm exec -w @collab-ws/worker -- wrangler deploy --dry-run
```

## Linting, Formatting & Static Analysis

Root tooling runs across all three workspaces while keeping `packages/shared` zero-dependency and preserving per-workspace runtime globals (`shared` Node, `web` browser/worker + React 19 hooks/refresh, `worker` serviceworker). Generated `apps/worker/worker-configuration.d.ts` is ignored by all three tools.

Check or fix ESLint rules (`eslint.config.mjs`):

```bash
npm run lint
npm run lint:fix
```

Check or apply Prettier formatting (`.prettierrc.json` / `.prettierignore`):

```bash
npm run format:check
npm run format
```

Run Fallow static analysis (`.fallowrc.json`) for dead code, unused/unlisted dependencies, duplication, and complexity hotspots:

```bash
npm run fallow
npx fallow audit --base main   # Check only newly introduced issues on a branch
```

## Deploying to Cloudflare (`*.workers.dev`)

Authenticate Wrangler with your Cloudflare account once:

```bash
npx wrangler login
```

Build the frontend and deploy the single Worker + Static Assets + `WorkspaceDO` SQLite Durable Object to your `*.workers.dev` subdomain:

```bash
npm run deploy
```

`apps/worker/wrangler.jsonc` configures:

- `compatibility_date`: `"2026-12-13"`
- `observability`: `enabled: true` with `traces.enabled: true`
- `migrations`: `v1` with `new_sqlite_classes: ["WorkspaceDO"]`
- `assets`: `{ directory: "../web/dist", not_found_handling: "single-page-application", binding: "ASSETS" }` so `/w/<workspaceId>` deep links serve `index.html` cleanly

## Enabling a Custom Subdomain

To serve the app from a custom subdomain on a Cloudflare-managed DNS zone (instead of `*.workers.dev`), edit `apps/worker/wrangler.jsonc` and uncomment the `routes` block at the bottom:

```jsonc
  "routes": [{ "pattern": "pad.yourdomain.com", "custom_domain": true }]
```

Replace `pad.yourdomain.com` with your desired subdomain, then run `npm run deploy`. Cloudflare automatically creates the DNS record and TLS certificate for the custom domain.

## Cloudflare Turnstile Protection

`POST /api/workspaces` is protected by Cloudflare Turnstile:

1. **Client widget (`apps/web/src/App.tsx`)**: Configure build-time `VITE_TURNSTILE_SITE_KEY` (for example, in ignored `apps/web/.env.production.local` or your shell/CI environment) using action `"create_workspace"`. The single-use widget resets automatically after failed attempts.
2. **Production hostname allowlist (`TURNSTILE_HOSTNAMES`)**: Configure comma-separated production hostnames in the Cloudflare Worker Dashboard (`keep_vars: true` in `apps/worker/wrangler.jsonc` preserves dashboard variables across deploys) or uncomment `vars.TURNSTILE_HOSTNAMES` locally. Never add `localhost` or `127.0.0.1` to production `TURNSTILE_HOSTNAMES`.
3. **Worker secret (`TURNSTILE_SECRET_KEY`)**: Store the widget secret in your Cloudflare Worker environment (`wrangler secret put TURNSTILE_SECRET_KEY` or Cloudflare Dashboard). `apps/worker/src/index.ts` fails closed with `503` if unset (unless `ALLOW_UNAUTH_CREATE=1`), and requires `success === true`, `action === "create_workspace"`, and a hostname matching `TURNSTILE_HOSTNAMES`, with `AbortSignal.timeout(10_000)`.
4. **Local development**: Put `TURNSTILE_SECRET_KEY=<secret>` and `TURNSTILE_HOSTNAMES=localhost,127.0.0.1` in ignored `apps/worker/.dev.vars` (or set `ALLOW_UNAUTH_CREATE=1` in local `.dev.vars` to bypass Turnstile locally).
