import "fake-indexeddb/auto";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { LIMITS, encodeAwarenessFrame } from "@collab-ws/shared";
import * as Y from "yjs";
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import { encryptFrame, generateWorkspaceSecrets } from "../../src/crypto/e2ee";
import { WorkspaceDoc } from "../../src/collab/workspace-doc";
import type { E2EESyncProvider, SnapshotSummary } from "../../src/collab/sync-provider";
import { App } from "../../src/App";
import { ErrorBoundary } from "../../src/components/ErrorBoundary";
import { ShareModal } from "../../src/components/ShareModal";
import { StorageMeter } from "../../src/components/StorageMeter";
import { SnapshotsModal } from "../../src/components/SnapshotsModal";
import { FileSidebar } from "../../src/components/FileSidebar";

class MockWebSocket {
  static OPEN = 1;
  readyState = 0;
  binaryType: BinaryType = "arraybuffer";
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  sent: Array<string | Uint8Array> = [];
  private role: "editor" | "viewer" = "editor";

  constructor(role: "editor" | "viewer" = "editor") {
    this.role = role;
    queueMicrotask(() => {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.(new Event("open"));
    });
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data);
    if (typeof data === "string" && data !== "ping") {
      const parsed = JSON.parse(data) as { type: string };
      if (parsed.type === "auth") {
        queueMicrotask(() => {
          this.onmessage?.(
            new MessageEvent("message", {
              data: JSON.stringify({
                type: "auth_ok",
                role: this.role,
                lastSeq: 0,
                checkpointSeq: 0,
                checkpointBytes: 0,
                deltaBytes: 0,
                snapshotBytes: 0,
                peerCount: 1,
              }),
            }),
          );
          this.onmessage?.(
            new MessageEvent("message", {
              data: JSON.stringify({
                type: "sync_complete",
                lastSeq: 0,
              }),
            }),
          );
        });
      } else if (parsed.type === "workspace_terminate") {
        queueMicrotask(() => {
          this.onmessage?.(
            new MessageEvent("message", {
              data: JSON.stringify({
                type: "workspace_terminated",
              }),
            }),
          );
          this.close(4010, "WORKSPACE_TERMINATED");
        });
      }
    }
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.(new CloseEvent("close", { code, reason, wasClean: code === 1000 }));
  }
}

