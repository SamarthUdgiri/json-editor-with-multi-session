# 0003: Unified React 19, CodeMirror 6, and Yjs Engine

Status: accepted

## Context

The workbench must support both power JSON editing (Code, interactive Tree, Table, `@jsonquerylang/jsonquery`, semantic Compare, JSON Schema validation) and StackEdit-class Markdown editing (synced live preview, GFM, KaTeX, Mermaid, Shiki, TOC) with character-level multi-user CRDT cursors.

## Decision

Build both JSON and Markdown editors on React 19, TypeScript, Vite, Tailwind CSS, CodeMirror 6 (`y-codemirror.next`), and `@jsonquerylang/jsonquery`. Interactive JSON Tree and Table views are two-way editable using `jsonc-parser` (`parseTree`, `modify`, `applyEdits`) to translate structural edits into minimal source-offset patches on each Document's `Y.Text` inside a single `ydoc.transact()`.

## Considered Options

- **Embedding `svelte-jsoneditor`:** Faster out-of-the-box JSON Tree/Table UI, but introduces Svelte/React integration friction and lacks native character-level multi-user Yjs live cursors inside Tree and Table modes.

## Consequences

Live multi-user cursors and character-level CRDT convergence work natively across Code and Markdown views, and Tree/Table mutations preserve formatting and concurrent Code-view edits without full-document `JSON.stringify` overwrites. Requires maintaining custom React Tree/Table/Diff components and source-offset patch helpers.
