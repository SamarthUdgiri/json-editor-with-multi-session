# Collaborative JSON & Markdown Workspace

A zero-knowledge, real-time collaborative developer workbench for editing, querying, comparing, and previewing JSON and Markdown artifacts.

## Language

**Workspace**:
A shared, encrypted container holding JSON and Markdown Documents, Snapshots, and connected Collaborators.
_Avoid_: Room, project, session, repo

**Document**:
A single `.json` or `.md` text artifact inside a Workspace.
_Avoid_: File, tab, note, buffer

**Share Link**:
A capability URL granting Editor or Viewer access to a Workspace, carrying the decryption key solely in its URL `#fragment`.
_Avoid_: Invite link, room URL, session link

**Collaborator**:
A browser participant currently connected to a Workspace with Editor or Viewer permission.
_Avoid_: User, member, peer, client

**Pane**:
One viewport slot in the split workbench displaying a Document, a Markdown Preview, or a Compare View.
_Avoid_: Window, tab group, frame

**Snapshot**:
A named, point-in-time encrypted archive of all Documents in a Workspace that any Editor can inspect or restore.
_Avoid_: Version, backup, commit, checkpoint

**Compaction Checkpoint**:
An encrypted full-state roll-up of the live Workspace state stored by the server so newly joining Collaborators do not replay unbounded incremental deltas.
_Avoid_: Snapshot, savepoint
