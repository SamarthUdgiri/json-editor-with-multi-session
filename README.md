# Collaborative JSON & Markdown Workspace

Zero-knowledge, end-to-end encrypted real-time collaborative workbench for `.json` and `.md` documents, structured as an `npm` workspaces monorepo deployed as a single Cloudflare Worker (Workers Static Assets + SQLite Durable Objects).

## Monorepo Structure

```text
.
├── package.json                        # Root npm workspaces ("packages/*", "apps/*")
├── tsconfig.base.json                  # Shared strict TypeScript configuration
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

## Planned Workspace Commands

- `npm install` — Install dependencies for all workspaces (`@collab-ws/shared`, `@collab-ws/web`, `@collab-ws/worker`)
- `npm run dev` — Run `wrangler dev` (`:8787`) and Vite HMR (`:5173`, proxying `/api` + WebSockets) together
- `npm test` — Run all workspace test suites (`shared`, `web`, and `worker` in `workerd`)
- `npm run typecheck` — Run `tsc --noEmit` across all workspaces
- `npm run build` — Build the production SPA bundle into `apps/web/dist`
- `npm run deploy` — Build `apps/web` and deploy `apps/worker` (with Static Assets) to Cloudflare
