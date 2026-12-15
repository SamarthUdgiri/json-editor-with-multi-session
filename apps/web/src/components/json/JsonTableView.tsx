import { useMemo, useState } from "react";
import * as Y from "yjs";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Plus,
  Search,
  Trash2,
  Wrench,
} from "lucide-react";
import { applyMinimalTextReplacement, repairJson } from "../../json/json-ops";
import {
  deleteAtPath,
  editValueAtPath,
  insertAtPath,
  parseJsonTreeSafe,
  type JsonPath,
} from "../../json/json-patch";

export interface JsonTableViewProps {
  sourceText: string;
  ytext: Y.Text;
  readOnly?: boolean;
}

interface TableSource {
  id: string;
  label: string;
  path: JsonPath;
  kind: "object-array" | "primitive-array" | "flat-object";
  columns: string[];
  rows: Array<{
    rowKey: string | number;
    cells: Record<string, unknown>;
  }>;
}

function formatPathLabel(path: JsonPath): string {
  if (path.length === 0) return "$ (root)";
  return (
    "$" +
    path
      .map((seg) => (typeof seg === "number" ? `[${seg}]` : `.${seg}`))
      .join("")
  );
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function discoverTableSources(rootValue: unknown): TableSource[] {
  const sources: TableSource[] = [];

  const scan = (val: unknown, path: JsonPath): void => {
    if (Array.isArray(val)) {
      const objectItems = val.filter(isPlainObject);
      if (val.length > 0 && objectItems.length === val.length) {
        const colSet = new Set<string>();
        for (const item of objectItems) {
          for (const key of Object.keys(item)) {
            colSet.add(key);
          }
        }
        sources.push({
          id: formatPathLabel(path),
          label: formatPathLabel(path),
          path,
          kind: "object-array",
          columns: [...colSet],
          rows: val.map((item, idx) => ({
            rowKey: idx,
            cells: item as Record<string, unknown>,
          })),
        });
      } else if (path.length === 0) {
        sources.push({
          id: "$",
          label: "$ (root array)",
          path: [],
          kind: "primitive-array",
          columns: ["value"],
          rows: val.map((item, idx) => ({
            rowKey: idx,
            cells: { value: item },
          })),
        });
      }
      val.forEach((item, idx) => {
        if (isPlainObject(item) || Array.isArray(item)) {
          scan(item, [...path, idx]);
        }
      });
      return;
    }

    if (isPlainObject(val)) {
      for (const [k, v] of Object.entries(val)) {
        if (isPlainObject(v) || Array.isArray(v)) {
          scan(v, [...path, k]);
        }
      }
    }
  };

  scan(rootValue, []);

  if (isPlainObject(rootValue)) {
    sources.push({
      id: "$ (properties)",
      label: "$ (root properties)",
      path: [],
      kind: "flat-object",
      columns: ["key", "value"],
      rows: Object.entries(rootValue).map(([k, v]) => ({
        rowKey: k,
        cells: { key: k, value: v },
      })),
    });
  }

  return sources;
}

function parseCellInput(raw: string, previousValue: unknown): unknown {
  const trimmed = raw.trim();
  if (typeof previousValue === "number") {
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : raw;
  }
  if (typeof previousValue === "boolean") {
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (trimmed !== "" && !Number.isNaN(Number(trimmed)) && typeof previousValue !== "string") {
    return Number(trimmed);
  }
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

function formatCellValue(value: unknown): string {
  if (value === undefined) return "";
  if (value === null) return "null";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function JsonTableView({
  sourceText,
  ytext,
  readOnly = false,
}: JsonTableViewProps) {
  const [selectedSourceId, setSelectedSourceId] = useState<string>("");
  const [filterText, setFilterText] = useState("");
  const [sortCol, setSortCol] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [editingCell, setEditingCell] = useState<{
    rowKey: string | number;
    col: string;
  } | null>(null);
  const [cellDraft, setCellDraft] = useState("");
  const [repairError, setRepairError] = useState<string | null>(null);

  const parsed = useMemo(() => parseJsonTreeSafe(sourceText), [sourceText]);
  const sources = useMemo(
    () => (parsed.valid ? discoverTableSources(parsed.value) : []),
    [parsed.valid, parsed.value],
  );

  const activeSource = useMemo(() => {
    if (sources.length === 0) return null;
    return sources.find((s) => s.id === selectedSourceId) ?? sources[0];
  }, [sources, selectedSourceId]);

  const filteredAndSortedRows = useMemo(() => {
    if (!activeSource) return [];
    const needle = filterText.trim().toLowerCase();
    let rows = activeSource.rows;
    if (needle) {
      rows = rows.filter((row) =>
        activeSource.columns.some((col) => {
          const val = Object.hasOwn(row.cells, col) ? row.cells[col] : undefined;
          return formatCellValue(val).toLowerCase().includes(needle);
        }),
      );
    }
    if (sortCol) {
      rows = [...rows].sort((a, b) => {
        const av = formatCellValue(Object.hasOwn(a.cells, sortCol) ? a.cells[sortCol] : undefined);
        const bv = formatCellValue(Object.hasOwn(b.cells, sortCol) ? b.cells[sortCol] : undefined);
        const an = Number(av);
        const bn = Number(bv);
        const cmp =
          !Number.isNaN(an) && !Number.isNaN(bn) && av !== "" && bv !== ""
            ? an - bn
            : av.localeCompare(bv);
        return sortDir === "asc" ? cmp : -cmp;
      });
    }
    return rows;
  }, [activeSource, filterText, sortCol, sortDir]);

  const handleRepair = (): void => {
    if (readOnly) return;
    const repaired = repairJson(sourceText);
    if (!repaired.ok) {
      setRepairError(repaired.error);
      return;
    }
    setRepairError(null);
    applyMinimalTextReplacement(ytext, repaired.text);
  };

  if (!parsed.valid) {
    return (
      <div className="flex h-full flex-col gap-3 p-4">
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
            <span>
              Invalid JSON ({parsed.parseErrors.length || 1} syntax issue
              {parsed.parseErrors.length === 1 ? "" : "s"}). Table view is paused
              non-destructively so your source text stays intact.
            </span>
          </div>
          <button
            type="button"
            disabled={readOnly}
            onClick={handleRepair}
            className="inline-flex items-center gap-1.5 rounded bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Wrench className="h-3.5 w-3.5" />
            Repair JSON
          </button>
        </div>
        {repairError && (
          <p className="text-xs text-red-400">
            Could not automatically repair JSON: {repairError}
          </p>
        )}
      </div>
    );
  }

  if (!activeSource) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-[var(--text-muted)]">
        No tabular data detected in this JSON document. Switch to Code or Tree view to edit primitive roots.
      </div>
    );
  }

  const toggleSort = (col: string): void => {
    if (sortCol !== col) {
      setSortCol(col);
      setSortDir("asc");
    } else if (sortDir === "asc") {
      setSortDir("desc");
    } else {
      setSortCol(null);
    }
  };

  const commitCell = (rowKey: string | number, col: string, prevValue: unknown): void => {
    if (readOnly) return;
    const nextValue = parseCellInput(cellDraft, prevValue);
    let targetPath: JsonPath;
    if (activeSource.kind === "object-array") {
      targetPath = [...activeSource.path, rowKey, col];
    } else if (activeSource.kind === "primitive-array") {
      targetPath = [...activeSource.path, rowKey];
    } else {
      targetPath = [String(rowKey)];
    }
    editValueAtPath(ytext, targetPath, nextValue);
    setEditingCell(null);
  };

  const handleAddRow = (): void => {
    if (readOnly || activeSource.kind !== "object-array") return;
    const blankRow = Object.create(null) as Record<string, unknown>;
    for (const col of activeSource.columns) {
      blankRow[col] = "";
    }
    insertAtPath(ytext, activeSource.path, -1, blankRow);
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Table array path"
            value={activeSource.id}
            onChange={(e) => {
              setSelectedSourceId(e.target.value);
              setSortCol(null);
              setEditingCell(null);
            }}
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)]"
          >
            {sources.map((src) => (
              <option key={src.id} value={src.id}>
                {src.label} ({src.rows.length})
              </option>
            ))}
          </select>

          <div className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-[var(--text-muted)]" />
            <input
              type="search"
              aria-label="Filter table rows"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="Filter rows..."
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 pl-7 pr-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none"
            />
          </div>
        </div>

        {activeSource.kind === "object-array" && (
          <button
            type="button"
            disabled={readOnly}
            aria-label="Add row"
            onClick={handleAddRow}
            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Row
          </button>
        )}
      </div>

      <div className="flex-1 overflow-auto">
        <table className="w-full border-collapse text-left font-mono text-xs">
          <thead className="sticky top-0 bg-[var(--bg-elevated)] text-[var(--text-secondary)]">
            <tr>
              <th className="w-12 border-b border-r border-[var(--border-subtle)] px-2.5 py-2 font-medium">
                #
              </th>
              {activeSource.columns.map((col) => (
                <th
                  key={col}
                  className="border-b border-r border-[var(--border-subtle)] px-2.5 py-2 font-medium"
                >
                  <button
                    type="button"
                    onClick={() => toggleSort(col)}
                    className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                  >
                    <span>{col}</span>
                    {sortCol === col ? (
                      sortDir === "asc" ? (
                        <ArrowUp className="h-3 w-3 text-[var(--accent-primary)]" />
                      ) : (
                        <ArrowDown className="h-3 w-3 text-[var(--accent-primary)]" />
                      )
                    ) : (
                      <ArrowUpDown className="h-3 w-3 opacity-40" />
                    )}
                  </button>
                </th>
              ))}
              {activeSource.kind === "object-array" && (
                <th className="w-12 border-b border-[var(--border-subtle)] px-2 py-2 text-center font-medium">
                  Del
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {filteredAndSortedRows.map((row) => (
              <tr
                key={String(row.rowKey)}
                className="border-b border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"
              >
                <td className="border-r border-[var(--border-subtle)] px-2.5 py-1.5 text-[var(--text-muted)]">
                  {String(row.rowKey)}
                </td>
                {activeSource.columns.map((col) => {
                  const cellVal = Object.hasOwn(row.cells, col) ? row.cells[col] : undefined;
                  const isEditing =
                    editingCell?.rowKey === row.rowKey && editingCell?.col === col;
                  const canEditCell =
                    !readOnly &&
                    !(activeSource.kind === "flat-object" && col === "key");

                  return (
                    <td
                      key={col}
                      className="border-r border-[var(--border-subtle)] px-2.5 py-1.5"
                    >
                      {isEditing ? (
                        <input
                          type="text"
                          aria-label={`Cell input row ${row.rowKey} column ${col}`}
                          value={cellDraft}
                          onChange={(e) => setCellDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              commitCell(row.rowKey, col, cellVal);
                            } else if (e.key === "Escape") {
                              setEditingCell(null);
                            }
                          }}
                          onBlur={() => commitCell(row.rowKey, col, cellVal)}
                          autoFocus
                          className="w-full rounded border border-[var(--accent-primary)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-xs text-[var(--text-primary)] focus:outline-none"
                        />
                      ) : (
                        <button
                          type="button"
                          disabled={!canEditCell}
                          aria-label={`Edit cell row ${row.rowKey} column ${col}`}
                          onClick={() => {
                            if (!canEditCell) return;
                            setEditingCell({ rowKey: row.rowKey, col });
                            setCellDraft(formatCellValue(cellVal));
                          }}
                          className="w-full truncate rounded px-1 py-0.5 text-left hover:bg-[var(--bg-elevated)] disabled:cursor-default disabled:hover:bg-transparent"
                        >
                          {formatCellValue(cellVal) || (
                            <span className="italic text-[var(--text-muted)]">
                              empty
                            </span>
                          )}
                        </button>
                      )}
                    </td>
                  );
                })}
                {activeSource.kind === "object-array" && (
                  <td className="px-2 py-1.5 text-center">
                    <button
                      type="button"
                      disabled={readOnly}
                      aria-label={`Delete row ${row.rowKey}`}
                      onClick={() => {
                        if (readOnly) return;
                        deleteAtPath(ytext, [...activeSource.path, row.rowKey]);
                      }}
                      className="rounded p-1 text-[var(--text-muted)] hover:bg-red-500/20 hover:text-red-300 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
