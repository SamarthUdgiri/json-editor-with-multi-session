# 0001: Single SQLite Durable Object per Workspace with Encrypted Log and Client Compaction

Status: accepted

## Context

Each collaborative Workspace requires real-time WebSocket fan-out, durable persistence across sessions, and strict adherence to Cloudflare Workers Free limits (`100,000` DO requests/day, `100,000` SQL rows written/day, `13,000` GB-s/day compute, `5 GB` account storage). Because the server is zero-knowledge and cannot decrypt or merge CRDT updates, it cannot compact Yjs state server-side.

## Decision

Every Workspace maps deterministically (`WORKSPACE_DO.getByName(workspaceId)`) to a single SQLite-backed Durable Object (`new_sqlite_classes`) using the WebSocket Hibernation API. The DO persists an append-only `updates` table of encrypted Yjs deltas, a single `checkpoint` row, and a separate lazy-loaded `snapshots` table. When `deltaCount >= 100` or `deltaBytes >= 512 KB`, an active Editor uploads a gzipped+encrypted `Y.encodeStateAsUpdate` Compaction Checkpoint covering `upToSeq` (strictly `<=` the highest contiguous `seq` applied locally), and the DO transactionally deletes `updates WHERE seq <= upToSeq`. Live state has a `4 MB` checkpoint soft cap and `5 MB` hard ceiling, with shrinking compactions always permitted so a Workspace cannot deadlock when deleting Documents.

## Considered Options

- **Manifest DO + Per-File DOs:** Multiplies WebSocket connections and DO request/write burn against the `100k/day` Free cap and complicates atomic cross-Document Snapshots.
- **Server-Side Yjs Merge:** Incompatible with Zero-Knowledge E2EE since the server would need plaintext access to CRDT frames.

## Consequences

Works cleanly inside Cloudflare Free tier limits with a single WebSocket per browser tab and atomic multi-Document Snapshots. Deltas with `seq > upToSeq` are retained across concurrent compactions and merged idempotently by Yjs. Joining Collaborators load the full live Workspace `Y.Doc` at once, capping practical live payload size at `4 MB` compressed.
