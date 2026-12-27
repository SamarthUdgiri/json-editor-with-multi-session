import { useEffect, useRef, useState } from "react";
import {
  Camera,
  Columns2,
  Command,
  Lock,
  Moon,
  PanelLeft,
  Pencil,
  Power,
  Share2,
  ShieldCheck,
  Sparkles,
  Sun,
} from "lucide-react";
import type { ConnectionStatus, StorageStats } from "../collab/sync-provider";
import { sanitizeAwarenessColor, sanitizeAwarenessName } from "../collab/awareness-sanitize";
import { StorageMeter } from "./StorageMeter";
import { GeminiIcon } from "./GeminiIcon";

export interface CollaboratorInfo {
  clientId: number;
  name: string;
  color: string;
  isLocal: boolean;
}

export interface HeaderBarProps {
  workspaceName: string;
  onRenameWorkspace: (name: string) => void;
  readOnly: boolean;
  mode: "scratchpad" | "live";
  connectionStatus: ConnectionStatus;
  workspaceId?: string;
  role: "editor" | "viewer";
  storageStats: StorageStats;
  collaborators: CollaboratorInfo[];
  displayName: string;
  onDisplayNameChange: (name: string) => void;
  theme: "dark" | "light";
  onToggleTheme: () => void;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  splitPaneOpen: boolean;
  onToggleSplitPane: () => void;
  aiOpen?: boolean;
  onToggleAi?: () => void;
  onOpenSnapshots: () => void;
  onOpenShare: () => void;
  onOpenCommandPalette: () => void;
  onPromoteToLive: () => void;
  onEndSession?: () => void;
  isPromoting?: boolean;
  isEndingSession?: boolean;
  promoteError?: string | null;
}