describe("Workspace Shell, Scratchpad Promotion, Modals & Command Palette", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/");
    window.localStorage.clear();

    vi.stubGlobal("navigator", {
      ...window.navigator,
      clipboard: {
        writeText: vi.fn().mockResolvedValue(undefined),
      },
    });

    if (typeof Range !== "undefined" && !Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () =>
        ({
          length: 0,
          item: () => null,
          [Symbol.iterator]: function* () {},
        }) as unknown as DOMRectList;
    }

    if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }

    if (typeof CSS === "undefined") {
      vi.stubGlobal("CSS", {
        escape: (val: string) => val.replace(/[^a-zA-Z0-9_-]/g, "\\$&"),
      });
    } else if (typeof CSS.escape !== "function") {
      CSS.escape = (val: string) => val.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
    }
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("mounts at / as local scratchpad with sample .json & .md docs and zero /api/workspaces fetches", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    render(<App />);

    expect(screen.getByTestId("connection-status-pill")).toHaveTextContent("Local Scratchpad");
    const sidebar = screen.getByRole("complementary", { name: /documents sidebar/i });
    expect(within(sidebar).getByText("workspace.json")).toBeInTheDocument();
    expect(within(sidebar).getByText("notes.md")).toBeInTheDocument();
    expect(screen.getByTestId("workspace-pane-1")).toHaveTextContent("workspace.json");
    expect(
      screen.getByRole("button", { name: /create & share live workspace/i }),
    ).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("promotes local scratchpad to live workspace via POST /api/workspaces without leaking #k or #e and updates URL", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const replaceStateSpy = vi.spyOn(window.history, "replaceState");

    const wsFactory = vi.fn(() => new MockWebSocket("editor") as unknown as WebSocket);
    render(<App wsFactory={wsFactory} turnstileSiteKey="" />);

    const promoteBtn = screen.getByRole("button", {
      name: /create & share live workspace/i,
    });
    fireEvent.click(promoteBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/workspaces");
    expect(init.method).toBe("POST");
    const rawBody = String(init.body);
    const parsedBody = JSON.parse(rawBody) as Record<string, string>;
    expect(parsedBody.workspaceId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(parsedBody.readTokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(parsedBody.editTokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(parsedBody).not.toHaveProperty("aesKey");
    expect(parsedBody).not.toHaveProperty("aesKeyBase64Url");
    expect(parsedBody).not.toHaveProperty("readToken");
    expect(parsedBody).not.toHaveProperty("editToken");
    expect(rawBody).not.toContain("#k");
    expect(rawBody).not.toContain("#e");

    await waitFor(() => {
      expect(replaceStateSpy).toHaveBeenCalled();
      expect(window.location.pathname).toBe(`/w/${parsedBody.workspaceId}`);
      expect(window.location.hash).toMatch(/^#k=[A-Za-z0-9_-]+&e=[A-Za-z0-9_-]+$/);
    });

    await waitFor(() => {
      expect(screen.getByTestId("connection-status-pill")).toHaveTextContent("Synced");
    });

    // Share modal opens with the new capability links
    expect(
      screen.getByRole("dialog", { name: /share end-to-end encrypted workspace/i }),
    ).toBeInTheDocument();

    // Regression: history.replaceState must NOT cause hydration effect to recreate wsFactory
    expect(wsFactory).toHaveBeenCalledTimes(1);
  });

  it("ShareModal displays both Editor and View-Only links (View-Only omits &e=) and explains #fragment E2EE", async () => {
    const secrets = await generateWorkspaceSecrets();
    render(<ShareModal open={true} secrets={secrets} onClose={vi.fn()} />);

    const editorInput = screen.getByLabelText("Editor share link") as HTMLInputElement;
    const viewerInput = screen.getByLabelText("View-only share link") as HTMLInputElement;

    expect(editorInput.value).toContain(
      `/w/${secrets.workspaceId}#k=${secrets.aesKeyBase64Url}&e=${secrets.editToken}`,
    );
    expect(viewerInput.value).toBe(
      `${window.location.origin}/w/${secrets.workspaceId}#k=${secrets.aesKeyBase64Url}`,
    );
    expect(viewerInput.value).not.toContain("&e=");
    expect(screen.getByText(/never send url fragments/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /copy view-only link/i }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(viewerInput.value);
  });

  it("opens CommandPalette with Cmd/Ctrl+K, switches active Document, and toggles Theme", async () => {
    render(<App />);

    expect(document.documentElement).toHaveClass("light");
    expect(document.documentElement).not.toHaveClass("dark");
    expect(screen.getByTestId("workspace-pane-1")).toHaveTextContent("workspace.json");

    // Open CommandPalette with Ctrl+K and switch to notes.md
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(screen.getByRole("dialog", { name: /command palette/i })).toBeInTheDocument();

    const searchInput = screen.getByLabelText("Command search");
    fireEvent.change(searchInput, { target: { value: "notes.md" } });
    fireEvent.keyDown(searchInput, { key: "Enter" });

    expect(screen.queryByRole("dialog", { name: /command palette/i })).not.toBeInTheDocument();
    expect(screen.getByTestId("workspace-pane-1")).toHaveTextContent("notes.md");

    // Open CommandPalette with Meta+K and toggle Theme to dark
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const searchInput2 = screen.getByLabelText("Command search");
    fireEvent.change(searchInput2, { target: { value: "Dark Theme" } });
    fireEvent.keyDown(searchInput2, { key: "Enter" });

    expect(document.documentElement).toHaveClass("dark");
    expect(document.documentElement).not.toHaveClass("light");
  });

  it("StorageMeter displays normal state below 87.5% and warning state at >= 87.5% (3.5 MB / 4 MB)", () => {
    const { rerender } = render(<StorageMeter usedBytes={1024 * 1024} />);
    const meter = screen.getByTestId("storage-meter");
    expect(meter).toHaveAttribute("data-storage-status", "normal");
    expect(meter).toHaveTextContent("1 MB / 4 MB");

    const warnBytes = 3.5 * 1024 * 1024;
    rerender(<StorageMeter usedBytes={warnBytes} />);
    expect(screen.getByTestId("storage-meter")).toHaveAttribute("data-storage-status", "warning");
    expect(screen.getByTestId("storage-meter")).toHaveTextContent("3.5 MB / 4 MB");
    expect(screen.getByTestId("storage-meter")).toHaveTextContent(/near cap/i);

    rerender(<StorageMeter usedBytes={LIMITS.CHECKPOINT_SOFT_BYTES} />);
    expect(screen.getByTestId("storage-meter")).toHaveAttribute("data-storage-status", "critical");
    expect(screen.getByTestId("storage-meter")).toHaveTextContent(/over cap/i);
  });

  it("hydrates /w/<id>#k=... view-only link in Read-Only mode without edit token", async () => {
    const secrets = await generateWorkspaceSecrets();
    window.history.replaceState(null, "", `/w/${secrets.workspaceId}#k=${secrets.aesKeyBase64Url}`);

    render(<App wsFactory={() => new MockWebSocket("viewer") as unknown as WebSocket} />);

    await waitFor(() => {
      expect(screen.getByTestId("connection-status-pill")).toHaveTextContent("Read-Only");
    });
  });

  it("updates collaborator display name on /w/<id> via awareness without recreating WebSocket", async () => {
    const secrets = await generateWorkspaceSecrets();
    window.history.replaceState(
      null,
      "",
      `/w/${secrets.workspaceId}#k=${secrets.aesKeyBase64Url}&e=${secrets.editToken}`,
    );

    const wsFactory = vi.fn(() => new MockWebSocket("editor") as unknown as WebSocket);
    render(<App wsFactory={wsFactory} turnstileSiteKey="" />);

    await waitFor(() => {
      expect(screen.getByTestId("connection-status-pill")).toHaveTextContent("Synced");
    });
    expect(wsFactory).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /edit display name/i }));
    const nameInput = screen.getByLabelText("Your display name");
    fireEvent.change(nameInput, { target: { value: "Grace Hopper" } });
    fireEvent.keyDown(nameInput, { key: "Enter" });

    expect(screen.getByRole("button", { name: /edit display name/i })).toHaveTextContent(
      "Grace Hopper",
    );
    expect(window.localStorage.getItem("collab-ws:displayName")).toBe("Grace Hopper");
    expect(wsFactory).toHaveBeenCalledTimes(1);
  });

  it("FileSidebar enforces max 25 documents and supports opening a doc in Split Pane 2", () => {
    const docs = Array.from({ length: LIMITS.MAX_DOCUMENTS }, (_, idx) => ({
      id: `doc-${idx}`,
      name: `file-${idx}.json`,
      kind: "json" as const,
      order: idx,
      createdAt: idx,
    }));
    const onOpenInPane2 = vi.fn();

    render(
      <FileSidebar
        documents={docs}
        pane1DocId="doc-0"
        pane2DocId={null}
        splitPaneOpen={false}
        readOnly={false}
        onSelectPane1={vi.fn()}
        onOpenInPane2={onOpenInPane2}
        onCreateDoc={vi.fn()}
        onRenameDoc={vi.fn()}
        onDeleteDoc={vi.fn()}
      />,
    );

    expect(screen.getByTestId("document-count")).toHaveTextContent("25/25");
    expect(screen.getByRole("button", { name: /\+ json/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /\+ md/i })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /open file-1\.json in split pane 2/i }));
    expect(onOpenInPane2).toHaveBeenCalledWith("doc-1");
  });

  it("SnapshotsModal lists, creates, inspects, restores, and deletes snapshots", async () => {
    const wsDoc = new WorkspaceDoc();
    const docId = wsDoc.createDocument("data.json", "json", '{"v": 2}');
    const snapPayload = {
      id: "snap-1",
      label: "Baseline",
      authorName: "Alice",
      createdAt: 1700000000000,
      documents: [
        { id: docId, name: "data.json", kind: "json" as const, order: 0, content: '{"v": 1}' },
      ],
    };
    const summaries: SnapshotSummary[] = [
      {
        id: "snap-1",
        label: "Baseline",
        authorName: "Alice",
        createdAt: 1700000000000,
        sizeBytes: 256,
      },
    ];

    const mockProvider = {
      listSnapshots: vi.fn().mockResolvedValue(summaries),
      createSnapshot: vi.fn().mockResolvedValue(undefined),
      loadSnapshot: vi.fn().mockResolvedValue(snapPayload),
      deleteSnapshot: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      off: vi.fn(),
    } as unknown as E2EESyncProvider;

    render(
      <SnapshotsModal
        open={true}
        onClose={vi.fn()}
        workspaceDoc={wsDoc}
        provider={mockProvider}
        readOnly={false}
        displayName="Alice"
        snapshotBytes={256}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Baseline")).toBeInTheDocument();
    });

    // Inspect
    fireEvent.click(screen.getByRole("button", { name: /^inspect$/i }));
    await waitFor(() => {
      expect(screen.getByText('{"v": 1}')).toBeInTheDocument();
    });

    // Restore updates Y.Text
    fireEvent.click(screen.getByRole("button", { name: /^restore$/i }));
    await waitFor(() => {
      expect(wsDoc.getDocumentText(docId)?.toString()).toBe('{"v": 1}');
    });

    // Create
    fireEvent.change(screen.getByLabelText("Snapshot label"), {
      target: { value: "V2" },
    });
    fireEvent.click(screen.getByRole("button", { name: /create snapshot/i }));
    await waitFor(() => {
      expect(mockProvider.createSnapshot).toHaveBeenCalledWith("V2", "Alice");
    });

    // Delete
    fireEvent.click(screen.getByRole("button", { name: /delete snapshot baseline/i }));
    await waitFor(() => {
      expect(mockProvider.deleteSnapshot).toHaveBeenCalledWith("snap-1");
    });
  });

  it("renders Turnstile challenge with configured sitekey and action, sends token, and resets widget on failure", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, error: "Turnstile verification failed" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    let capturedCallback: ((token: string) => void) | undefined;
    const renderMock = vi.fn(
      (
        _el: HTMLElement | string,
        opts: { sitekey: string; action?: string; callback: (token: string) => void },
      ) => {
        capturedCallback = opts.callback;
        queueMicrotask(() => opts.callback("turnstile-token-1"));
        return "widget-1";
      },
    );
    const resetMock = vi.fn();
    window.turnstile = {
      render: renderMock,
      reset: resetMock,
      remove: vi.fn(),
    };

    render(
      <App
        wsFactory={() => new MockWebSocket("editor") as unknown as WebSocket}
        turnstileSiteKey="1x00000000000000000000AA"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /create & share live workspace/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    expect(renderMock).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({
        sitekey: "1x00000000000000000000AA",
        action: "create_workspace",
      }),
    );

    const [, firstInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const firstBody = JSON.parse(String(firstInit.body)) as Record<string, string>;
    expect(firstBody.turnstileToken).toBe("turnstile-token-1");
    expect(firstBody["cf-turnstile-response"]).toBe("turnstile-token-1");

    await waitFor(() => {
      expect(resetMock).toHaveBeenCalledWith("widget-1");
    });

    // Retry after reset succeeds with a fresh single-use token
    capturedCallback?.("turnstile-token-2");
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    const [, secondInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    const secondBody = JSON.parse(String(secondInit.body)) as Record<string, string>;
    expect(secondBody.turnstileToken).toBe("turnstile-token-2");
    expect(secondBody["cf-turnstile-response"]).toBe("turnstile-token-2");
    delete window.turnstile;
  });

  it("guards against non-string peer awareness user.name and invalid color without crashing HeaderBar", async () => {
    const secrets = await generateWorkspaceSecrets();
    window.history.replaceState(
      null,
      "",
      `/w/${secrets.workspaceId}#k=${secrets.aesKeyBase64Url}&e=${secrets.editToken}`,
    );

    let capturedWs: MockWebSocket | null = null;
    render(
      <App
        wsFactory={() => {
          capturedWs = new MockWebSocket("editor");
          return capturedWs as unknown as WebSocket;
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("connection-status-pill")).toHaveTextContent("Synced");
    });

    const remoteDoc = new Y.Doc();
    const remoteAwareness = new Awareness(remoteDoc);
    remoteAwareness.setLocalStateField("user", {
      name: 123 as unknown as string,
      color: "red; position: fixed",
    });
    const rawUpdate = encodeAwarenessUpdate(remoteAwareness, [remoteDoc.clientID]);
    const encrypted = await encryptFrame(
      secrets.aesKeyBytes,
      secrets.workspaceId,
      "awareness",
      rawUpdate,
    );
    const wireFrame = encodeAwarenessFrame(encrypted);
    capturedWs!.onmessage?.(
      new MessageEvent("message", {
        data: wireFrame.buffer.slice(
          wireFrame.byteOffset,
          wireFrame.byteOffset + wireFrame.byteLength,
        ),
      }),
    );

    await waitFor(() => {
      const avatars = screen.getByLabelText("Active collaborators");
      expect(avatars.children.length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.getByLabelText("Active collaborators")).toHaveTextContent("CO");
  });

  it("FileSidebar rejects files exceeding LIMITS.HARD_CEILING_BYTES and ErrorBoundary isolates render errors", async () => {
    const onCreateDoc = vi.fn();
    render(
      <FileSidebar
        documents={[]}
        pane1DocId={null}
        pane2DocId={null}
        splitPaneOpen={false}
        readOnly={false}
        onSelectPane1={vi.fn()}
        onOpenInPane2={vi.fn()}
        onCreateDoc={onCreateDoc}
        onRenameDoc={vi.fn()}
        onDeleteDoc={vi.fn()}
      />,
    );

    const fileInput = screen.getByLabelText("Upload JSON or Markdown files") as HTMLInputElement;
    const hugeFile = new File(["{}"], "huge.json", { type: "application/json" });
    Object.defineProperty(hugeFile, "size", { value: LIMITS.HARD_CEILING_BYTES + 1 });
    fireEvent.change(fileInput, { target: { files: [hugeFile] } });

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/exceeds/i);
    });
    expect(onCreateDoc).not.toHaveBeenCalled();

    cleanup();
    const Thrower = () => {
      throw new Error("Simulated pane crash");
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <ErrorBoundary fallbackTitle="Pane Crashed">
        <Thrower />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Pane Crashed");
    expect(screen.getByRole("alert")).toHaveTextContent("Simulated pane crash");
    errorSpy.mockRestore();
  });

  it("keeps workbench mounted on non-fatal Snapshot NOT_FOUND while synced", async () => {
    const secrets = await generateWorkspaceSecrets();
    window.history.replaceState(
      null,
      "",
      `/w/${secrets.workspaceId}#k=${secrets.aesKeyBase64Url}&e=${secrets.editToken}`,
    );

    let capturedWs: MockWebSocket | null = null;
    render(
      <App
        wsFactory={() => {
          capturedWs = new MockWebSocket("editor");
          return capturedWs as unknown as WebSocket;
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("connection-status-pill")).toHaveTextContent("Synced");
    });

    capturedWs!.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "error",
          code: "NOT_FOUND",
          message: "Snapshot not found",
        }),
      }),
    );

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Snapshot not found");
    });
    expect(screen.queryByText(/cannot open encrypted workspace/i)).not.toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: /documents sidebar/i })).toBeInTheDocument();
  });

  it("shows End Session only for live editor, confirms termination, and resets to Local Scratchpad", async () => {
    // 1. Scratchpad does not show End Session
    render(<App />);
    expect(screen.queryByRole("button", { name: /end session/i })).not.toBeInTheDocument();
    cleanup();

    // 2. Viewer does not show End Session
    const viewerSecrets = await generateWorkspaceSecrets();
    window.history.replaceState(
      null,
      "",
      `/w/${viewerSecrets.workspaceId}#k=${viewerSecrets.aesKeyBase64Url}`,
    );
    render(<App wsFactory={() => new MockWebSocket("viewer") as unknown as WebSocket} />);
    await waitFor(() => {
      expect(screen.getByTestId("connection-status-pill")).toHaveTextContent("Read-Only");
    });
    expect(screen.queryByRole("button", { name: /end session/i })).not.toBeInTheDocument();
    cleanup();

    // 3. Live editor sees End Session, confirms, sends workspace_terminate, resets URL and state
    const editorSecrets = await generateWorkspaceSecrets();
    window.history.replaceState(
      null,
      "",
      `/w/${editorSecrets.workspaceId}#k=${editorSecrets.aesKeyBase64Url}&e=${editorSecrets.editToken}`,
    );
    let capturedWs: MockWebSocket | null = null;
    render(
      <App
        wsFactory={() => {
          capturedWs = new MockWebSocket("editor");
          return capturedWs as unknown as WebSocket;
        }}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("connection-status-pill")).toHaveTextContent("Synced");
    });

    fireEvent.click(screen.getByRole("button", { name: /end session/i }));
    const dialog = screen.getByRole("dialog", { name: /end live workspace session/i });
    fireEvent.click(within(dialog).getByRole("button", { name: /^end session$/i }));

    await waitFor(() => {
      expect(screen.getByTestId("connection-status-pill")).toHaveTextContent("Local Scratchpad");
    });
    expect(window.location.pathname).toBe("/");
    expect(window.location.hash).toBe("");
    expect(
      capturedWs!.sent.some(
        (frame) => typeof frame === "string" && frame.includes('"workspace_terminate"'),
      ),
    ).toBe(true);
    const sidebar = screen.getByRole("complementary", { name: /documents sidebar/i });
    expect(within(sidebar).getByText("workspace.json")).toBeInTheDocument();
    expect(within(sidebar).getByText("notes.md")).toBeInTheDocument();
  });

  it("displays ended-session notice when a remote peer terminates the workspace", async () => {
    const secrets = await generateWorkspaceSecrets();
    window.history.replaceState(null, "", `/w/${secrets.workspaceId}#k=${secrets.aesKeyBase64Url}`);

    let capturedWs: MockWebSocket | null = null;
    render(
      <App
        wsFactory={() => {
          capturedWs = new MockWebSocket("viewer");
          return capturedWs as unknown as WebSocket;
        }}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("connection-status-pill")).toHaveTextContent("Read-Only");
    });

    capturedWs!.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({ type: "workspace_terminated" }),
      }),
    );

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/session has been ended/i);
    });
  });

  it("mirrors active left-panel document in split pane and removes right-top file selector", () => {
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: /open split pane/i }));
    expect(screen.getByTestId("workspace-pane-1")).toHaveTextContent("workspace.json");
    expect(screen.getByTestId("workspace-pane-2")).toHaveTextContent("workspace.json");
    expect(screen.queryByLabelText("Pane 2 document")).not.toBeInTheDocument();

    // Switching active document in sidebar updates both panes
    const sidebar = screen.getByRole("complementary", { name: /documents sidebar/i });
    fireEvent.click(within(sidebar).getByRole("button", { name: /^notes\.md$/i }));
    const pane1 = screen.getByTestId("workspace-pane-1");
    const pane2 = screen.getByTestId("workspace-pane-2");
    expect(pane1).toHaveTextContent("notes.md");
    expect(pane2).toHaveTextContent("notes.md");
    expect(pane2).toHaveTextContent(/preview/i);

    // Markdown split pane: editor only on left, formatted preview only on right (no toolbar)
    expect(within(pane1).getByTestId("markdown-editor-pane")).toBeInTheDocument();
    expect(within(pane1).queryByTestId("markdown-preview-pane")).not.toBeInTheDocument();
    expect(
      within(pane1).queryByRole("group", { name: /markdown view mode/i }),
    ).not.toBeInTheDocument();
    expect(within(pane2).getByTestId("markdown-preview-pane")).toBeInTheDocument();
    expect(within(pane2).queryByTestId("markdown-editor-pane")).not.toBeInTheDocument();
    expect(
      within(pane2).queryByRole("toolbar", { name: /markdown formatting/i }),
    ).not.toBeInTheDocument();

    // Closing pane 2 exits split view
    fireEvent.click(screen.getByRole("button", { name: /close pane 2/i }));
    expect(screen.queryByTestId("workspace-pane-2")).not.toBeInTheDocument();
  });
});
