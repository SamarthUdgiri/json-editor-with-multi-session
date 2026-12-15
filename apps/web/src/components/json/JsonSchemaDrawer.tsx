import { useEffect, useState } from "react";
import { AlertCircle, CheckCircle2, ShieldCheck } from "lucide-react";
import type { WorkspaceDoc, WorkspaceDocumentMeta } from "../../collab/workspace-doc";
import {
  type SchemaDiagnostic,
  type SchemaValidationResult,
} from "../../json/json-schema";
import { validateWithJsonSchemaAsync } from "../../json/json-schema-worker-client";

export interface JsonSchemaDrawerProps {
  workspaceDoc: WorkspaceDoc;
  docId: string;
  sourceText: string;
  readOnly?: boolean;
  validationResult?: SchemaValidationResult | null;
  onDiagnosticsChange?: (diagnostics: SchemaDiagnostic[]) => void;
  onSelectRange?: (from: number, to: number) => void;
}

export function JsonSchemaDrawer({
  workspaceDoc,
  docId,
  sourceText,
  readOnly = false,
  validationResult,
  onDiagnosticsChange,
  onSelectRange,
}: JsonSchemaDrawerProps) {
  const [docs, setDocs] = useState<WorkspaceDocumentMeta[]>(() =>
    workspaceDoc.listDocuments().filter((d) => d.kind === "json" && d.id !== docId),
  );
  const [boundSchemaId, setBoundSchemaId] = useState<string>(
    () => workspaceDoc.getSchemaDocId(docId) ?? "",
  );
  const [schemaText, setSchemaText] = useState<string>(() => {
    const id = workspaceDoc.getSchemaDocId(docId);
    return id ? workspaceDoc.getDocumentText(id)?.toString() ?? "" : "";
  });
  const [localValidation, setLocalValidation] = useState<SchemaValidationResult | null>(null);
  const isControlled = validationResult !== undefined;
  const validation = isControlled ? validationResult : localValidation;

  useEffect(() => {
    const refreshMeta = (): void => {
      setDocs(
        workspaceDoc.listDocuments().filter((d) => d.kind === "json" && d.id !== docId),
      );
      const currentBound = workspaceDoc.getSchemaDocId(docId) ?? "";
      setBoundSchemaId(currentBound);
      setSchemaText(
        currentBound ? workspaceDoc.getDocumentText(currentBound)?.toString() ?? "" : "",
      );
    };

    refreshMeta();
    workspaceDoc.ydoc.on("afterTransaction", refreshMeta);
    return () => {
      workspaceDoc.ydoc.off("afterTransaction", refreshMeta);
    };
  }, [workspaceDoc, docId]);

  useEffect(() => {
    if (isControlled) {
      return;
    }
    if (!boundSchemaId) {
      setLocalValidation(null);
      onDiagnosticsChange?.([]);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void validateWithJsonSchemaAsync(sourceText, schemaText, {
        signal: controller.signal,
      }).then((res) => {
        if (controller.signal.aborted) return;
        setLocalValidation(res);
        onDiagnosticsChange?.(res.ok ? res.diagnostics : []);
      });
    }, 250);

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [isControlled, boundSchemaId, sourceText, schemaText, onDiagnosticsChange]);

  const handleBindChange = (nextId: string): void => {
    if (readOnly) return;
    workspaceDoc.bindSchema(docId, nextId || null);
    setBoundSchemaId(nextId);
    const nextSchemaText = nextId
      ? workspaceDoc.getDocumentText(nextId)?.toString() ?? ""
      : "";
    setSchemaText(nextSchemaText);
    if (!isControlled) {
      if (!nextId) {
        setLocalValidation(null);
        onDiagnosticsChange?.([]);
      } else {
        void validateWithJsonSchemaAsync(sourceText, nextSchemaText).then((res) => {
          setLocalValidation(res);
          onDiagnosticsChange?.(res.ok ? res.diagnostics : []);
        });
      }
    }
  };

  return (
    <div className="flex h-full flex-col gap-2.5 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-[var(--text-secondary)]">
          <ShieldCheck className="h-4 w-4 text-[var(--accent-primary)]" />
          <span>Bound Schema:</span>
          <select
            aria-label="Bound schema document"
            disabled={readOnly}
            value={boundSchemaId}
            onChange={(e) => handleBindChange(e.target.value)}
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-60"
          >
            <option value="">None (Unbound)</option>
            {docs.map((doc) => (
              <option key={doc.id} value={doc.id}>
                {doc.name}
              </option>
            ))}
          </select>
        </label>

        {validation && validation.ok && validation.valid && (
          <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 font-medium text-emerald-300">
            <CheckCircle2 className="h-3.5 w-3.5" />
            Valid against schema
          </span>
        )}
        {validation && validation.ok && !validation.valid && (
          <span className="inline-flex items-center gap-1 rounded bg-red-500/15 px-2 py-0.5 font-medium text-red-300">
            <AlertCircle className="h-3.5 w-3.5" />
            {validation.diagnostics.length} validation{" "}
            {validation.diagnostics.length === 1 ? "issue" : "issues"}
          </span>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-auto rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
        {!boundSchemaId ? (
          <p className="text-[var(--text-muted)]">
            Select a JSON Schema document in this workspace to validate this file in real time.
          </p>
        ) : !validation ? (
          <p className="text-[var(--text-muted)]">Validating…</p>
        ) : !validation.ok ? (
          <div role="status" className="text-amber-300">
            {validation.error}
          </div>
        ) : validation.valid ? (
          <p className="text-emerald-300">
            All properties conform to the bound JSON Schema.
          </p>
        ) : (
          <ul className="space-y-1.5">
            {validation.diagnostics.map((diag, idx) => (
              <li
                key={`${diag.path}-${diag.line}-${diag.column}-${idx}`}
                className="flex items-start justify-between gap-2 rounded border border-red-500/30 bg-red-500/10 px-2.5 py-1.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-mono text-[11px] font-semibold text-red-300">
                    {diag.path} (Ln {diag.line}, Col {diag.column})
                  </div>
                  <div className="text-[var(--text-primary)]">{diag.message}</div>
                </div>
                {onSelectRange && (
                  <button
                    type="button"
                    onClick={() => onSelectRange(diag.from, diag.to)}
                    className="shrink-0 rounded border border-[var(--border-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  >
                    Jump
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
