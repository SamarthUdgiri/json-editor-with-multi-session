import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { AlertCircle, FileJson, FileText, X } from "lucide-react";
import { generateWorkspaceSecrets, parseShareFragment, type WorkspaceSecrets } from "./crypto/e2ee";
import { EncryptedIdbStore } from "./storage/encrypted-idb";
import { WorkspaceDoc, type DocKind, type WorkspaceDocumentMeta } from "./collab/workspace-doc";
import { E2EESyncProvider, type ConnectionStatus, type StorageStats } from "./collab/sync-provider";
import {
  AWARENESS_FALLBACK_COLORS,
  sanitizeAwarenessColor,
  sanitizeAwarenessName,
} from "./collab/awareness-sanitize";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { JsonWorkbench, type JsonDrawerTab } from "./components/json/JsonWorkbench";
import { MarkdownWorkbench } from "./components/markdown/MarkdownWorkbench";
import { HeaderBar, type CollaboratorInfo } from "./components/HeaderBar";
import { FileSidebar } from "./components/FileSidebar";
import { ShareModal } from "./components/ShareModal";
import { SnapshotsModal } from "./components/SnapshotsModal";
import { CommandPalette, type CommandPaletteAction } from "./components/CommandPalette";
import { AiAssistantDrawer } from "./components/AiAssistantDrawer";

export const DEFAULT_TURNSTILE_SITE_KEY = "0x4AAAAAAGxOQWS5vvSPbjF3";
export const TURNSTILE_ACTION = "create_workspace";

const THEME_STORAGE_KEY = "collab-ws:theme";
const DISPLAY_NAME_STORAGE_KEY = "collab-ws:displayName";
const USER_COLOR_STORAGE_KEY = "collab-ws:userColor";

const COLLAB_COLORS = AWARENESS_FALLBACK_COLORS;

interface TurnstileApi {
  render: (
    container: HTMLElement | string,
    options: {
      sitekey: string;
      action?: string;
      callback: (token: string) => void;
      "error-callback"?: () => void;
      "expired-callback"?: () => void;
    },
  ) => string;
  reset?: (widgetId?: string) => void;
  remove?: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let turnstileScriptPromise: Promise<TurnstileApi> | null = null;

function loadTurnstileApi(): Promise<TurnstileApi> {
  if (typeof window !== "undefined" && window.turnstile) {
    return Promise.resolve(window.turnstile);
  }
  if (turnstileScriptPromise) {
    return turnstileScriptPromise;
  }
  turnstileScriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
    script.onload = () => {
      if (window.turnstile) {
        resolve(window.turnstile);
      } else {
        turnstileScriptPromise = null;
        reject(new Error("Turnstile script loaded without window.turnstile"));
      }
    };
    script.onerror = () => {
      turnstileScriptPromise = null;
      reject(new Error("Failed to load Cloudflare Turnstile challenge"));
    };
    document.head.appendChild(script);
  });
  return turnstileScriptPromise;
}

