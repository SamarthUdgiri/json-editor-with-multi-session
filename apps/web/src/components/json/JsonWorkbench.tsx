import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import type { Awareness } from "y-protocols/awareness";
import type { Diagnostic } from "@codemirror/lint";
import type { EditorView } from "@codemirror/view";
import {
  AlignLeft,
  ArrowDownAZ,
  Braces,
  Code2,
  Copy,
  Download,
  GitCompare,
  Minimize2,
  Network,
  SearchCode,
  ShieldCheck,
  Table2,
  Wrench,
} from "lucide-react";
import type { WorkspaceDoc } from "../../collab/workspace-doc";
import {
  applyMinimalTextReplacement,
  formatJson,
  minifyJson,
  repairJson,
  sortJsonKeys,
} from "../../json/json-ops";
import { type SchemaDiagnostic, type SchemaValidationResult } from "../../json/json-schema";
import {
  createSchemaValidationClient,
  type SchemaValidationClient,
} from "../../json/json-schema-worker-client";
import { CodeEditorPane } from "../CodeEditorPane";
import { JsonCompareView } from "./JsonCompareView";
import { JsonQueryDrawer } from "./JsonQueryDrawer";
import { JsonSchemaDrawer } from "./JsonSchemaDrawer";
import { JsonTableView } from "./JsonTableView";
import { JsonTreeView } from "./JsonTreeView";

export type JsonViewMode = "code" | "tree" | "table";
export type JsonDrawerTab = "query" | "schema" | "compare" | null;

export interface JsonWorkbenchProps {
  workspaceDoc: WorkspaceDoc;
  docId: string;
  awareness?: Awareness | null;
  readOnly?: boolean;
  theme?: "dark" | "light";
  onCreateDocFromResult?: (name: string, content: string) => void;
  activeDrawer?: JsonDrawerTab;
  onOpenDrawer?: (drawer: JsonDrawerTab) => void;
}

