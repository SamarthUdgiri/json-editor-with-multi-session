import { useMemo, useState } from "react";
import * as Y from "yjs";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Copy,
  Files,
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
  renameKeyAtPath,
  type JsonPath,
} from "../../json/json-patch";
import type { SchemaDiagnostic } from "../../json/json-schema";

export interface JsonTreeViewProps {
  sourceText: string;
  ytext: Y.Text;
  readOnly?: boolean;
  schemaDiagnostics?: readonly SchemaDiagnostic[];
}

type JsonValueType = "string" | "number" | "boolean" | "null" | "object" | "array";

interface FlatTreeNode {
  path: JsonPath;
  pathStr: string;
  pointer: string;
  keyLabel: string;
  depth: number;
  value: unknown;
  valueType: JsonValueType;
  isExpandable: boolean;
  childCount: number;
  parentType: "object" | "array" | null;
}

function formatJsonPath(path: JsonPath): string {
  if (path.length === 0) return "$";
  let out = "$";
  for (const seg of path) {
    if (typeof seg === "number") {
      out += `[${seg}]`;
    } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(seg)) {
      out += `.${seg}`;
    } else {
      out += `[${JSON.stringify(seg)}]`;
    }
  }
  return out;
}

function jsonPathToPointer(path: JsonPath): string {
  if (path.length === 0) return "/";
  return (
    "/" +
    path
      .map((seg) =>
        String(seg).replace(/~/g, "~0").replace(/\//g, "~1"),
      )
      .join("/")
  );
}

function getValueType(value: unknown): JsonValueType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "object":
      return "object";
    default:
      return "null";
  }
}

function coerceValueForType(raw: unknown, nextType: JsonValueType): unknown {
  switch (nextType) {
    case "string":
      return raw === null || raw === undefined ? "" : typeof raw === "object" ? JSON.stringify(raw) : String(raw);
    case "number": {
      if (typeof raw === "number") return raw;
      const n = Number(raw);
      return Number.isFinite(n) ? n : 0;
    }
    case "boolean":
      if (typeof raw === "boolean") return raw;
      if (raw === "false" || raw === 0 || raw === "") return false;
      return Boolean(raw);
    case "null":
      return null;
    case "object":
      return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw : {};
    case "array":
      return Array.isArray(raw) ? raw : [];
  }
}

