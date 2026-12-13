# Collaborative JSON & Markdown Workspace

Zero-knowledge, end-to-end encrypted real-time collaborative workbench for `.json` and `.md` documents, built to run on Cloudflare Workers Free + SQLite-backed Durable Objects under a custom subdomain.

## Documentation & Architecture

- [Domain Glossary](./GLOSSARY.md)
- [Architecture Decision Records](./docs/adr/)
  - [0001: Single SQLite Durable Object with Encrypted Log & Client Compaction](./docs/adr/0001-single-do-encrypted-log.md)
  - [0002: Zero-Knowledge E2EE Capability Links & First-Frame WebSocket Auth](./docs/adr/0002-e2ee-capability-links.md)
  - [0003: Unified React 19 + CodeMirror 6 + Yjs Engine](./docs/adr/0003-codemirror-yjs-unified-editor.md)
- [Design Specification](./docs/superpowers/specs/2026-12-13-collab-json-md-workspace-design.md)
- [Implementation Plan](./docs/superpowers/plans/2026-12-13-collab-json-md-workspace.md)

## Planned Tech Stack

- **Edge & Realtime:** Cloudflare Workers + Workers Static Assets + SQLite Durable Objects (WebSocket Hibernation API) via `@cloudflare/vite-plugin`
- **CRDT & Offline Sync:** `yjs`, `y-protocols`, `y-codemirror.next`, custom AES-256-GCM encrypted IndexedDB persistence
- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS, `react-resizable-panels`, `lucide-react`
- **Editors & JSON Power Tools:** CodeMirror 6, `@jsonquerylang/jsonquery`, `jsonc-parser`, `jsonrepair`, `jsondiffpatch`, `ajv` + `ajv-formats`
- **Markdown Pipeline:** `unified`, `remark-gfm`, `remark-math`, `rehype-katex`, `rehype-sanitize`, `shiki`, `mermaid`
- **Testing:** Vitest + `@cloudflare/vitest-plugin` (`workerd` runtime tests for Durable Objects)
