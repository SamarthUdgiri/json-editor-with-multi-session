import { useEffect, useState } from "react";
import { Check, Copy, Eye, KeyRound, ShieldCheck, X } from "lucide-react";
import { buildShareUrls, type WorkspaceSecrets } from "../crypto/e2ee";

export interface ShareModalProps {
  open: boolean;
  secrets: WorkspaceSecrets | null;
  onClose: () => void;
}

export function ShareModal({ open, secrets, onClose }: ShareModalProps) {
  const [copiedTarget, setCopiedTarget] = useState<"editor" | "viewer" | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open || !secrets) {
    return null;
  }

  const origin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "https://localhost";
  const { editorUrl, viewerUrl } = buildShareUrls(origin, secrets);

  const handleCopy = async (kind: "editor" | "viewer", value: string): Promise<void> => {
    await navigator.clipboard?.writeText(value);
    setCopiedTarget(kind);
    window.setTimeout(() => setCopiedTarget((curr) => (curr === kind ? null : curr)), 1500);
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
        aria-labelledby="share-modal-title"
        className="w-full max-w-lg rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] p-5 text-xs text-[var(--text-primary)] shadow-2xl"
      >
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-emerald-400" />
            <h2 id="share-modal-title" className="text-sm font-semibold">
              Share End-to-End Encrypted Workspace
            </h2>
          </div>
          <button
            type="button"
            aria-label="Close share modal"
            onClick={onClose}
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4">
          {/* Editor Link */}
          <div>
            <div className="mb-1 flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <KeyRound className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>Editor Link (Read + Write)</span>
            </div>
            {editorUrl ? (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  readOnly
                  aria-label="Editor share link"
                  value={editorUrl}
                  onFocus={(e) => e.currentTarget.select()}
                  className="min-w-0 flex-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] focus:outline-none"
                />
                <button
                  type="button"
                  aria-label="Copy Editor Link"
                  onClick={() => void handleCopy("editor", editorUrl)}
                  className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--accent-primary)] px-3 py-1.5 font-semibold text-slate-950 hover:bg-[var(--accent-primary-hover)]"
                >
                  {copiedTarget === "editor" ? (
                    <>
                      <Check className="h-3.5 w-3.5" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              </div>
            ) : (
              <p className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-muted)]">
                You opened a View-Only link, so the Editor capability token (
                <code>#e=</code>) is not available in this session.
              </p>
            )}
          </div>

          {/* View-Only Link */}
          <div>
            <div className="mb-1 flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <Eye className="h-3.5 w-3.5 text-amber-400" />
              <span>View-Only Link (Read-Only, omits &amp;e=)</span>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                readOnly
                aria-label="View-only share link"
                value={viewerUrl}
                onFocus={(e) => e.currentTarget.select()}
                className="min-w-0 flex-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] focus:outline-none"
              />
              <button
                type="button"
                aria-label="Copy View-Only Link"
                onClick={() => void handleCopy("viewer", viewerUrl)}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                {copiedTarget === "viewer" ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Fragment Security Explanation */}
          <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 leading-relaxed text-[var(--text-secondary)]">
            <div className="mb-1 font-semibold text-emerald-300">
              How URL #fragment E2EE protects your data
            </div>
            <p>
              The decryption key (<code>#k=...</code>) and edit token (<code>&amp;e=...</code>)
              stay strictly inside the URL <code>#fragment</code>. Browsers never send URL
              fragments in HTTP requests or <code>Referer</code> headers, so the server only
              relays encrypted ciphertext it cannot decrypt.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