function triggerJsonDownload(filename: string, content: string): void {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return;
  }
  const blob = new Blob([content], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename.endsWith(".json") ? filename : `${filename}.json`;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

export function JsonWorkbench({
  workspaceDoc,
  docId,
  awareness = null,
  readOnly = false,
  theme = "light",
  onCreateDocFromResult,
  activeDrawer,
  onOpenDrawer,
}: JsonWorkbenchProps) {
  const ytext = workspaceDoc.getDocumentText(docId);

  const [viewMode, setViewMode] = useState<JsonViewMode>("code");
  const [internalDrawer, setInternalDrawer] = useState<JsonDrawerTab>(null);
  const [indent, setIndent] = useState<2 | 4>(2);
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("asc");
  const [sourceText, setSourceText] = useState<string>(() => ytext?.toString() ?? "");
  const [docName, setDocName] = useState<string>(
    () => workspaceDoc.listDocuments().find((d) => d.id === docId)?.name ?? "document.json",
  );
  const [toolbarNotice, setToolbarNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [boundSchemaId, setBoundSchemaId] = useState<string>(
    () => workspaceDoc.getSchemaDocId(docId) ?? "",
  );
  const [schemaText, setSchemaText] = useState<string>(() => {
    const id = workspaceDoc.getSchemaDocId(docId);
    return id ? (workspaceDoc.getDocumentText(id)?.toString() ?? "") : "";
  });
  const [schemaValidation, setSchemaValidation] = useState<SchemaValidationResult | null>(null);

  const schemaDiagnostics = useMemo<SchemaDiagnostic[]>(
    () => (schemaValidation?.ok ? schemaValidation.diagnostics : []),
    [schemaValidation],
  );

  const editorViewRef = useRef<EditorView | null>(null);
  const schemaClientRef = useRef<SchemaValidationClient | null>(null);
  if (!schemaClientRef.current) {
    schemaClientRef.current = createSchemaValidationClient();
  }

  useEffect(() => {
    return () => {
      schemaClientRef.current?.dispose();
    };
  }, []);

  const currentDrawer = activeDrawer !== undefined ? activeDrawer : internalDrawer;

  const setDrawer = (next: JsonDrawerTab): void => {
    const toggled = currentDrawer === next ? null : next;
    if (activeDrawer === undefined) {
      setInternalDrawer(toggled);
    }
    onOpenDrawer?.(toggled);
  };

  useEffect(() => {
    if (!ytext) {
      setSourceText("");
      return;
    }

    const syncFromY = (): void => {
      setSourceText(ytext.toString());
    };
    syncFromY();
    ytext.observe(syncFromY);

    return () => {
      ytext.unobserve(syncFromY);
    };
  }, [ytext]);

  // Keep docName and boundSchemaId synced with Y.Doc metadata updates.
  useEffect(() => {
    const syncMeta = (): void => {
      const meta = workspaceDoc.listDocuments().find((d) => d.id === docId);
      if (meta) {
        setDocName(meta.name);
      }
      const nextBoundId = workspaceDoc.getSchemaDocId(docId) ?? "";
      setBoundSchemaId((prev) => (prev === nextBoundId ? prev : nextBoundId));
    };

    syncMeta();
    workspaceDoc.ydoc.on("afterTransaction", syncMeta);
    return () => {
      workspaceDoc.ydoc.off("afterTransaction", syncMeta);
    };
  }, [workspaceDoc, docId]);

  // Observe only the bound schema document's Y.Text when a schema is bound.
  useEffect(() => {
    if (!boundSchemaId) {
      setSchemaText("");
      return;
    }
    const schemaYText = workspaceDoc.getDocumentText(boundSchemaId);
    if (!schemaYText) {
      setSchemaText("");
      return;
    }
    const syncSchema = (): void => {
      setSchemaText(schemaYText.toString());
    };
    syncSchema();
    schemaYText.observe(syncSchema);
    return () => {
      schemaYText.unobserve(syncSchema);
    };
  }, [workspaceDoc, boundSchemaId]);

  // Single debounced schema validation (worker-offloaded with timeout & cancellation).
  useEffect(() => {
    if (!boundSchemaId) {
      setSchemaValidation(null);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void schemaClientRef
        .current!.validate(sourceText, schemaText, {
          signal: controller.signal,
        })
        .then((res) => {
          if (!controller.signal.aborted) {
            setSchemaValidation(res);
          }
        });
    }, 250);

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [boundSchemaId, sourceText, schemaText]);

  const cmDiagnostics = useMemo<Diagnostic[]>(
    () =>
      schemaDiagnostics.map((d) => ({
        from: d.from,
        to: d.to,
        severity: "error",
        source: "json-schema",
        message: d.message,
      })),
    [schemaDiagnostics],
  );

  const handleSelectRange = useCallback((from: number, to: number): void => {
    setViewMode("code");
    const view = editorViewRef.current;
    if (!view) return;
    const len = view.state.doc.length;
    const anchor = Math.max(0, Math.min(from, len));
    const head = Math.max(anchor, Math.min(to, len));
    view.dispatch({
      selection: { anchor, head },
      scrollIntoView: true,
    });
    view.focus();
  }, []);

  if (!ytext) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-sm text-[var(--text-muted)]">
        Document not found.
      </div>
    );
  }

  const runTextTransform = (
    fn: () => { ok: true; text: string } | { ok: false; error: string },
  ): void => {
    if (readOnly) return;
    const res = fn();
    if (!res.ok) {
      setToolbarNotice(res.error);
      return;
    }
    setToolbarNotice(null);
    applyMinimalTextReplacement(ytext, res.text);
  };

  const handleCopy = async (): Promise<void> => {
    await navigator.clipboard?.writeText(sourceText);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
        {/* View Switcher */}
        <div
          role="group"
          aria-label="JSON view mode"
          className="inline-flex rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5"
        >
          <button
            type="button"
            aria-pressed={viewMode === "code"}
            onClick={() => setViewMode("code")}
            className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs font-medium ${
              viewMode === "code"
                ? "bg-[var(--accent-primary)] text-slate-950"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Code2 className="h-3.5 w-3.5" />
            Code
          </button>
          <button
            type="button"
            aria-pressed={viewMode === "tree"}
            onClick={() => setViewMode("tree")}
            className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs font-medium ${
              viewMode === "tree"
                ? "bg-[var(--accent-primary)] text-slate-950"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Network className="h-3.5 w-3.5" />
            Tree
          </button>
          <button
            type="button"
            aria-pressed={viewMode === "table"}
            onClick={() => setViewMode("table")}
            className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs font-medium ${
              viewMode === "table"
                ? "bg-[var(--accent-primary)] text-slate-950"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Table2 className="h-3.5 w-3.5" />
            Table
          </button>
        </div>

        {/* Mutating + Local Actions */}
        <div className="flex flex-wrap items-center gap-1.5">
          <select
            aria-label="Indent spaces"
            disabled={readOnly}
            value={indent}
            onChange={(e) => setIndent(Number(e.target.value) === 4 ? 4 : 2)}
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-1 text-xs text-[var(--text-secondary)] disabled:opacity-40"
          >
            <option value={2}>2sp</option>
            <option value={4}>4sp</option>
          </select>

          <button
            type="button"
            disabled={readOnly}
            onClick={() => runTextTransform(() => formatJson(sourceText, indent))}
            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-xs hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <AlignLeft className="h-3.5 w-3.5" />
            Format
          </button>
          <button
            type="button"
            disabled={readOnly}
            onClick={() => runTextTransform(() => minifyJson(sourceText))}
            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-xs hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Minimize2 className="h-3.5 w-3.5" />
            Minify
          </button>
          <button
            type="button"
            disabled={readOnly}
            onClick={() => runTextTransform(() => repairJson(sourceText))}
            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-xs hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Wrench className="h-3.5 w-3.5" />
            Repair
          </button>

          <div className="inline-flex items-center rounded border border-[var(--border-subtle)]">
            <button
              type="button"
              disabled={readOnly}
              onClick={() =>
                runTextTransform(() => sortJsonKeys(sourceText, sortDirection, indent))
              }
              className="inline-flex items-center gap-1 px-2 py-1 text-xs hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ArrowDownAZ className="h-3.5 w-3.5" />
              Sort Keys
            </button>
            <select
              aria-label="Sort direction"
              disabled={readOnly}
              value={sortDirection}
              onChange={(e) => setSortDirection(e.target.value === "desc" ? "desc" : "asc")}
              className="border-l border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1 py-1 text-[11px] text-[var(--text-secondary)] disabled:opacity-40"
            >
              <option value="asc">Asc</option>
              <option value="desc">Desc</option>
            </select>
          </div>

          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-xs hover:bg-[var(--bg-hover)]"
          >
            <Copy className="h-3.5 w-3.5" />
            {copied ? "Copied" : "Copy"}
          </button>
          <button
            type="button"
            onClick={() => triggerJsonDownload(docName, sourceText)}
            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-xs hover:bg-[var(--bg-hover)]"
          >
            <Download className="h-3.5 w-3.5" />
            Download
          </button>
        </div>

        {/* Drawer Tabs */}
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-pressed={currentDrawer === "query"}
            onClick={() => setDrawer("query")}
            className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs ${
              currentDrawer === "query"
                ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/15 text-[var(--accent-primary)]"
                : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            }`}
          >
            <SearchCode className="h-3.5 w-3.5" />
            Query
          </button>
          <button
            type="button"
            aria-pressed={currentDrawer === "schema"}
            onClick={() => setDrawer("schema")}
            className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs ${
              currentDrawer === "schema"
                ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/15 text-[var(--accent-primary)]"
                : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            }`}
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            Schema
            {schemaDiagnostics.length > 0 && (
              <span className="rounded-full bg-red-500/20 px-1.5 text-[10px] font-semibold text-red-300">
                {schemaDiagnostics.length}
              </span>
            )}
          </button>
          <button
            type="button"
            aria-pressed={currentDrawer === "compare"}
            onClick={() => setDrawer("compare")}
            className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs ${
              currentDrawer === "compare"
                ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/15 text-[var(--accent-primary)]"
                : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            }`}
          >
            <GitCompare className="h-3.5 w-3.5" />
            Compare
          </button>
        </div>
      </div>

      {toolbarNotice && (
        <div className="flex items-center justify-between border-b border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs text-red-300">
          <span className="inline-flex items-center gap-1.5">
            <Braces className="h-3.5 w-3.5" />
            {toolbarNotice}
          </span>
          <button
            type="button"
            onClick={() => setToolbarNotice(null)}
            className="text-[11px] underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Editor / Tree / Table Area + Resizable Bottom Tool Drawer */}
      <div className="min-h-0 flex-1 overflow-hidden">
        <PanelGroup direction="vertical" className="h-full w-full">
          <Panel
            id="json-main-view"
            order={1}
            defaultSize={currentDrawer !== null ? 65 : 100}
            minSize={20}
          >
            <div className="h-full min-h-0 overflow-hidden">
              {viewMode === "code" && (
                <CodeEditorPane
                  ytext={ytext}
                  awareness={awareness}
                  language="json"
                  readOnly={readOnly}
                  diagnostics={cmDiagnostics}
                  theme={theme}
                  onViewReady={(view) => {
                    editorViewRef.current = view;
                  }}
                />
              )}
              {viewMode === "tree" && (
                <JsonTreeView
                  sourceText={sourceText}
                  ytext={ytext}
                  readOnly={readOnly}
                  schemaDiagnostics={schemaDiagnostics}
                />
              )}
              {viewMode === "table" && (
                <JsonTableView sourceText={sourceText} ytext={ytext} readOnly={readOnly} />
              )}
            </div>
          </Panel>

          {currentDrawer !== null && (
            <>
              <PanelResizeHandle
                aria-label="Resize JSON tool drawer"
                className="h-1 bg-[var(--border-strong)] transition-colors hover:bg-[var(--accent-primary)] data-[resize-handle-active]:bg-[var(--accent-primary)] print:hidden"
              />
              <Panel id="json-tool-drawer" order={2} defaultSize={35} minSize={15} maxSize={80}>
                <div className="h-full min-h-0 overflow-hidden bg-[var(--bg-elevated)]">
                  {currentDrawer === "query" && (
                    <JsonQueryDrawer
                      sourceText={sourceText}
                      ytext={ytext}
                      readOnly={readOnly}
                      docName={docName}
                      onCreateDocFromResult={onCreateDocFromResult}
                    />
                  )}
                  {currentDrawer === "schema" && (
                    <JsonSchemaDrawer
                      workspaceDoc={workspaceDoc}
                      docId={docId}
                      sourceText={sourceText}
                      readOnly={readOnly}
                      validationResult={schemaValidation}
                      onSelectRange={handleSelectRange}
                    />
                  )}
                  {currentDrawer === "compare" && (
                    <JsonCompareView
                      workspaceDoc={workspaceDoc}
                      leftDocId={docId}
                      readOnly={readOnly}
                    />
                  )}
                </div>
              </Panel>
            </>
          )}
        </PanelGroup>
      </div>
    </div>
  );
}
