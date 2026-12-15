import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, Check, ChevronDown, ChevronUp } from "lucide-react";
import type { WorkspaceDoc, WorkspaceDocumentMeta } from "../../collab/workspace-doc";
import {
  applyDiffEntryToTarget,
  compareJsonDocuments,
  type CompareJsonResult,
  type DiffEntry,
} from "../../json/json-diff";
import {
  createJsonDiffClient,
  type JsonDiffClient,
} from "../../json/json-diff-worker-client";
import type { JsonPath } from "../../json/json-patch";

export interface JsonCompareViewProps {
  workspaceDoc: WorkspaceDoc;
  leftDocId: string;
  readOnly?: boolean;
}

const PASTE_MODE_VALUE = "__paste__";

function formatPath(path: JsonPath): string {
  if (path.length === 0) return "$";
  return (
    "$" +
    path
      .map((seg) => (typeof seg === "number" ? `[${seg}]` : `.${seg}`))
      .join("")
  );
}

function formatPreviewValue(val: unknown): string {
  if (val === undefined) return "—";
  return JSON.stringify(val);
}

export function JsonCompareView({
  workspaceDoc,
  leftDocId,
  readOnly = false,
}: JsonCompareViewProps) {
  const [docs, setDocs] = useState<WorkspaceDocumentMeta[]>(() =>
    workspaceDoc.listDocuments().filter((d) => d.kind === "json"),
  );
  const [leftText, setLeftText] = useState<string>(
    () => workspaceDoc.getDocumentText(leftDocId)?.toString() ?? "",
  );
  const [targetSelection, setTargetSelection] = useState<string>(() => {
    const other = workspaceDoc
      .listDocuments()
      .find((d) => d.kind === "json" && d.id !== leftDocId);
    return other ? other.id : PASTE_MODE_VALUE;
  });
  const [pastedJson, setPastedJson] = useState<string>("{}");
  const [rightDocText, setRightDocText] = useState<string>("");
  const [ignoreKeyOrder, setIgnoreKeyOrder] = useState<boolean>(true);
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const [comparison, setComparison] = useState<CompareJsonResult>({
    ok: true,
    entries: [],
    delta: undefined,
  });
  const diffClientRef = useRef<JsonDiffClient | null>(null);
  if (!diffClientRef.current) {
    diffClientRef.current = createJsonDiffClient();
  }

  useEffect(() => {
    return () => {
      diffClientRef.current?.dispose();
    };
  }, []);

  useEffect(() => {
    const syncTexts = (): void => {
      const jsonDocs = workspaceDoc
        .listDocuments()
        .filter((d) => d.kind === "json");
      setDocs(jsonDocs);
      setLeftText(workspaceDoc.getDocumentText(leftDocId)?.toString() ?? "");

      if (targetSelection !== PASTE_MODE_VALUE) {
        const targetExists = jsonDocs.some((d) => d.id === targetSelection);
        if (targetExists) {
          setRightDocText(
            workspaceDoc.getDocumentText(targetSelection)?.toString() ?? "",
          );
        }
      }
    };

    syncTexts();
    workspaceDoc.ydoc.on("afterTransaction", syncTexts);
    return () => {
      workspaceDoc.ydoc.off("afterTransaction", syncTexts);
    };
  }, [workspaceDoc, leftDocId, targetSelection]);

  const rightText =
    targetSelection === PASTE_MODE_VALUE ? pastedJson : rightDocText;

  const hasWebWorker = typeof Worker !== "undefined";
  const syncComparison = useMemo<CompareJsonResult | null>(
    () =>
      hasWebWorker
        ? null
        : compareJsonDocuments(leftText, rightText, { ignoreKeyOrder }),
    [hasWebWorker, leftText, rightText, ignoreKeyOrder],
  );

  useEffect(() => {
    if (!hasWebWorker) {
      return;
    }
    const controller = new AbortController();
    void diffClientRef.current!.compare(leftText, rightText, {
      ignoreKeyOrder,
      signal: controller.signal,
    }).then((res) => {
      if (!controller.signal.aborted) {
        setComparison(res);
      }
    });
    return () => {
      controller.abort();
    };
  }, [hasWebWorker, leftText, rightText, ignoreKeyOrder]);

  const activeComparison = syncComparison ?? comparison;
  const entries = activeComparison.ok ? activeComparison.entries : [];
  const safeActiveIndex =
    entries.length === 0 ? 0 : Math.min(activeIndex, entries.length - 1);

  const handleApply = (entry: DiffEntry): void => {
    if (readOnly) return;
    const leftYText = workspaceDoc.getDocumentText(leftDocId);
    if (!leftYText) return;
    applyDiffEntryToTarget(leftYText, entry);
  };

  const handleApplyAll = (): void => {
    if (readOnly || entries.length === 0) return;
    const leftYText = workspaceDoc.getDocumentText(leftDocId);
    if (!leftYText) return;
    workspaceDoc.ydoc.transact(() => {
      for (const entry of entries) {
        applyDiffEntryToTarget(leftYText, entry);
      }
    });
  };

  const otherJsonDocs = docs.filter((d) => d.id !== leftDocId);

  return (
    <div className="flex h-full flex-col gap-2.5 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <ArrowLeftRight className="h-4 w-4 text-[var(--accent-primary)]" />
          <label className="flex items-center gap-1.5 text-[var(--text-secondary)]">
            <span>Compare against:</span>
            <select
              aria-label="Compare target document"
              value={targetSelection}
              onChange={(e) => {
                setTargetSelection(e.target.value);
                setActiveIndex(0);
              }}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)]"
            >
              {otherJsonDocs.map((doc) => (
                <option key={doc.id} value={doc.id}>
                  {doc.name}
                </option>
              ))}
              <option value={PASTE_MODE_VALUE}>Pasted JSON</option>
            </select>
          </label>

          <label className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={ignoreKeyOrder}
              onChange={(e) => setIgnoreKeyOrder(e.target.checked)}
              className="rounded border-[var(--border-strong)]"
            />
            <span>Ignore key order</span>
          </label>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="font-mono text-[11px] text-[var(--text-muted)]">
            {entries.length === 0
              ? "0 diffs"
              : `${safeActiveIndex + 1} / ${entries.length} diffs`}
          </span>
          <button
            type="button"
            aria-label="Previous diff"
            disabled={entries.length === 0}
            onClick={() =>
              setActiveIndex((i) => (i - 1 + entries.length) % entries.length)
            }
            className="rounded border border-[var(--border-subtle)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label="Next diff"
            disabled={entries.length === 0}
            onClick={() => setActiveIndex((i) => (i + 1) % entries.length)}
            className="rounded border border-[var(--border-subtle)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={readOnly || entries.length === 0}
            onClick={handleApplyAll}
            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Check className="h-3.5 w-3.5" />
            Apply All
          </button>
        </div>
      </div>

      {targetSelection === PASTE_MODE_VALUE && (
        <textarea
          aria-label="Pasted comparison JSON"
          value={pastedJson}
          onChange={(e) => setPastedJson(e.target.value)}
          rows={3}
          placeholder="Paste comparison JSON here..."
          className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none"
        />
      )}

      <div className="min-h-0 flex-1 overflow-auto rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
        {!activeComparison.ok ? (
          <div role="status" className="p-2 text-amber-300">
            Cannot compare: {activeComparison.error}
          </div>
        ) : entries.length === 0 ? (
          <div className="p-2 text-emerald-300">
            Documents are semantically identical.
          </div>
        ) : (
          <ul className="space-y-1.5">
            {entries.map((entry, idx) => {
              const isSelected = idx === safeActiveIndex;
              return (
                <li
                  key={entry.id}
                  onClick={() => setActiveIndex(idx)}
                  className={`flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 ${
                    isSelected
                      ? "border-[var(--accent-primary)] bg-[var(--bg-elevated)]"
                      : "border-[var(--border-subtle)]"
                  }`}
                >
                  <div className="min-w-0 flex-1 font-mono text-[11px]">
                    <div className="flex items-center gap-2">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                          entry.kind === "added"
                            ? "bg-emerald-500/20 text-emerald-300"
                            : entry.kind === "removed"
                              ? "bg-red-500/20 text-red-300"
                              : "bg-amber-500/20 text-amber-300"
                        }`}
                      >
                        {entry.kind}
                      </span>
                      <span className="font-semibold text-[var(--text-primary)]">
                        {formatPath(entry.path)}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-3 text-[11px]">
                      <span className="text-red-300/90">
                        Left: {formatPreviewValue(entry.leftValue)}
                      </span>
                      <span className="text-emerald-300/90">
                        Right: {formatPreviewValue(entry.rightValue)}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={readOnly}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleApply(entry);
                    }}
                    className="shrink-0 rounded bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-semibold text-slate-950 hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Apply
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
