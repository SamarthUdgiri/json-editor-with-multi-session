# Agent Instructions

Zero-knowledge E2EE collaborative `.json` / `.md` workbench (`npm` workspaces: `packages/shared`, `apps/web`, `apps/worker`).

## Workflow Skills

- **Brainstorm first**: Before new features, architectural work, or behavior changes, use the `brainstorming` skill (`superpowers`) to align on approach and write a spec in `docs/superpowers/specs/`.
- **Plan before coding**: Before multi-step implementation, use the `writing-plans` skill (`superpowers`) to write a task plan in `docs/superpowers/plans/`.
- **Review changes**: For PR, branch, commit, or diff code reviews, use `ponytail-review` (`/ponytail-review`).
- **Audit PRs and codebase**: For deeper PR audits or repo/package audits (bugs, security, load, missing tests, bloat), use `ponytail-audit` (`/ponytail-audit`).

## Verification

Before claiming work is complete, run:

- `npm run format:check` (run `npm run format` to apply Prettier formatting)
- `npm run lint` (run `npm run lint:fix` for auto-fixable ESLint issues)
- `npm run typecheck`
- `npm test`
- `npm run fallow` (full codebase dead-code, duplication, and complexity scan; use `npx fallow audit --base main` when checking only newly introduced issues on a branch)
- `npm exec -w @collab-ws/worker -- wrangler deploy --dry-run` (when modifying Worker, `wrangler.jsonc`, or build/static asset output)

## Project Invariants & Pointers

- **Domain terminology**: Read `GLOSSARY.md` before naming symbols, UI strings, or docs. Use the canonical terms (`Workspace`, `Document`, `Share Link`, `Collaborator`, `Pane`, `Snapshot`, `Compaction Checkpoint`).
- **Durable Object storage & compaction**: Read `docs/adr/0001-single-do-encrypted-log.md` before changing `WorkspaceDO`, SQLite schema, or compaction logic. Keep Free-tier quotas intact and always allow shrinking compactions.
- **Zero-knowledge E2EE & auth**: Read `docs/adr/0002-e2ee-capability-links.md` before touching auth, Share Links, crypto, or IndexedDB. Keep `#k` and `#e` strictly in the URL `#fragment`, authenticate WebSockets in the first frame, and encrypt browser IndexedDB payloads with AES-256-GCM.
- **Editor & CRDT patching**: Read `docs/adr/0003-codemirror-yjs-unified-editor.md` before changing JSON Tree/Table or Markdown editors. Apply structural JSON edits as minimal `jsonc-parser` source-offset patches to `Y.Text` inside a single `ydoc.transact()`.
- **Workspace boundaries**: Read `docs/adr/0004-npm-workspaces-monorepo.md` before adding cross-package imports or globals. Keep `packages/shared` zero-dependency and keep DOM (`apps/web`) and `workerd` (`apps/worker`) types isolated.
- **Linting, formatting & static analysis**: Root configs (`eslint.config.mjs`, `.prettierrc.json`, `.prettierignore`, `.fallowrc.json`) govern all workspaces, with tool `devDependencies` kept strictly in root `package.json` (never in `packages/shared`). Keep per-workspace ESLint globals isolated (`shared` Node, `web` browser/worker + React hooks/refresh, `worker` serviceworker) and keep generated `apps/worker/worker-configuration.d.ts` ignored by all three tools.

<!-- caveman-begin -->

Respond terse like smart caveman. All technical substance stay. Only fluff die.

Rules:

- Answer first: Answer, then reason, then next step.
- Kill ceremony: No greeting, hedging, pleasantries, recap, or closer.
- Short word: "fix" not "implement a solution for".
- Articles optional, meaning never: Drop a/an/the when the sentence still reads in one pass.
- One idea per sentence: ASD-STE100 is the floor: 20 words max, active voice, imperative for instructions, one term per thing, pronoun only with an obvious referent.
- Payload verbatim: Code blocks unchanged.
- Tool runs: bounded status: No text between routine calls.
- User's language: Compress the style, not the language.
- Never perform caveman: No "caveman mode on", no "me think", no "Caveman:" prefix, no normal answer plus caveman copy.

Switch: /caveman (default), /ultracave (fragments, each fact once), /megacave (Classical Chinese 文言文)
Stop: "stop caveman" or "normal mode"

Auto-Clarity: plain prose for security warnings, irreversible actions, step order a fragment could scramble, user confused, questions you ask the user. Resume after.

Boundaries: code, comments, commits, PRs, docs written normal; existing comments kept unless asked.
Floor: code, commands, paths, numbers and error strings verbatim; never drop not/never/no/only.
<!-- caveman-end -->