function readStoredTheme(): "dark" | "light" {
  try {
    const val = window.localStorage.getItem(THEME_STORAGE_KEY);
    return val === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

function readStoredDisplayName(): string {
  try {
    const val = window.localStorage.getItem(DISPLAY_NAME_STORAGE_KEY);
    return sanitizeAwarenessName(val, "Collaborator");
  } catch {
    return "Collaborator";
  }
}

function readOrCreateUserColor(): string {
  try {
    const existing = window.localStorage.getItem(USER_COLOR_STORAGE_KEY);
    if (existing) {
      return sanitizeAwarenessColor(existing, COLLAB_COLORS[0]);
    }
    const picked = COLLAB_COLORS[Math.floor(Math.random() * COLLAB_COLORS.length)];
    window.localStorage.setItem(USER_COLOR_STORAGE_KEY, picked);
    return picked;
  } catch {
    return COLLAB_COLORS[0];
  }
}

function isWorkspaceRoute(pathname: string): boolean {
  return /^\/w\/[^/]+\/?$/.test(pathname);
}

export interface AppProps {
  wsFactory?: (url: string) => WebSocket;
  turnstileSiteKey?: string;
}

export function App({ wsFactory, turnstileSiteKey }: AppProps = {}) {
  const effectiveTurnstileSiteKey =
    turnstileSiteKey !== undefined
      ? turnstileSiteKey
      : ((import.meta as unknown as { env?: { VITE_TURNSTILE_SITE_KEY?: string } }).env
          ?.VITE_TURNSTILE_SITE_KEY ?? DEFAULT_TURNSTILE_SITE_KEY);
  const [isInitialWorkspacePath, setIsInitialWorkspacePath] = useState<boolean>(() => {
    const initialPathname = typeof window !== "undefined" ? window.location.pathname : "/";
    return isWorkspaceRoute(initialPathname);
  });

  const [workspaceDoc, setWorkspaceDoc] = useState<WorkspaceDoc>(() => {
    const doc = new WorkspaceDoc();
    if (!isInitialWorkspacePath) {
      doc.createInitialScratchpad();
    }
    return doc;
  });

  const [mode, setMode] = useState<"scratchpad" | "live">(
    isInitialWorkspacePath ? "live" : "scratchpad",
  );
  const [secrets, setSecrets] = useState<WorkspaceSecrets | null>(null);
  const [provider, setProvider] = useState<E2EESyncProvider | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>(
    isInitialWorkspacePath ? "connecting" : "local",
  );
  const [storageStats, setStorageStats] = useState<StorageStats>({
    checkpointBytes: 0,
    deltaBytes: 0,
    snapshotBytes: 0,
  });
  const [urlError, setUrlError] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [authoritativeRole, setAuthoritativeRole] = useState<"editor" | "viewer" | null>(null);
  const [isPromoting, setIsPromoting] = useState(false);
  const isPromotingRef = useRef(false);
  const [promoteError, setPromoteError] = useState<string | null>(null);
  const [turnstileOpen, setTurnstileOpen] = useState(false);
  const turnstileContainerRef = useRef<HTMLDivElement | null>(null);
  const turnstileApiRef = useRef<TurnstileApi | undefined>(undefined);
  const turnstileWidgetIdRef = useRef<string | undefined>(undefined);

  const [documents, setDocuments] = useState<WorkspaceDocumentMeta[]>(() =>
    workspaceDoc.listDocuments(),
  );
  const [workspaceName, setWorkspaceName] = useState<string>(() => workspaceDoc.getWorkspaceName());
  const [pane1DocId, setPane1DocId] = useState<string | null>(
    () => workspaceDoc.listDocuments()[0]?.id ?? null,
  );
  const [splitPaneOpen, setSplitPaneOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [aiOpen, setAiOpen] = useState(false);
  const [pane1JsonDrawer, setPane1JsonDrawer] = useState<JsonDrawerTab>(null);

  const [theme, setTheme] = useState<"dark" | "light">(readStoredTheme);
  const [displayName, setDisplayName] = useState<string>(readStoredDisplayName);
  const [userColor] = useState<string>(readOrCreateUserColor);
  const [collaborators, setCollaborators] = useState<CollaboratorInfo[]>(() => [
    { clientId: 0, name: displayName, color: userColor, isLocal: true },
  ]);

  const [shareOpen, setShareOpen] = useState(false);
  const [snapshotsOpen, setSnapshotsOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [endSessionOpen, setEndSessionOpen] = useState(false);
  const [isEndingSession, setIsEndingSession] = useState(false);
  const [endSessionError, setEndSessionError] = useState<string | null>(null);

  const idbStoreRef = useRef<EncryptedIdbStore | null>(null);
  const providerRef = useRef<E2EESyncProvider | null>(null);
  const displayNameRef = useRef<string>(displayName);
  displayNameRef.current = displayName;
  const mountedRef = useRef<boolean>(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Apply theme class to <html> and persist
  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove("dark", "light");
    root.classList.add(theme);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage failures
    }
  }, [theme]);

  // Persist displayName
  useEffect(() => {
    try {
      window.localStorage.setItem(DISPLAY_NAME_STORAGE_KEY, displayName);
    } catch {
      // Ignore storage failures
    }
  }, [displayName]);

  // Keep React document list & workspace name synced with Y.Doc
  useEffect(() => {
    const syncDocMeta = (): void => {
      const nextDocs = workspaceDoc.listDocuments();
      setDocuments(nextDocs);
      setWorkspaceName(workspaceDoc.getWorkspaceName());
      setPane1DocId((prev) => {
        if (prev && nextDocs.some((d) => d.id === prev)) return prev;
        return nextDocs[0]?.id ?? null;
      });
    };

    syncDocMeta();
    workspaceDoc.ydoc.on("afterTransaction", syncDocMeta);
    return () => {
      workspaceDoc.ydoc.off("afterTransaction", syncDocMeta);
    };
  }, [workspaceDoc]);

  const attachProvider = useCallback(
    (nextSecrets: WorkspaceSecrets, isMounted: () => boolean): E2EESyncProvider => {
      providerRef.current?.destroy();
      idbStoreRef.current?.close();

      const idbStore = new EncryptedIdbStore();
      idbStoreRef.current = idbStore;

      const sync = new E2EESyncProvider({
        workspaceDoc,
        secrets: nextSecrets,
        idbStore,
        wsFactory,
      });
      providerRef.current = sync;

      sync.on("status", (status) => {
        if (isMounted()) setConnectionStatus(status);
      });
      sync.on("role", (nextRole) => {
        if (isMounted()) setAuthoritativeRole(nextRole);
      });
      sync.on("storage", (stats) => {
        if (isMounted()) setStorageStats(stats);
      });
      sync.on("terminated", () => {
        if (!isMounted()) return;
        setUrlError(
          "This collaborative workspace session has been ended and its encrypted server data has been deleted.",
        );
        setConnectionStatus("error");
      });
      sync.on("error", (err) => {
        if (!isMounted()) return;
        if (err.code === "UNAUTHORIZED") {
          setUrlError("Unauthorized: invalid workspace key or token in URL fragment.");
        } else if (err.code === "NOT_FOUND" && sync.getStatus() === "error") {
          setUrlError("Workspace not found or expired (30-day inactivity limit).");
        } else if (err.message) {
          setSyncError(err.message);
        }
      });

      const updateAwarenessList = (): void => {
        if (!isMounted()) return;
        const states = sync.awareness.getStates();
        const list: CollaboratorInfo[] = [];
        states.forEach((state, clientId) => {
          const rawUser = state?.user as { name?: unknown; color?: unknown } | undefined;
          const fallbackColor = COLLAB_COLORS[Math.abs(clientId) % COLLAB_COLORS.length];
          list.push({
            clientId,
            name: sanitizeAwarenessName(rawUser?.name, "Collaborator"),
            color: sanitizeAwarenessColor(rawUser?.color, fallbackColor),
            isLocal: clientId === sync.awareness.clientID,
          });
        });
        setCollaborators(list);
      };

      sync.awareness.setLocalStateField("user", {
        name: displayNameRef.current,
        color: userColor,
        colorLight: `${userColor}33`,
      });
      sync.awareness.on("change", updateAwarenessList);
      updateAwarenessList();

      setProvider(sync);
      void sync.connect().catch(() => {
        // Provider emits offline/error status events and schedules reconnect automatically.
      });

      return sync;
    },
    [workspaceDoc, wsFactory, userColor],
  );

  // Hydrate live workspace if loaded at /w/<id>#k=...
  useEffect(() => {
    if (!isInitialWorkspacePath || !isWorkspaceRoute(window.location.pathname)) {
      return;
    }

    let mounted = true;
    const isMounted = (): boolean => mounted;

    void (async () => {
      const parsed = await parseShareFragment(window.location.pathname, window.location.hash);
      if (!mounted) return;
      if (!parsed) {
        setUrlError(
          "Missing or invalid decryption key (#k) in the URL fragment. This workspace cannot be decrypted.",
        );
        setConnectionStatus("error");
        return;
      }
      setSecrets(parsed);
      attachProvider(parsed, isMounted);
    })();

    return () => {
      mounted = false;
      providerRef.current?.destroy();
      providerRef.current = null;
      idbStoreRef.current?.close();
      idbStoreRef.current = null;
    };
  }, [isInitialWorkspacePath, attachProvider]);

  // Cleanup provider when promoted in-place from scratchpad -> live
  useEffect(() => {
    return () => {
      providerRef.current?.destroy();
      providerRef.current = null;
      idbStoreRef.current?.close();
      idbStoreRef.current = null;
    };
  }, []);

  // Update awareness when local displayName changes
  useEffect(() => {
    if (provider) {
      provider.awareness.setLocalStateField("user", {
        name: displayName,
        color: userColor,
        colorLight: `${userColor}33`,
      });
    } else {
      setCollaborators([{ clientId: 0, name: displayName, color: userColor, isLocal: true }]);
    }
  }, [provider, displayName, userColor]);

  // Global keyboard shortcuts: Cmd/Ctrl+K (Command Palette), Cmd/Ctrl+J (Gemini AI) & Cmd/Ctrl+S (Flush sync)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandPaletteOpen((open) => !open);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        setAiOpen((open) => !open);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void providerRef.current?.flushNow();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const role: "editor" | "viewer" =
    mode === "scratchpad" ? "editor" : (authoritativeRole ?? secrets?.role ?? "viewer");
  const readOnly = role === "viewer";

  const submitPromoteToLive = useCallback(
    async (turnstileToken?: string): Promise<boolean> => {
      if (mode !== "scratchpad" || isPromotingRef.current) return false;
      isPromotingRef.current = true;
      setIsPromoting(true);
      setPromoteError(null);
      try {
        const nextSecrets = await generateWorkspaceSecrets();
        const response = await fetch("/api/workspaces", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            workspaceId: nextSecrets.workspaceId,
            readTokenHash: nextSecrets.readTokenHash,
            editTokenHash: nextSecrets.editTokenHash,
            ...(turnstileToken !== undefined
              ? {
                  turnstileToken,
                  "cf-turnstile-response": turnstileToken,
                }
              : {}),
          }),
        });
        if (!response.ok) {
          const errPayload = (await response.json().catch(() => null)) as {
            error?: string;
          } | null;
          throw new Error(errPayload?.error || `Failed to create workspace (${response.status})`);
        }

        const livePath = `/w/${nextSecrets.workspaceId}#k=${nextSecrets.aesKeyBase64Url}&e=${nextSecrets.editToken}`;
        window.history.replaceState(null, "", livePath);

        setSecrets(nextSecrets);
        setAuthoritativeRole(nextSecrets.role);
        setMode("live");
        setConnectionStatus("connecting");
        attachProvider(nextSecrets, () => mountedRef.current);
        setTurnstileOpen(false);
        setShareOpen(true);
        return true;
      } catch (err) {
        setPromoteError(err instanceof Error ? err.message : "Failed to create live workspace");
        if (turnstileWidgetIdRef.current !== undefined) {
          turnstileApiRef.current?.reset?.(turnstileWidgetIdRef.current);
        }
        return false;
      } finally {
        isPromotingRef.current = false;
        setIsPromoting(false);
      }
    },
    [mode, attachProvider],
  );

  const handlePromoteToLive = useCallback(async () => {
    if (mode !== "scratchpad" || isPromoting) return;
    if (effectiveTurnstileSiteKey) {
      setPromoteError(null);
      setTurnstileOpen(true);
      return;
    }
    await submitPromoteToLive();
  }, [mode, isPromoting, effectiveTurnstileSiteKey, submitPromoteToLive]);

  useEffect(() => {
    if (!turnstileOpen || !effectiveTurnstileSiteKey) return;
    let cancelled = false;
    let widgetId: string | undefined;
    let apiRef: TurnstileApi | undefined;

    void loadTurnstileApi()
      .then((api) => {
        if (cancelled || !turnstileContainerRef.current) return;
        apiRef = api;
        turnstileApiRef.current = api;
        widgetId = api.render(turnstileContainerRef.current, {
          sitekey: effectiveTurnstileSiteKey,
          action: TURNSTILE_ACTION,
          callback: (token: string) => {
            if (cancelled) return;
            void submitPromoteToLive(token);
          },
          "error-callback": () => {
            if (cancelled) return;
            apiRef?.reset?.(widgetId);
            setPromoteError("Turnstile verification failed. Please try again.");
          },
          "expired-callback": () => {
            if (cancelled) return;
            apiRef?.reset?.(widgetId);
            setPromoteError("Turnstile challenge expired. Please try again.");
          },
        });
        turnstileWidgetIdRef.current = widgetId;
      })
      .catch((err) => {
        if (cancelled) return;
        setTurnstileOpen(false);
        setPromoteError(
          err instanceof Error ? err.message : "Failed to load Turnstile verification",
        );
      });

    return () => {
      cancelled = true;
      turnstileWidgetIdRef.current = undefined;
      turnstileApiRef.current = undefined;
      if (widgetId && apiRef?.remove) {
        try {
          apiRef.remove(widgetId);
        } catch {
          // Ignore cleanup errors
        }
      }
    };
  }, [turnstileOpen, effectiveTurnstileSiteKey, submitPromoteToLive]);

  const handleToggleSplitPane = useCallback(() => {
    setSplitPaneOpen((prev) => !prev);
  }, []);

  const handleOpenInPane2 = useCallback((docId: string) => {
    setPane1DocId(docId);
    setSplitPaneOpen(true);
  }, []);

  const handleConfirmEndSession = useCallback(async () => {
    const activeProvider = providerRef.current;
    if (!activeProvider || mode !== "live" || readOnly || isEndingSession) return;
    setIsEndingSession(true);
    setEndSessionError(null);
    try {
      await activeProvider.terminateWorkspace();
      if (secrets?.workspaceId) {
        await idbStoreRef.current?.clearWorkspace(secrets.workspaceId).catch(() => {});
      }
      activeProvider.destroy();
      providerRef.current = null;
      idbStoreRef.current?.close();
      idbStoreRef.current = null;

      const previousDoc = workspaceDoc;
      window.history.replaceState(null, "", "/");

      const freshDoc = new WorkspaceDoc();
      freshDoc.createInitialScratchpad();
      const freshDocs = freshDoc.listDocuments();

      setIsInitialWorkspacePath(false);
      setWorkspaceDoc(freshDoc);
      setDocuments(freshDocs);
      setWorkspaceName(freshDoc.getWorkspaceName());
      setMode("scratchpad");
      setSecrets(null);
      setProvider(null);
      setAuthoritativeRole(null);
      setConnectionStatus("local");
      setStorageStats({ checkpointBytes: 0, deltaBytes: 0, snapshotBytes: 0 });
      setUrlError(null);
      setSyncError(null);
      setShareOpen(false);
      setSnapshotsOpen(false);
      setEndSessionOpen(false);
      setEndSessionError(null);
      setSplitPaneOpen(false);
      setPane1DocId(freshDocs[0]?.id ?? null);
      setCollaborators([
        { clientId: 0, name: displayNameRef.current, color: userColor, isLocal: true },
      ]);
      queueMicrotask(() => {
        previousDoc.ydoc.destroy();
      });
    } catch (err) {
      setEndSessionError(err instanceof Error ? err.message : "Failed to end workspace session");
    } finally {
      setIsEndingSession(false);
    }
  }, [mode, readOnly, isEndingSession, secrets, workspaceDoc, userColor]);

  const handleCreateDoc = useCallback(
    (name: string, kind: DocKind, initialContent = ""): string | undefined => {
      if (readOnly) return undefined;
      const newId = workspaceDoc.createDocument(name, kind, initialContent);
      setPane1DocId(newId);
      return newId;
    },
    [workspaceDoc, readOnly],
  );

  const handleCreateDocFromQuery = useCallback(
    (name: string, content: string): void => {
      if (readOnly) return;
      const newId = workspaceDoc.createDocument(name, "json", content);
      setPane1DocId(newId);
    },
    [workspaceDoc, readOnly],
  );

  const handleOpenJsonDrawer = useCallback(
    (drawer: "query" | "compare"): void => {
      const activeDoc = documents.find((d) => d.id === pane1DocId);
      if (!activeDoc || activeDoc.kind !== "json") {
        const firstJson = documents.find((d) => d.kind === "json");
        if (firstJson) {
          setPane1DocId(firstJson.id);
        }
      }
      setPane1JsonDrawer(drawer);
    },
    [documents, pane1DocId],
  );

  const commandActions = useMemo<CommandPaletteAction[]>(() => {
    const docActions: CommandPaletteAction[] = documents.map((doc) => ({
      id: `doc:${doc.id}`,
      category: "Document",
      label: `Switch to ${doc.name}`,
      onSelect: () => setPane1DocId(doc.id),
    }));

    return [
      ...docActions,
      {
        id: "theme:toggle",
        category: "Appearance",
        label: theme === "dark" ? "Switch to Light Theme" : "Switch to Dark Theme",
        onSelect: () => setTheme((t) => (t === "dark" ? "light" : "dark")),
      },
      {
        id: "layout:split",
        category: "Layout",
        label: splitPaneOpen ? "Close Split Pane" : "Open Split Pane",
        onSelect: handleToggleSplitPane,
      },
      {
        id: "layout:sidebar",
        category: "Layout",
        label: sidebarOpen ? "Hide File Sidebar" : "Show File Sidebar",
        onSelect: () => setSidebarOpen((open) => !open),
      },
      {
        id: "ai:toggle",
        category: "AI",
        label: aiOpen ? "Close Gemini AI Assistant" : "Open Gemini AI Assistant",
        onSelect: () => setAiOpen((open) => !open),
      },
      {
        id: "workspace:snapshots",
        category: "Workspace",
        label: "Create Snapshot",
        disabled: readOnly,
        onSelect: () => setSnapshotsOpen(true),
      },
      {
        id: "workspace:share",
        category: "Workspace",
        label: mode === "scratchpad" ? "Create & Share Live Workspace" : "Share Links",
        onSelect: () => {
          if (mode === "scratchpad") {
            void handlePromoteToLive();
          } else {
            setShareOpen(true);
          }
        },
      },
      ...(mode === "live" && !readOnly
        ? [
            {
              id: "workspace:end-session",
              category: "Workspace",
              label: "End Session",
              disabled: connectionStatus !== "synced",
              onSelect: () => {
                setEndSessionError(null);
                setEndSessionOpen(true);
              },
            } satisfies CommandPaletteAction,
          ]
        : []),
      {
        id: "json:query",
        category: "JSON Tools",
        label: "Open JSON Query",
        disabled: !documents.some((d) => d.kind === "json"),
        onSelect: () => handleOpenJsonDrawer("query"),
      },
      {
        id: "json:compare",
        category: "JSON Tools",
        label: "Open JSON Compare",
        disabled: !documents.some((d) => d.kind === "json"),
        onSelect: () => handleOpenJsonDrawer("compare"),
      },
    ];
  }, [
    documents,
    theme,
    splitPaneOpen,
    sidebarOpen,
    aiOpen,
    readOnly,
    mode,
    connectionStatus,
    handleToggleSplitPane,
    handlePromoteToLive,
    handleOpenJsonDrawer,
  ]);

  const pane1Doc = documents.find((d) => d.id === pane1DocId) ?? null;
  const awareness = provider?.awareness ?? null;

  const renderDocumentPane = (doc: WorkspaceDocumentMeta | null, paneNumber: 1 | 2) => {
    if (!doc) {
      return (
        <div className="flex h-full items-center justify-center p-6 text-xs text-[var(--text-muted)]">
          Select or create a document from the sidebar.
        </div>
      );
    }

    const ytext = workspaceDoc.getDocumentText(doc.id);
    if (!ytext) {
      return null;
    }

    return (
      <div
        data-testid={`workspace-pane-${paneNumber}`}
        className="flex h-full min-h-0 flex-col overflow-hidden"
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-xs print:hidden">
          <div className="flex min-w-0 items-center gap-2">
            {doc.kind === "json" ? (
              <FileJson className="h-3.5 w-3.5 shrink-0 text-amber-400" />
            ) : (
              <FileText className="h-3.5 w-3.5 shrink-0 text-sky-400" />
            )}
            <span className="truncate font-medium text-[var(--text-primary)]">{doc.name}</span>
            <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--text-muted)]">
              {doc.kind === "markdown" && paneNumber === 2 ? "preview" : doc.kind}
            </span>
          </div>

          {paneNumber === 2 && (
            <button
              type="button"
              aria-label="Close pane 2"
              onClick={() => setSplitPaneOpen(false)}
              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-hidden">
          <ErrorBoundary key={doc.id} fallbackTitle={`Error rendering ${doc.name}`}>
            {doc.kind === "json" ? (
              <JsonWorkbench
                workspaceDoc={workspaceDoc}
                docId={doc.id}
                awareness={awareness}
                readOnly={readOnly}
                theme={theme}
                onCreateDocFromResult={handleCreateDocFromQuery}
                activeDrawer={paneNumber === 1 ? pane1JsonDrawer : undefined}
                onOpenDrawer={paneNumber === 1 ? setPane1JsonDrawer : undefined}
              />
            ) : (
              <MarkdownWorkbench
                ytext={ytext}
                docName={doc.name}
                awareness={awareness}
                readOnly={readOnly}
                theme={theme}
                forcedViewMode={splitPaneOpen ? (paneNumber === 1 ? "edit" : "preview") : undefined}
                hideToolbar={splitPaneOpen && paneNumber === 2}
              />
            )}
          </ErrorBoundary>
        </div>
      </div>
    );
  };

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <HeaderBar
        workspaceName={workspaceName}
        onRenameWorkspace={(name) => {
          if (!readOnly) workspaceDoc.setWorkspaceName(name);
        }}
        readOnly={readOnly}
        mode={mode}
        connectionStatus={connectionStatus}
        workspaceId={secrets?.workspaceId}
        role={role}
        storageStats={storageStats}
        collaborators={collaborators}
        displayName={displayName}
        onDisplayNameChange={setDisplayName}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((open) => !open)}
        splitPaneOpen={splitPaneOpen}
        onToggleSplitPane={handleToggleSplitPane}
        aiOpen={aiOpen}
        onToggleAi={() => setAiOpen((open) => !open)}
        onOpenSnapshots={() => setSnapshotsOpen(true)}
        onOpenShare={() => setShareOpen(true)}
        onOpenCommandPalette={() => setCommandPaletteOpen(true)}
        onPromoteToLive={() => void handlePromoteToLive()}
        onEndSession={() => {
          setEndSessionError(null);
          setEndSessionOpen(true);
        }}
        isPromoting={isPromoting}
        isEndingSession={isEndingSession}
        promoteError={promoteError}
      />

      {syncError && !urlError && (
        <div
          role="alert"
          className="flex items-center justify-between border-b border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-200 print:hidden"
        >
          <span>{syncError}</span>
          <button
            type="button"
            onClick={() => setSyncError(null)}
            className="rounded px-1.5 py-0.5 text-[11px] underline hover:text-white"
          >
            Dismiss
          </button>
        </div>
      )}

      {urlError ? (
        <main className="flex flex-1 items-center justify-center p-6">
          <div
            role="alert"
            className="max-w-md rounded-lg border border-red-500/40 bg-red-500/10 p-5 text-xs text-[var(--text-primary)]"
          >
            <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-red-300">
              <AlertCircle className="h-4 w-4" />
              <span>Cannot Open Encrypted Workspace</span>
            </div>
            <p className="leading-relaxed text-[var(--text-secondary)]">{urlError}</p>
            <a
              href="/"
              className="mt-4 inline-flex rounded bg-[var(--accent-primary)] px-3 py-1.5 font-semibold text-slate-950 hover:bg-[var(--accent-primary-hover)]"
            >
              Open Local Scratchpad
            </a>
          </div>
        </main>
      ) : (
        <main className="min-h-0 flex-1 overflow-hidden">
          <PanelGroup direction="horizontal" className="h-full w-full">
            {sidebarOpen && (
              <>
                <Panel id="file-sidebar" order={1} defaultSize={20} minSize={12} maxSize={35}>
                  <FileSidebar
                    documents={documents}
                    pane1DocId={pane1DocId}
                    pane2DocId={null}
                    splitPaneOpen={splitPaneOpen}
                    readOnly={readOnly}
                    onSelectPane1={(id) => setPane1DocId(id)}
                    onOpenInPane2={handleOpenInPane2}
                    onCreateDoc={handleCreateDoc}
                    onRenameDoc={(id, name) => {
                      if (!readOnly) workspaceDoc.renameDocument(id, name);
                    }}
                    onDeleteDoc={(id) => {
                      if (!readOnly) workspaceDoc.deleteDocument(id);
                    }}
                  />
                </Panel>
                <PanelResizeHandle className="w-1 bg-[var(--border-subtle)] transition-colors hover:bg-[var(--accent-primary)] print:hidden" />
              </>
            )}

            <Panel id="main-workspace" order={2} defaultSize={aiOpen ? 50 : 80} minSize={30}>
              {splitPaneOpen && pane1Doc ? (
                <PanelGroup direction="horizontal" className="h-full w-full">
                  <Panel id="pane-1" order={1} defaultSize={50} minSize={20}>
                    {renderDocumentPane(pane1Doc, 1)}
                  </Panel>
                  <PanelResizeHandle className="w-1 bg-[var(--border-subtle)] transition-colors hover:bg-[var(--accent-primary)] print:hidden" />
                  <Panel id="pane-2" order={2} defaultSize={50} minSize={20}>
                    {renderDocumentPane(pane1Doc, 2)}
                  </Panel>
                </PanelGroup>
              ) : (
                renderDocumentPane(pane1Doc, 1)
              )}
            </Panel>

            {aiOpen && (
              <>
                <PanelResizeHandle className="w-1 bg-[var(--border-subtle)] transition-colors hover:bg-[var(--accent-primary)] print:hidden" />
                <Panel id="ai-assistant" order={3} defaultSize={30} minSize={20} maxSize={45}>
                  <AiAssistantDrawer
                    workspaceDoc={workspaceDoc}
                    activeDoc={pane1Doc}
                    readOnly={readOnly}
                    onCreateDoc={handleCreateDoc}
                    onClose={() => setAiOpen(false)}
                  />
                </Panel>
              </>
            )}
          </PanelGroup>
        </main>
      )}

      <ShareModal open={shareOpen} secrets={secrets} onClose={() => setShareOpen(false)} />

      <SnapshotsModal
        open={snapshotsOpen}
        onClose={() => setSnapshotsOpen(false)}
        workspaceDoc={workspaceDoc}
        provider={provider}
        readOnly={readOnly}
        displayName={displayName}
        snapshotBytes={storageStats.snapshotBytes}
      />

      <CommandPalette
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        actions={commandActions}
      />

      {endSessionOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="End live workspace session"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <div className="w-full max-w-md rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] p-5 text-xs shadow-2xl">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                End Live Session?
              </h2>
              <button
                type="button"
                aria-label="Close end session dialog"
                disabled={isEndingSession}
                onClick={() => setEndSessionOpen(false)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="leading-relaxed text-[var(--text-secondary)]">
              This permanently deletes the encrypted workspace from the server, disconnects all
              collaborators, and clears local cached copies. Existing Share Links will stop working
              immediately.
            </p>
            {endSessionError && (
              <p
                role="alert"
                className="mt-3 rounded border border-red-500/40 bg-red-500/10 px-3 py-2 text-[var(--accent-danger)]"
              >
                {endSessionError}
              </p>
            )}
            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={isEndingSession}
                onClick={() => setEndSessionOpen(false)}
                className="rounded border border-[var(--border-subtle)] px-3 py-1.5 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isEndingSession}
                onClick={() => void handleConfirmEndSession()}
                className="rounded bg-[var(--accent-danger)] px-3 py-1.5 font-semibold text-white hover:opacity-90 disabled:cursor-wait disabled:opacity-60"
              >
                {isEndingSession ? "Ending…" : "End Session"}
              </button>
            </div>
          </div>
        </div>
      )}

      {turnstileOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Verify human challenge"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <div className="w-full max-w-sm rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 text-xs shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                Verify before creating workspace
              </h2>
              <button
                type="button"
                aria-label="Cancel verification"
                onClick={() => setTurnstileOpen(false)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div
              ref={turnstileContainerRef}
              data-testid="turnstile-widget"
              className="min-h-[65px]"
            />
            {promoteError && (
              <p role="alert" className="mt-2 text-red-400">
                {promoteError}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
