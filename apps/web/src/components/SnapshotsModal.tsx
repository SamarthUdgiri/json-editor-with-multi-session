import { useCallback, useEffect, useState } from "react";
import { LIMITS } from "@collab-ws/shared";
import { Camera, Eye, RefreshCw, RotateCcw, Trash2, X } from "lucide-react";
import type { E2EESyncProvider, SnapshotSummary } from "../collab/sync-provider";
import type { SnapshotPayload, WorkspaceDoc } from "../collab/workspace-doc";
import { formatStorageBytes } from "./StorageMeter";

export interface SnapshotsModalProps {
  open: boolean;
  onClose: () => void;
  workspaceDoc: WorkspaceDoc;
  provider: E2EESyncProvider | null;
  readOnly: boolean;
  displayName: string;
  snapshotBytes: number;
}

export function SnapshotsModal({
  open,
  onClose,
  workspaceDoc,
  provider,
  readOnly,
  displayName,
  snapshotBytes,
}: SnapshotsModalProps) {
  const [items, setItems] = useState<SnapshotSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [label, setLabel] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inspected, setInspected] = useState<SnapshotPayload | null>(null);

  const refreshList = useCallback(async () => {
    if (!provider) return;
    setLoading(true);
    setError(null);
    try {
      const list = await provider.listSnapshots();
      setItems(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load snapshots");
    } finally {
      setLoading(false);
    }
  }, [provider]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !provider) return;
    void refreshList();
    const onChanged = (): void => {
      void refreshList();
    };
    provider.on("snapshots-changed", onChanged);
    return () => {
      provider.off("snapshots-changed", onChanged);
    };
  }, [open, provider, refreshList]);

  if (!open) {
    return null;
  }

  const atCountLimit = items.length >= LIMITS.MAX_SNAPSHOTS;

  const handleCreate = async (): Promise<void> => {
    if (!provider || readOnly || atCountLimit) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const finalLabel = label.trim() || `Snapshot ${new Date().toLocaleTimeString()}`;
      await provider.createSnapshot(finalLabel, displayName);
      setLabel("");
      setNotice(`Saved "${finalLabel}".`);
      await refreshList();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create snapshot");
    } finally {
      setSaving(false);
    }
  };

  const handleInspect = async (id: string): Promise<void> => {
    if (!provider) return;
    setError(null);
    try {
      const payload = await provider.loadSnapshot(id);
      setInspected(payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to inspect snapshot");
    }
  };

  const handleRestore = async (id: string): Promise<void> => {
    if (!provider || readOnly) return;
    setError(null);
    setNotice(null);
    try {
      const payload =
        inspected && inspected.id === id ? inspected : await provider.loadSnapshot(id);
      workspaceDoc.restoreSnapshot(payload);
      setNotice(`Restored "${payload.label}" (${payload.documents.length} documents).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to restore snapshot");
    }
  };

  const handleDelete = async (id: string): Promise<void> => {
    if (!provider || readOnly) return;
    setError(null);
    setNotice(null);
    try {
      await provider.deleteSnapshot(id);
      if (inspected?.id === id) {
        setInspected(null);
      }
      await refreshList();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete snapshot");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 print:hidden"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="snapshots-modal-title"
        className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] p-5 text-xs text-[var(--text-primary)] shadow-2xl"
      >
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Camera className="h-4 w-4 text-[var(--accent-primary)]" />
            <h2 id="snapshots-modal-title" className="text-sm font-semibold">
              Encrypted Snapshots
            </h2>
            {provider && (
              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                {items.length}/{LIMITS.MAX_SNAPSHOTS} · {formatStorageBytes(snapshotBytes)} /{" "}
                {formatStorageBytes(LIMITS.SNAPSHOT_TOTAL_BYTES)}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            {provider && (
              <button
                type="button"
                aria-label="Refresh snapshots"
                onClick={() => void refreshList()}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
              </button>
            )}
            <button
              type="button"
              aria-label="Close snapshots modal"
              onClick={onClose}
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {!provider ? (
          <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 text-[var(--text-secondary)]">
            Snapshots are stored encrypted on the live workspace server. Click{" "}
            <strong className="text-[var(--text-primary)]">
              Create &amp; Share Live Workspace
            </strong>{" "}
            first to enable encrypted Snapshots.
          </div>
        ) : (
          <>
            {!readOnly && (
              <div className="mb-3 flex items-center gap-2">
                <input
                  type="text"
                  aria-label="Snapshot label"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      void handleCreate();
                    }
                  }}
                  placeholder="Snapshot label (e.g. Before refactor)"
                  className="min-w-0 flex-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none"
                />
                <button
                  type="button"
                  disabled={saving || atCountLimit}
                  onClick={() => void handleCreate()}
                  className="shrink-0 rounded bg-[var(--accent-primary)] px-3 py-1.5 font-semibold text-slate-950 hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {saving ? "Saving…" : "Create Snapshot"}
                </button>
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="mb-2 rounded border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-red-300"
              >
                {error}
              </div>
            )}

            {notice && (
              <div
                role="status"
                className="mb-2 rounded border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-emerald-300"
              >
                {notice}
              </div>
            )}

            <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-hidden md:grid-cols-2">
              {/* Snapshot List */}
              <div className="min-h-0 overflow-y-auto rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2">
                {loading && items.length === 0 ? (
                  <p className="p-3 text-center text-[var(--text-muted)]">Loading snapshots…</p>
                ) : items.length === 0 ? (
                  <p className="p-3 text-center text-[var(--text-muted)]">
                    No snapshots saved yet.
                  </p>
                ) : (
                  <ul className="space-y-1.5">
                    {items.map((item) => (
                      <li
                        key={item.id}
                        className={`rounded border p-2 ${
                          inspected?.id === item.id
                            ? "border-[var(--accent-primary)] bg-[var(--bg-surface)]"
                            : "border-[var(--border-subtle)] bg-[var(--bg-surface)]/60"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-semibold text-[var(--text-primary)]">
                              {item.label}
                            </div>
                            <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                              {item.authorName} · {new Date(item.createdAt).toLocaleString()} ·{" "}
                              {formatStorageBytes(item.sizeBytes)}
                            </div>
                          </div>
                        </div>
                        <div className="mt-2 flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleInspect(item.id)}
                            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <Eye className="h-3 w-3" />
                            Inspect
                          </button>
                          {!readOnly && (
                            <>
                              <button
                                type="button"
                                onClick={() => void handleRestore(item.id)}
                                className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-0.5 text-[11px] text-[var(--accent-primary)] hover:bg-[var(--bg-hover)]"
                              >
                                <RotateCcw className="h-3 w-3" />
                                Restore
                              </button>
                              <button
                                type="button"
                                aria-label={`Delete snapshot ${item.label}`}
                                onClick={() => void handleDelete(item.id)}
                                className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-0.5 text-[11px] text-red-400 hover:bg-red-500/10"
                              >
                                <Trash2 className="h-3 w-3" />
                                Delete
                              </button>
                            </>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Snapshot Inspector */}
              <div className="min-h-0 overflow-y-auto rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5">
                {!inspected ? (
                  <p className="p-3 text-center text-[var(--text-muted)]">
                    Select Inspect on a snapshot to preview its documents before restoring.
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
                      <div>
                        <div className="font-semibold text-[var(--text-primary)]">
                          {inspected.label}
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          {inspected.documents.length} documents
                        </div>
                      </div>
                      {!readOnly && (
                        <button
                          type="button"
                          onClick={() => void handleRestore(inspected.id)}
                          className="inline-flex items-center gap-1 rounded bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-semibold text-slate-950 hover:bg-[var(--accent-primary-hover)]"
                        >
                          <RotateCcw className="h-3 w-3" />
                          Restore This
                        </button>
                      )}
                    </div>
                    {inspected.documents.map((doc) => (
                      <div
                        key={doc.id}
                        className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2"
                      >
                        <div className="mb-1 flex items-center justify-between font-mono text-[11px] font-semibold text-[var(--text-primary)]">
                          <span>{doc.name}</span>
                          <span className="uppercase text-[var(--text-muted)]">{doc.kind}</span>
                        </div>
                        <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-[var(--text-secondary)]">
                          {doc.content.slice(0, 600)}
                          {doc.content.length > 600 ? "\n…" : ""}
                        </pre>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
