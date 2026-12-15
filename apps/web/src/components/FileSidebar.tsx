import { useRef, useState, type ChangeEvent } from "react";
import { LIMITS } from "@collab-ws/shared";
import {
  Columns2,
  FileJson,
  FilePlus2,
  FileText,
  Pencil,
  Trash2,
  Upload,
} from "lucide-react";
import type { DocKind, WorkspaceDocumentMeta } from "../collab/workspace-doc";

export interface FileSidebarProps {
  documents: WorkspaceDocumentMeta[];
  pane1DocId: string | null;
  pane2DocId: string | null;
  splitPaneOpen: boolean;
  readOnly: boolean;
  onSelectPane1: (docId: string) => void;
  onOpenInPane2: (docId: string) => void;
  onCreateDoc: (name: string, kind: DocKind, initialContent?: string) => void;
  onRenameDoc: (docId: string, name: string) => void;
  onDeleteDoc: (docId: string) => void;
}

function defaultContentForKind(kind: DocKind, name: string): string {
  if (kind === "json") {
    return "{\n  \n}\n";
  }
  const title = name.replace(/\.(md|markdown)$/i, "") || "Notes";
  return `# ${title}\n\n`;
}

function normalizeFilename(raw: string, kind: DocKind): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return kind === "json" ? "untitled.json" : "notes.md";
  }
  if (kind === "json" && !trimmed.toLowerCase().endsWith(".json")) {
    return `${trimmed}.json`;
  }
  if (kind === "markdown" && !/\.(md|markdown)$/i.test(trimmed)) {
    return `${trimmed}.md`;
  }
  return trimmed;
}

function inferKindFromFilename(filename: string): DocKind {
  return /\.(md|markdown|txt)$/i.test(filename) ? "markdown" : "json";
}