function getInitials(name: unknown): string {
  if (typeof name !== "string") return "?";
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

function getConnectionBadge(
  mode: "scratchpad" | "live",
  role: "editor" | "viewer",
  status: ConnectionStatus,
): { label: string; toneClass: string } {
  if (mode === "scratchpad") {
    return {
      label: "Local Scratchpad",
      toneClass:
        "border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]",
    };
  }
  if (role === "viewer" && status === "synced") {
    return {
      label: "Read-Only",
      toneClass: "border-amber-500/40 bg-amber-500/15 text-amber-300",
    };
  }
  switch (status) {
    case "synced":
      return {
        label: "Synced",
        toneClass: "border-emerald-500/40 bg-emerald-500/15 text-emerald-300",
      };
    case "connecting":
    case "syncing":
      return {
        label: "Syncing",
        toneClass: "border-sky-500/40 bg-sky-500/15 text-sky-300",
      };
    case "offline":
    case "error":
    default:
      return {
        label: "Offline",
        toneClass: "border-red-500/40 bg-red-500/15 text-red-300",
      };
  }
}

export function HeaderBar({
  workspaceName,
  onRenameWorkspace,
  readOnly,
  mode,
  connectionStatus,
  workspaceId,
  role,
  storageStats,
  collaborators,
  displayName,
  onDisplayNameChange,
  theme,
  onToggleTheme,
  sidebarOpen,
  onToggleSidebar,
  splitPaneOpen,
  onToggleSplitPane,
  aiOpen = false,
  onToggleAi,
  onOpenSnapshots,
  onOpenShare,
  onOpenCommandPalette,
  onPromoteToLive,
  onEndSession,
  isPromoting = false,
  isEndingSession = false,
  promoteError = null,
}: HeaderBarProps) {
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(workspaceName);
  const [e2eeOpen, setE2eeOpen] = useState(false);
  const [editingDisplayName, setEditingDisplayName] = useState(false);
  const [displayDraft, setDisplayDraft] = useState(displayName);

  const e2eeRef = useRef<HTMLDivElement | null>(null);
  const displayRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!editingName) {
      setNameDraft(workspaceName);
    }
  }, [workspaceName, editingName]);

  useEffect(() => {
    if (!editingDisplayName) {
      setDisplayDraft(displayName);
    }
  }, [displayName, editingDisplayName]);

  useEffect(() => {
    if (!e2eeOpen) return;
    const onPointerDown = (e: MouseEvent): void => {
      if (e2eeRef.current && !e2eeRef.current.contains(e.target as Node)) {
        setE2eeOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setE2eeOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [e2eeOpen]);

  useEffect(() => {
    if (!editingDisplayName) return;
    const onPointerDown = (e: MouseEvent): void => {
      if (displayRef.current && !displayRef.current.contains(e.target as Node)) {
        setEditingDisplayName(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [editingDisplayName]);

  const commitWorkspaceName = (): void => {
    const trimmed = nameDraft.trim();
    if (trimmed.length > 0 && trimmed !== workspaceName) {
      onRenameWorkspace(trimmed);
    } else {
      setNameDraft(workspaceName);
    }
    setEditingName(false);
  };

  const commitDisplayName = (): void => {
    const trimmed = displayDraft.trim();
    if (trimmed.length > 0) {
      onDisplayNameChange(trimmed);
    } else {
      setDisplayDraft(displayName);
    }
    setEditingDisplayName(false);
  };

  const badge = getConnectionBadge(mode, role, connectionStatus);
  const liveUsedBytes = storageStats.checkpointBytes + storageStats.deltaBytes;
  const visibleCollaborators = collaborators.slice(0, 5);
  const overflowCount = Math.max(0, collaborators.length - visibleCollaborators.length);

  return (
    <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs print:hidden">
      {/* Left: Sidebar toggle, brand / workspace name, E2EE popover, status pill */}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <button
          type="button"
          aria-label={sidebarOpen ? "Collapse file sidebar" : "Expand file sidebar"}
          aria-pressed={sidebarOpen}
          onClick={onToggleSidebar}
          className="inline-flex items-center justify-center rounded border border-[var(--border-subtle)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <PanelLeft className="h-4 w-4" />
        </button>

        {editingName && !readOnly ? (
          <input
            type="text"
            aria-label="Workspace name"
            autoFocus
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={commitWorkspaceName}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                commitWorkspaceName();
              } else if (e.key === "Escape") {
                setNameDraft(workspaceName);
                setEditingName(false);
              }
            }}
            className="w-48 rounded border border-[var(--accent-primary)] bg-[var(--bg-elevated)] px-2 py-1 text-sm font-semibold text-[var(--text-primary)] focus:outline-none"
          />
        ) : readOnly ? (
          <span
            data-testid="workspace-name"
            className="max-w-52 truncate px-1 text-sm font-semibold text-[var(--text-primary)]"
          >
            {workspaceName}
          </span>
        ) : (
          <button
            type="button"
            data-testid="workspace-name"
            aria-label="Edit workspace name"
            title="Click to rename workspace"
            onClick={() => {
              setNameDraft(workspaceName);
              setEditingName(true);
            }}
            className="group inline-flex max-w-56 items-center gap-1.5 rounded px-1.5 py-0.5 text-sm font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <span className="truncate">{workspaceName}</span>
            <Pencil className="h-3 w-3 shrink-0 text-[var(--text-muted)] opacity-0 group-hover:opacity-100" />
          </button>
        )}

        {/* E2EE Security Popover */}
        <div ref={e2eeRef} className="relative">
          <button
            type="button"
            aria-expanded={e2eeOpen}
            aria-haspopup="dialog"
            onClick={() => setE2eeOpen((open) => !open)}
            className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/20"
          >
            <Lock className="h-3 w-3" />
            <span>E2EE</span>
          </button>

          {e2eeOpen && (
            <div
              role="dialog"
              aria-label="End-to-end encryption details"
              className="absolute left-0 z-40 mt-1.5 w-80 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-3 text-xs shadow-xl"
            >
              <div className="mb-1.5 flex items-center gap-1.5 font-semibold text-emerald-300">
                <ShieldCheck className="h-4 w-4" />
                <span>Zero-Knowledge End-to-End Encryption</span>
              </div>
              <p className="leading-relaxed text-[var(--text-secondary)]">
                All document contents, metadata, snapshots, and live cursors are compressed and
                encrypted in your browser using{" "}
                <strong className="text-[var(--text-primary)]">AES-256-GCM</strong> before leaving
                your device.
              </p>
              <p className="mt-1.5 leading-relaxed text-[var(--text-secondary)]">
                The encryption key (<code className="text-[var(--accent-primary)]">#k</code>) and
                edit token (<code className="text-[var(--accent-primary)]">#e</code>) stay solely in
                the URL <code className="text-[var(--text-primary)]">#fragment</code> and are never
                sent to Cloudflare servers.
              </p>
              <div className="mt-2 flex items-center justify-between border-t border-[var(--border-subtle)] pt-2 text-[11px] text-[var(--text-muted)]">
                <span>Role: {role === "editor" ? "Editor" : "Viewer (Read-Only)"}</span>
                {workspaceId && <span className="font-mono">ID: {workspaceId.slice(0, 6)}…</span>}
              </div>
            </div>
          )}
        </div>

        {/* Connection Status Pill */}
        <span
          data-testid="connection-status-pill"
          className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${badge.toneClass}`}
        >
          {badge.label}
        </span>

        {mode === "live" && role === "viewer" && badge.label !== "Read-Only" && (
          <span className="inline-flex items-center rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300">
            View Only
          </span>
        )}

        {promoteError && (
          <span role="alert" className="text-[11px] text-red-400">
            {promoteError}
          </span>
        )}
      </div>

      {/* Right: Collaborators, StorageMeter, Primary Actions, Layout/Theme */}
      <div className="flex flex-wrap items-center gap-2">
        {/* Collaborator Avatars + Local Display Name */}
        <div ref={displayRef} className="relative flex items-center gap-1.5">
          {visibleCollaborators.length > 0 && (
            <div className="flex items-center -space-x-1.5" aria-label="Active collaborators">
              {visibleCollaborators.map((collab) => {
                const safeName = sanitizeAwarenessName(collab.name, "Collaborator");
                const safeColor = sanitizeAwarenessColor(collab.color, "#38bdf8");
                return (
                  <span
                    key={collab.clientId}
                    title={`${safeName}${collab.isLocal ? " (You)" : ""}`}
                    style={{ backgroundColor: safeColor }}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-full border-2 border-[var(--bg-surface)] text-[10px] font-bold text-slate-950 shadow-sm"
                  >
                    {getInitials(safeName)}
                  </span>
                );
              })}
              {overflowCount > 0 && (
                <span className="inline-flex h-6 w-6 items-center justify-center rounded-full border-2 border-[var(--bg-surface)] bg-[var(--bg-elevated)] text-[10px] font-semibold text-[var(--text-secondary)]">
                  +{overflowCount}
                </span>
              )}
            </div>
          )}

          {editingDisplayName ? (
            <input
              type="text"
              aria-label="Your display name"
              autoFocus
              value={displayDraft}
              onChange={(e) => setDisplayDraft(e.target.value)}
              onBlur={commitDisplayName}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  commitDisplayName();
                } else if (e.key === "Escape") {
                  setDisplayDraft(displayName);
                  setEditingDisplayName(false);
                }
              }}
              className="w-28 rounded border border-[var(--accent-primary)] bg-[var(--bg-elevated)] px-2 py-0.5 text-xs text-[var(--text-primary)] focus:outline-none"
            />
          ) : (
            <button
              type="button"
              aria-label="Edit display name"
              title="Click to change your collaborator display name"
              onClick={() => {
                setDisplayDraft(displayName);
                setEditingDisplayName(true);
              }}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {displayName}
            </button>
          )}
        </div>

        <StorageMeter usedBytes={liveUsedBytes} snapshotBytes={storageStats.snapshotBytes} />

        <button
          type="button"
          onClick={onOpenSnapshots}
          className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2.5 py-1 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <Camera className="h-3.5 w-3.5" />
          <span>Snapshots</span>
        </button>

        {mode === "scratchpad" ? (
          <button
            type="button"
            disabled={isPromoting}
            onClick={onPromoteToLive}
            className="inline-flex items-center gap-1.5 rounded bg-[var(--accent-primary)] px-3 py-1 font-semibold text-slate-950 hover:bg-[var(--accent-primary-hover)] disabled:cursor-wait disabled:opacity-60"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>{isPromoting ? "Creating…" : "Create & Share Live Workspace"}</span>
          </button>
        ) : (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onOpenShare}
              className="inline-flex items-center gap-1.5 rounded bg-[var(--accent-primary)] px-2.5 py-1 font-semibold text-slate-950 hover:bg-[var(--accent-primary-hover)]"
            >
              <Share2 className="h-3.5 w-3.5" />
              <span>Share</span>
            </button>
            {!readOnly && onEndSession && (
              <button
                type="button"
                disabled={connectionStatus !== "synced" || isEndingSession}
                title={
                  connectionStatus !== "synced"
                    ? "Reconnect to end this live session"
                    : "End session and delete workspace from server"
                }
                onClick={onEndSession}
                className="inline-flex items-center gap-1.5 rounded border border-red-500/40 bg-red-500/10 px-2.5 py-1 font-medium text-[var(--accent-danger)] hover:bg-red-500/20 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Power className="h-3.5 w-3.5" />
                <span>{isEndingSession ? "Ending…" : "End Session"}</span>
              </button>
            )}
          </div>
        )}

        <button
          type="button"
          aria-pressed={splitPaneOpen}
          aria-label={splitPaneOpen ? "Close split pane" : "Open split pane"}
          title="Toggle split pane"
          onClick={onToggleSplitPane}
          className={`inline-flex items-center gap-1 rounded border px-2 py-1 ${
            splitPaneOpen
              ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/15 text-[var(--accent-primary)]"
              : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <Columns2 className="h-3.5 w-3.5" />
        </button>

        {onToggleAi && (
          <button
            type="button"
            aria-pressed={aiOpen}
            aria-label="Toggle Gemini AI Assistant"
            title="Gemini AI Assistant (Ctrl/Cmd+J)"
            onClick={onToggleAi}
            className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 transition-colors ${
              aiOpen
                ? "border-indigo-400/70 bg-gradient-to-r from-blue-500/20 via-indigo-500/20 to-sky-500/20 text-[var(--text-primary)] shadow-sm"
                : "border-indigo-400/35 bg-gradient-to-r from-blue-500/10 via-indigo-500/10 to-sky-500/10 text-[var(--text-primary)] hover:border-indigo-400/60 hover:from-blue-500/15 hover:via-indigo-500/15 hover:to-sky-500/15"
            }`}
          >
            <GeminiIcon className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden text-[11px] font-medium sm:inline">Gemini</span>
            <span className="hidden font-mono text-[10px] text-[var(--text-muted)] md:inline">
              ⌘J
            </span>
          </button>
        )}

        <button
          type="button"
          aria-label="Open command palette"
          title="Command Palette (Ctrl/Cmd+K)"
          onClick={onOpenCommandPalette}
          className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <Command className="h-3.5 w-3.5" />
          <span className="hidden font-mono text-[10px] sm:inline">⌘K</span>
        </button>

        <button
          type="button"
          aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          onClick={onToggleTheme}
          className="inline-flex items-center justify-center rounded border border-[var(--border-subtle)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          {theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
        </button>
      </div>
    </header>
  );
}