function parseEditedInput(raw: string, currentType: JsonValueType): unknown {
  const trimmed = raw.trim();
  if (currentType === "number") {
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : raw;
  }
  if (currentType === "boolean") {
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
  }
  if (currentType === "null" && trimmed === "null") {
    return null;
  }
  if (currentType === "string") {
    return raw;
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (trimmed !== "" && !Number.isNaN(Number(trimmed))) {
    return Number(trimmed);
  }
  return raw;
}

function formatPrimitiveDisplay(value: unknown, valueType: JsonValueType): string {
  if (valueType === "string") return JSON.stringify(value);
  if (valueType === "null") return "null";
  return String(value);
}

function matchesSearchRecursive(
  keyLabel: string,
  value: unknown,
  needle: string,
): boolean {
  if (!needle) return true;
  if (keyLabel.toLowerCase().includes(needle)) return true;
  if (value === null || typeof value !== "object") {
    return String(value).toLowerCase().includes(needle);
  }
  if (Array.isArray(value)) {
    return value.some((item, idx) => matchesSearchRecursive(String(idx), item, needle));
  }
  return Object.entries(value as Record<string, unknown>).some(([k, v]) =>
    matchesSearchRecursive(k, v, needle),
  );
}

const VIRTUAL_THRESHOLD = 200;
const VIRTUAL_ROW_HEIGHT = 32;
const VIRTUAL_VIEWPORT_HEIGHT = 480;

export function JsonTreeView({
  sourceText,
  ytext,
  readOnly = false,
  schemaDiagnostics = [],
}: JsonTreeViewProps) {
  const [collapsedPaths, setCollapsedPaths] = useState<Set<string>>(() => new Set());
  const [searchQuery, setSearchQuery] = useState("");
  const [repairError, setRepairError] = useState<string | null>(null);
  const [editingValuePath, setEditingValuePath] = useState<string | null>(null);
  const [editingValueDraft, setEditingValueDraft] = useState("");
  const [editingKeyPath, setEditingKeyPath] = useState<string | null>(null);
  const [editingKeyDraft, setEditingKeyDraft] = useState("");
  const [scrollTop, setScrollTop] = useState(0);

  const parsed = useMemo(() => parseJsonTreeSafe(sourceText), [sourceText]);

  const diagnosticsByPointer = useMemo(() => {
    const map = new Map<string, SchemaDiagnostic[]>();
    for (const diag of schemaDiagnostics) {
      const existing = map.get(diag.path) ?? [];
      existing.push(diag);
      map.set(diag.path, existing);
    }
    return map;
  }, [schemaDiagnostics]);

  const flatNodes = useMemo(() => {
    if (!parsed.valid) return [];
    const needle = searchQuery.trim().toLowerCase();
    const out: FlatTreeNode[] = [];

    const visit = (
      value: unknown,
      path: JsonPath,
      keyLabel: string,
      depth: number,
      parentType: "object" | "array" | null,
    ): void => {
      if (needle && !matchesSearchRecursive(keyLabel, value, needle)) {
        return;
      }
      const valueType = getValueType(value);
      const isExpandable = valueType === "object" || valueType === "array";
      const childCount =
        valueType === "array"
          ? (value as unknown[]).length
          : valueType === "object"
            ? Object.keys(value as Record<string, unknown>).length
            : 0;
      const pathStr = formatJsonPath(path);
      const pointer = jsonPathToPointer(path);

      out.push({
        path,
        pathStr,
        pointer,
        keyLabel,
        depth,
        value,
        valueType,
        isExpandable,
        childCount,
        parentType,
      });

      const isCollapsed = collapsedPaths.has(pathStr) && !needle;
      if (!isExpandable || isCollapsed) return;

      if (valueType === "array") {
        const arr = value as unknown[];
        for (let i = 0; i < arr.length; i++) {
          visit(arr[i], [...path, i], `[${i}]`, depth + 1, "array");
        }
      } else if (valueType === "object") {
        const obj = value as Record<string, unknown>;
        for (const [k, v] of Object.entries(obj)) {
          visit(v, [...path, k], k, depth + 1, "object");
        }
      }
    };

    visit(parsed.value, [], "$", 0, null);
    return out;
  }, [parsed.valid, parsed.value, collapsedPaths, searchQuery]);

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
              {parsed.parseErrors.length === 1 ? "" : "s"}). Tree view is paused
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

  const toggleCollapse = (pathStr: string): void => {
    setCollapsedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(pathStr)) next.delete(pathStr);
      else next.add(pathStr);
      return next;
    });
  };

  const expandAll = (): void => setCollapsedPaths(new Set());
  const collapseAll = (): void => {
    const next = new Set<string>();
    for (const node of flatNodes) {
      if (node.isExpandable && node.path.length > 0) {
        next.add(node.pathStr);
      }
    }
    setCollapsedPaths(next);
  };

  const commitValueEdit = (node: FlatTreeNode): void => {
    if (readOnly) return;
    const nextVal = parseEditedInput(editingValueDraft, node.valueType);
    editValueAtPath(ytext, node.path, nextVal);
    setEditingValuePath(null);
  };

  const commitKeyRename = (node: FlatTreeNode): void => {
    if (readOnly) return;
    const trimmed = editingKeyDraft.trim();
    if (trimmed.length > 0 && trimmed !== node.keyLabel) {
      renameKeyAtPath(ytext, node.path, trimmed);
    }
    setEditingKeyPath(null);
  };

  const handleAddChild = (node: FlatTreeNode): void => {
    if (readOnly) return;
    if (node.valueType === "array") {
      insertAtPath(ytext, node.path, -1, null);
      return;
    }
    if (node.valueType === "object") {
      const existing = node.value as Record<string, unknown>;
      let idx = Object.keys(existing).length + 1;
      let candidate = `key${idx}`;
      while (Object.prototype.hasOwnProperty.call(existing, candidate)) {
        idx += 1;
        candidate = `key${idx}`;
      }
      insertAtPath(ytext, node.path, candidate, "");
    }
  };

  const handleDuplicate = (node: FlatTreeNode): void => {
    if (readOnly || node.path.length === 0) return;
    const parentPath = node.path.slice(0, -1);
    const keyOrIndex = node.path[node.path.length - 1];
    if (typeof keyOrIndex === "number") {
      insertAtPath(ytext, parentPath, keyOrIndex + 1, structuredClone(node.value));
    } else {
      const candidate = `${keyOrIndex}_copy`;
      insertAtPath(ytext, parentPath, candidate, structuredClone(node.value));
    }
  };

  const useVirtual = flatNodes.length > VIRTUAL_THRESHOLD;
  const startIdx = useVirtual
    ? Math.max(0, Math.floor(scrollTop / VIRTUAL_ROW_HEIGHT) - 5)
    : 0;
  const endIdx = useVirtual
    ? Math.min(
        flatNodes.length,
        Math.ceil((scrollTop + VIRTUAL_VIEWPORT_HEIGHT) / VIRTUAL_ROW_HEIGHT) + 5,
      )
    : flatNodes.length;
  const visibleNodes = flatNodes.slice(startIdx, endIdx);

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2">
        <div className="relative flex min-w-[180px] flex-1 items-center">
          <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
          <input
            type="search"
            aria-label="Filter tree nodes"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter keys or values..."
            className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 pl-8 pr-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none"
          />
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={expandAll}
            className="rounded border border-[var(--border-subtle)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            Expand All
          </button>
          <button
            type="button"
            onClick={collapseAll}
            className="rounded border border-[var(--border-subtle)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            Collapse All
          </button>
        </div>
      </div>

      <div
        className="flex-1 overflow-auto p-2 font-mono text-xs"
        onScroll={useVirtual ? (e) => setScrollTop(e.currentTarget.scrollTop) : undefined}
      >
        <div
          style={
            useVirtual
              ? {
                  height: `${flatNodes.length * VIRTUAL_ROW_HEIGHT}px`,
                  position: "relative",
                }
              : undefined
          }
        >
          <div
            style={
              useVirtual
                ? {
                    transform: `translateY(${startIdx * VIRTUAL_ROW_HEIGHT}px)`,
                  }
                : undefined
            }
          >
            {visibleNodes.map((node) => {
              const isCollapsed = collapsedPaths.has(node.pathStr) && !searchQuery.trim();
              const isEditingVal = editingValuePath === node.pathStr;
              const isEditingKey = editingKeyPath === node.pathStr;
              const diags = diagnosticsByPointer.get(node.pointer);

              return (
                <div
                  key={node.pathStr}
                  style={{ paddingLeft: `${node.depth * 16 + 4}px` }}
                  className="group flex min-h-[28px] items-center gap-1.5 rounded px-1 py-0.5 hover:bg-[var(--bg-hover)]"
                >
                  {node.isExpandable ? (
                    <button
                      type="button"
                      aria-label={`Toggle ${node.pathStr}`}
                      onClick={() => toggleCollapse(node.pathStr)}
                      className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      {isCollapsed ? (
                        <ChevronRight className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5" />
                      )}
                    </button>
                  ) : (
                    <span className="inline-block w-4 shrink-0" />
                  )}

                  {/* Key label / rename */}
                  {node.parentType === "object" && isEditingKey ? (
                    <input
                      type="text"
                      aria-label={`Key input for ${node.pathStr}`}
                      value={editingKeyDraft}
                      onChange={(e) => setEditingKeyDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitKeyRename(node);
                        if (e.key === "Escape") setEditingKeyPath(null);
                      }}
                      onBlur={() => commitKeyRename(node)}
                      autoFocus
                      className="w-28 rounded border border-[var(--accent-primary)] bg-[var(--bg-surface)] px-1 py-0.5 text-xs text-sky-300 focus:outline-none"
                    />
                  ) : node.parentType === "object" ? (
                    <button
                      type="button"
                      disabled={readOnly}
                      aria-label={`Rename key ${node.keyLabel} at ${node.pathStr}`}
                      onClick={() => {
                        if (readOnly) return;
                        setEditingKeyPath(node.pathStr);
                        setEditingKeyDraft(node.keyLabel);
                      }}
                      className="font-semibold text-sky-400 hover:underline disabled:cursor-default disabled:no-underline"
                    >
                      {node.keyLabel}
                    </button>
                  ) : (
                    <span className="font-semibold text-[var(--text-secondary)]">
                      {node.keyLabel}
                    </span>
                  )}

                  <span className="text-[var(--text-muted)]">:</span>

                  {/* Value editor or container summary */}
                  {node.isExpandable ? (
                    <span className="text-[var(--text-muted)]">
                      {node.valueType === "array"
                        ? `Array(${node.childCount})`
                        : `Object{${node.childCount}}`}
                    </span>
                  ) : isEditingVal ? (
                    <div className="flex items-center gap-1">
                      <input
                        type="text"
                        aria-label={`Value input for ${node.pathStr}`}
                        value={editingValueDraft}
                        onChange={(e) => setEditingValueDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") commitValueEdit(node);
                          if (e.key === "Escape") setEditingValuePath(null);
                        }}
                        autoFocus
                        className="w-40 rounded border border-[var(--accent-primary)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-xs text-[var(--text-primary)] focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => commitValueEdit(node)}
                        className="rounded bg-[var(--accent-primary)] px-1.5 py-0.5 text-[10px] font-semibold text-slate-950"
                      >
                        Save
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={readOnly}
                      aria-label={`Edit value at ${node.pathStr}`}
                      onClick={() => {
                        if (readOnly) return;
                        setEditingValuePath(node.pathStr);
                        setEditingValueDraft(
                          node.value === null ? "null" : String(node.value),
                        );
                      }}
                      className={`rounded px-1 text-left hover:bg-[var(--bg-elevated)] disabled:cursor-default disabled:hover:bg-transparent ${
                        node.valueType === "string"
                          ? "text-emerald-400"
                          : node.valueType === "number"
                            ? "text-amber-300"
                            : node.valueType === "boolean"
                              ? "text-purple-400"
                              : "text-[var(--text-muted)] italic"
                      }`}
                    >
                      {formatPrimitiveDisplay(node.value, node.valueType)}
                    </button>
                  )}

                  {diags && diags.length > 0 && (
                    <span
                      title={diags.map((d) => d.message).join("; ")}
                      className="rounded bg-red-500/20 px-1.5 py-0.5 text-[10px] font-medium text-red-300"
                    >
                      {diags[0].message}
                    </span>
                  )}

                  {/* Row controls */}
                  <div className="ml-auto flex items-center gap-1">
                    {node.path.length > 0 && (
                      <select
                        aria-label={`Type for ${node.pathStr}`}
                        disabled={readOnly}
                        value={node.valueType}
                        onChange={(e) => {
                          if (readOnly) return;
                          const nextType = e.target.value as JsonValueType;
                          editValueAtPath(
                            ytext,
                            node.path,
                            coerceValueForType(node.value, nextType),
                          );
                        }}
                        className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 text-[10px] text-[var(--text-secondary)] disabled:opacity-50"
                      >
                        <option value="string">string</option>
                        <option value="number">number</option>
                        <option value="boolean">boolean</option>
                        <option value="null">null</option>
                        <option value="object">object</option>
                        <option value="array">array</option>
                      </select>
                    )}

                    {node.isExpandable && (
                      <button
                        type="button"
                        disabled={readOnly}
                        aria-label={`Add child at ${node.pathStr}`}
                        title="Add child"
                        onClick={() => handleAddChild(node)}
                        className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    )}

                    {node.path.length > 0 && (
                      <>
                        <button
                          type="button"
                          disabled={readOnly}
                          aria-label={`Duplicate ${node.pathStr}`}
                          title="Duplicate"
                          onClick={() => handleDuplicate(node)}
                          className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Files className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          disabled={readOnly}
                          aria-label={`Delete ${node.pathStr}`}
                          title="Delete"
                          onClick={() => {
                            if (readOnly) return;
                            deleteAtPath(ytext, node.path);
                          }}
                          className="rounded p-1 text-[var(--text-muted)] hover:bg-red-500/20 hover:text-red-300 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </>
                    )}

                    <button
                      type="button"
                      aria-label={`Copy path ${node.pathStr}`}
                      title={`Copy JSONPath (${node.pathStr})`}
                      onClick={() => void navigator.clipboard?.writeText(node.pathStr)}
                      className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                    >
                      <Copy className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