export function FileSidebar({
  documents,
  pane1DocId,
  pane2DocId,
  splitPaneOpen,
  readOnly,
  onSelectPane1,
  onOpenInPane2,
  onCreateDoc,
  onRenameDoc,
  onDeleteDoc,
}: FileSidebarProps) {
  const [creatingKind, setCreatingKind] = useState<DocKind | null>(null);
  const [newDocName, setNewDocName] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const atLimit = documents.length >= LIMITS.MAX_DOCUMENTS;

  const startCreate = (kind: DocKind): void => {
    if (readOnly || atLimit) return;
    setCreatingKind(kind);
    const suffix = documents.length + 1;
    setNewDocName(kind === "json" ? `doc-${suffix}.json` : `note-${suffix}.md`);
  };

  const commitCreate = (): void => {
    if (!creatingKind || readOnly || atLimit) return;
    const finalName = normalizeFilename(newDocName, creatingKind);
    onCreateDoc(finalName, creatingKind, defaultContentForKind(creatingKind, finalName));
    setCreatingKind(null);
    setNewDocName("");
  };

  const commitRename = (docId: string, currentName: string): void => {
    if (readOnly) {
      setRenamingId(null);
      return;
    }
    const trimmed = renameDraft.trim();
    if (trimmed && trimmed !== currentName) {
      onRenameDoc(docId, trimmed);
    }
    setRenamingId(null);
  };

  const handleFileUpload = async (e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    setUploadError(null);
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = "";
    if (files.length === 0 || readOnly) return;

    let count = documents.length;
    for (const file of files) {
      if (count >= LIMITS.MAX_DOCUMENTS) {
        setUploadError(`Limit of ${LIMITS.MAX_DOCUMENTS} documents reached.`);
        break;
      }
      if (file.size > LIMITS.HARD_CEILING_BYTES) {
        setUploadError(
          `"${file.name}" exceeds the ${Math.round(LIMITS.HARD_CEILING_BYTES / (1024 * 1024))} MB document limit.`,
        );
        continue;
      }
      try {
        const text = await file.text();
        const kind = inferKindFromFilename(file.name);
        onCreateDoc(file.name, kind, text);
        count += 1;
      } catch (err) {
        setUploadError(
          err instanceof Error ? err.message : `Failed to import "${file.name}".`,
        );
        break;
      }
    }
  };

  return (
    <aside
      aria-label="Documents sidebar"
      className="flex h-full min-h-0 flex-col bg-[var(--bg-surface)] text-xs print:hidden"
    >
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
        <span className="font-semibold uppercase tracking-wider text-[11px] text-[var(--text-muted)]">
          Documents
        </span>
        <span
          data-testid="document-count"
          className={`font-mono text-[11px] ${
            atLimit ? "text-amber-300" : "text-[var(--text-muted)]"
          }`}
        >
          {documents.length}/{LIMITS.MAX_DOCUMENTS}
        </span>
      </div>

      {/* Create & Upload Actions */}
      <div className="flex flex-wrap items-center gap-1 border-b border-[var(--border-subtle)] px-2.5 py-2">
        <button
          type="button"
          disabled={readOnly || atLimit}
          onClick={() => startCreate("json")}
          className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <FilePlus2 className="h-3 w-3" />
          + JSON
        </button>
        <button
          type="button"
          disabled={readOnly || atLimit}
          onClick={() => startCreate("markdown")}
          className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <FilePlus2 className="h-3 w-3" />
          + MD
        </button>
        <button
          type="button"
          disabled={readOnly || atLimit}
          onClick={() => fileInputRef.current?.click()}
          className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Upload className="h-3 w-3" />
          Upload
        </button>
        <input
          ref={fileInputRef}
          type="file"
          aria-label="Upload JSON or Markdown files"
          accept=".json,.md,.markdown,.txt"
          multiple
          onChange={(e) => void handleFileUpload(e)}
          className="hidden"
        />
      </div>

      {creatingKind && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2">
          <div className="mb-1 text-[11px] text-[var(--text-secondary)]">
            New {creatingKind === "json" ? "JSON" : "Markdown"} document
          </div>
          <div className="flex items-center gap-1">
            <input
              type="text"
              aria-label="New document name"
              autoFocus
              value={newDocName}
              onChange={(e) => setNewDocName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  commitCreate();
                } else if (e.key === "Escape") {
                  setCreatingKind(null);
                }
              }}
              className="min-w-0 flex-1 rounded border border-[var(--accent-primary)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)] focus:outline-none"
            />
            <button
              type="button"
              onClick={commitCreate}
              className="rounded bg-[var(--accent-primary)] px-2 py-1 text-[11px] font-semibold text-slate-950"
            >
              Add
            </button>
          </div>
        </div>
      )}

      {uploadError && (
        <div role="alert" className="border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-300">
          {uploadError}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {documents.length === 0 ? (
          <p className="px-2 py-4 text-center text-[var(--text-muted)]">
            No documents yet.
          </p>
        ) : (
          <ul className="space-y-0.5">
            {documents.map((doc) => {
              const isPane1 = doc.id === pane1DocId;
              const isPane2 = splitPaneOpen && doc.id === pane2DocId;
              const isRenaming = renamingId === doc.id;

              return (
                <li
                  key={doc.id}
                  className={`group flex items-center justify-between gap-1 rounded px-2 py-1.5 ${
                    isPane1
                      ? "bg-[var(--accent-primary)]/15 text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {isRenaming ? (
                    <input
                      type="text"
                      aria-label={`Rename input for ${doc.name}`}
                      autoFocus
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={() => commitRename(doc.id, doc.name)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          commitRename(doc.id, doc.name);
                        } else if (e.key === "Escape") {
                          setRenamingId(null);
                        }
                      }}
                      className="min-w-0 flex-1 rounded border border-[var(--accent-primary)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-xs text-[var(--text-primary)] focus:outline-none"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => onSelectPane1(doc.id)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      {doc.kind === "json" ? (
                        <FileJson className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                      ) : (
                        <FileText className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                      )}
                      <span className="truncate font-medium">{doc.name}</span>
                      {isPane1 && (
                        <span className="shrink-0 rounded bg-[var(--accent-primary)]/25 px-1 text-[9px] font-semibold text-[var(--accent-primary)]">
                          P1
                        </span>
                      )}
                      {isPane2 && (
                        <span className="shrink-0 rounded bg-emerald-500/20 px-1 text-[9px] font-semibold text-emerald-300">
                          P2
                        </span>
                      )}
                    </button>
                  )}

                  {!isRenaming && (
                    <div className="flex shrink-0 items-center gap-0.5 opacity-80 group-hover:opacity-100">
                      <button
                        type="button"
                        aria-label={`Open ${doc.name} in Split Pane 2`}
                        title="Open in Split Pane 2"
                        onClick={() => onOpenInPane2(doc.id)}
                        className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                      >
                        <Columns2 className="h-3 w-3" />
                      </button>
                      {!readOnly && (
                        <>
                          <button
                            type="button"
                            aria-label={`Rename ${doc.name}`}
                            title="Rename"
                            onClick={() => {
                              setRenameDraft(doc.name);
                              setRenamingId(doc.id);
                            }}
                            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                          >
                            <Pencil className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            aria-label={`Delete ${doc.name}`}
                            title="Delete"
                            onClick={() => onDeleteDoc(doc.id)}
                            className="rounded p-1 text-[var(--text-muted)] hover:bg-red-500/15 hover:text-red-400"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
