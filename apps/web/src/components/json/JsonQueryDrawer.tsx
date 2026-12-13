import { useEffect, useState } from "react";
import * as Y from "yjs";
import { Copy, FilePlus2, Play, Replace, Sparkles } from "lucide-react";
import { applyMinimalTextReplacement } from "../../json/json-ops";
import { QUERY_PRESETS, runJsonQuery, type QueryResult } from "../../json/json-query";

export interface JsonQueryDrawerProps {
  sourceText: string;
  ytext: Y.Text;
  readOnly?: boolean;
  docName?: string;
  onCreateDocFromResult?: (suggestedName: string, content: string) => void;
}

function buildResultDocName(docName?: string): string {
  if (!docName) return "query-result.json";
  const base = docName.replace(/\.json$/i, "");
  return `${base}-query.json`;
}

export function JsonQueryDrawer({
  sourceText,
  ytext,
  readOnly = false,
  docName,
  onCreateDocFromResult,
}: JsonQueryDrawerProps) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<QueryResult>(() => runJsonQuery(sourceText, ""));
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setResult(runJsonQuery(sourceText, query));
    }, 150);
    return () => window.clearTimeout(timer);
  }, [sourceText, query]);

  const executeImmediately = (overrideQuery?: string): void => {
    const q = overrideQuery ?? query;
    setResult(runJsonQuery(sourceText, q));
  };

  const applyPreset = (snippet: string): void => {
    const trimmed = query.trim();
    const next = trimmed.length === 0 ? snippet : `${trimmed} | ${snippet}`;
    setQuery(next);
    executeImmediately(next);
  };

  const handleCopy = async (): Promise<void> => {
    if (!result.ok) return;
    await navigator.clipboard?.writeText(result.formatted);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const handleOpenAsNewDoc = (): void => {
    if (readOnly || !result.ok || !onCreateDocFromResult) return;
    onCreateDocFromResult(buildResultDocName(docName), result.formatted);
  };

  const handleReplaceActive = (): void => {
    if (readOnly || !result.ok) return;
    applyMinimalTextReplacement(ytext, result.formatted);
  };

  return (
    <div className="flex h-full flex-col gap-2 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-1 items-center gap-1.5">
          <input
            type="text"
            aria-label="JSON query"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                executeImmediately();
              }
            }}
            placeholder='e.g. filter(.active == true) | sort(.age)'
            className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none"
          />
          <button
            type="button"
            onClick={() => executeImmediately()}
            className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--accent-primary)] px-2.5 py-1.5 font-semibold text-slate-950 hover:bg-[var(--accent-primary-hover)]"
          >
            <Play className="h-3.5 w-3.5" />
            Run Query
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={!result.ok}
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Copy className="h-3.5 w-3.5" />
            {copied ? "Copied" : "Copy Result"}
          </button>
          <button
            type="button"
            disabled={readOnly || !result.ok || !onCreateDocFromResult}
            onClick={handleOpenAsNewDoc}
            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <FilePlus2 className="h-3.5 w-3.5" />
            Open as New Document
          </button>
          <button
            type="button"
            disabled={readOnly || !result.ok}
            onClick={handleReplaceActive}
            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Replace className="h-3.5 w-3.5" />
            Replace Active Document
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1">
          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
            <Sparkles className="h-3 w-3" />
            Recipes:
          </span>
          {QUERY_PRESETS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              onClick={() => applyPreset(preset.snippet)}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent-primary)] hover:text-[var(--text-primary)]"
            >
              {preset.label}
            </button>
          ))}
        </div>

        <div className="font-mono text-[11px] text-[var(--text-muted)]">
          {result.ok ? (
            <span>
              {result.itemCount} {result.itemCount === 1 ? "item" : "items"} ·{" "}
              {result.durationMs.toFixed(1)} ms
            </span>
          ) : (
            <span className="text-red-400">
              Error · {result.durationMs.toFixed(1)} ms
            </span>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 font-mono text-xs">
        {result.ok ? (
          <pre className="m-0 whitespace-pre-wrap break-words text-[var(--text-primary)]">
            {result.formatted}
          </pre>
        ) : (
          <div role="status" className="text-red-400">
            {result.error}
          </div>
        )}
      </div>
    </div>
  );
}
