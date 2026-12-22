import { useCallback, useEffect, useRef, useState } from "react";
import type * as Y from "yjs";
import type { Awareness } from "y-protocols/awareness";
import type { EditorView } from "@codemirror/view";
import "katex/dist/katex.min.css";
import {
  AlertCircle,
  Bold,
  CheckSquare,
  ChevronDown,
  Code,
  Columns2,
  Download,
  Eye,
  FileCode2,
  FileText,
  Heading2,
  Italic,
  Link2,
  ListTree,
  Pencil,
  Printer,
  Table,
  X,
} from "lucide-react";
import { buildStandaloneHtmlDocument } from "../../markdown/export";
import {
  renderMarkdownToSafeHtml,
  type TocHeading,
} from "../../markdown/pipeline";
import { CodeEditorPane } from "../CodeEditorPane";

export type MarkdownViewMode = "split" | "edit" | "preview";

export interface MarkdownWorkbenchProps {
  ytext: Y.Text;
  docName: string;
  awareness?: Awareness | null;
  readOnly?: boolean;
  theme?: "dark" | "light";
  forcedViewMode?: MarkdownViewMode;
  hideToolbar?: boolean;
}

type FormatAction =
  | "bold"
  | "italic"
  | "heading"
  | "code"
  | "link"
  | "table"
  | "task"
  | "callout";

interface FormatToolbarItem {
  action: FormatAction;
  label: string;
  title: string;
  Icon: typeof Bold;
}

const FORMAT_TOOLBAR_ITEMS: readonly FormatToolbarItem[] = [
  { action: "bold", label: "Bold", title: "Bold (**text**)", Icon: Bold },
  { action: "italic", label: "Italic", title: "Italic (*text*)", Icon: Italic },
  {
    action: "heading",
    label: "Heading",
    title: "Heading (## Heading)",
    Icon: Heading2,
  },
  { action: "code", label: "Code", title: "Code (`code`)", Icon: Code },
  {
    action: "link",
    label: "Link",
    title: "Link ([text](url))",
    Icon: Link2,
  },
  { action: "table", label: "Table", title: "Insert GFM table", Icon: Table },
  {
    action: "task",
    label: "Task List",
    title: "Task List (- [ ] item)",
    Icon: CheckSquare,
  },
  {
    action: "callout",
    label: "Callout",
    title: "Callout (> [!NOTE])",
    Icon: AlertCircle,
  },
];

interface SourceLineMarker {
  line: number;
  offsetTop: number;
}

let mermaidRenderCounter = 0;

function stripMarkdownExtension(name: string): string {
  const trimmed = name.trim() || "document";
  return trimmed.replace(/\.(md|markdown|txt)$/i, "") || "document";
}

function triggerFileDownload(
  filename: string,
  content: string,
  mimeType: string,
): void {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return;
  }
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

function collectSourceLineMarkers(container: HTMLElement): SourceLineMarker[] {
  const containerRect = container.getBoundingClientRect();
  const nodes = container.querySelectorAll<HTMLElement>("[data-source-line]");
  const markers: SourceLineMarker[] = [];

  for (const el of nodes) {
    const line = Number(el.getAttribute("data-source-line"));
    if (!Number.isFinite(line) || line <= 0) {
      continue;
    }
    const rect = el.getBoundingClientRect();
    const offsetTop = rect.top - containerRect.top + container.scrollTop;
    const prev = markers[markers.length - 1];
    if (prev && prev.line === line) {
      continue;
    }
    if (prev && line < prev.line) {
      continue;
    }
    markers.push({ line, offsetTop: Math.max(0, offsetTop) });
  }

  return markers;
}

function computePreviewScrollTopForLine(
  line: number,
  markers: readonly SourceLineMarker[],
  maxScrollTop: number,
): number {
  if (markers.length === 0 || line <= 1) {
    return 0;
  }

  const first = markers[0];
  if (line <= first.line) {
    const ratio = (line - 1) / Math.max(1, first.line - 1);
    return Math.min(maxScrollTop, Math.max(0, ratio * first.offsetTop));
  }

  for (let i = 0; i < markers.length - 1; i++) {
    const curr = markers[i];
    const next = markers[i + 1];
    if (line >= curr.line && line <= next.line) {
      const span = Math.max(1, next.line - curr.line);
      const ratio = (line - curr.line) / span;
      return Math.min(
        maxScrollTop,
        Math.max(0, curr.offsetTop + ratio * (next.offsetTop - curr.offsetTop)),
      );
    }
  }

  const last = markers[markers.length - 1];
  return Math.min(maxScrollTop, Math.max(0, last.offsetTop));
}

function computeLineForPreviewScrollTop(
  scrollTop: number,
  markers: readonly SourceLineMarker[],
  totalLines: number,
): number {
  if (markers.length === 0 || scrollTop <= 0) {
    return 1;
  }

  const first = markers[0];
  if (scrollTop <= first.offsetTop) {
    const ratio = scrollTop / Math.max(1, first.offsetTop);
    return Math.min(totalLines, Math.max(1, 1 + ratio * (first.line - 1)));
  }

  for (let i = 0; i < markers.length - 1; i++) {
    const curr = markers[i];
    const next = markers[i + 1];
    if (scrollTop >= curr.offsetTop && scrollTop <= next.offsetTop) {
      const span = Math.max(1, next.offsetTop - curr.offsetTop);
      const ratio = (scrollTop - curr.offsetTop) / span;
      return Math.min(
        totalLines,
        Math.max(1, curr.line + ratio * (next.line - curr.line)),
      );
    }
  }

  const last = markers[markers.length - 1];
  return Math.min(totalLines, Math.max(1, last.line));
}

function buildWrappedSnippet(
  action: "bold" | "italic" | "code" | "link",
  selected: string,
): { insert: string; selStart: number; selEnd: number } {
  switch (action) {
    case "bold": {
      const inner = selected || "bold text";
      return { insert: `**${inner}**`, selStart: 2, selEnd: 2 + inner.length };
    }
    case "italic": {
      const inner = selected || "italic text";
      return { insert: `*${inner}*`, selStart: 1, selEnd: 1 + inner.length };
    }
    case "code": {
      if (selected.includes("\n")) {
        const inner = selected;
        return {
          insert: `\`\`\`\n${inner}\n\`\`\``,
          selStart: 4,
          selEnd: 4 + inner.length,
        };
      }
      const inner = selected || "code";
      return { insert: `\`${inner}\``, selStart: 1, selEnd: 1 + inner.length };
    }
    case "link": {
      const label = selected || "link text";
      const url = "https://example.com";
      const prefix = `[${label}](`;
      return {
        insert: `${prefix}${url})`,
        selStart: prefix.length,
        selEnd: prefix.length + url.length,
      };
    }
  }
}

function applyMarkdownFormat(
  action: FormatAction,
  editorView: EditorView | null,
  ytext: Y.Text,
): void {
  if (editorView) {
    const { state } = editorView;
    const { from, to } = state.selection.main;
    const selected = state.sliceDoc(from, to);

    if (
      action === "bold" ||
      action === "italic" ||
      action === "code" ||
      action === "link"
    ) {
      const { insert, selStart, selEnd } = buildWrappedSnippet(action, selected);
      editorView.dispatch({
        changes: { from, to, insert },
        selection: { anchor: from + selStart, head: from + selEnd },
      });
      editorView.focus();
      return;
    }

    const line = state.doc.lineAt(from);

    if (action === "heading") {
      if (line.text.trim().length === 0) {
        const insert = "## Heading";
        editorView.dispatch({
          changes: { from: line.from, to: line.to, insert },
          selection: { anchor: line.from + 3, head: line.from + insert.length },
        });
      } else if (/^####\s+/.test(line.text)) {
        editorView.dispatch({
          changes: { from: line.from, to: line.from + 5, insert: "" },
        });
      } else if (/^#{1,3}\s+/.test(line.text)) {
        editorView.dispatch({
          changes: { from: line.from, to: line.from, insert: "#" },
        });
      } else {
        editorView.dispatch({
          changes: { from: line.from, to: line.from, insert: "## " },
        });
      }
      editorView.focus();
      return;
    }

    if (action === "task") {
      if (line.text.trim().length === 0) {
        const insert = "- [ ] Task item";
        editorView.dispatch({
          changes: { from: line.from, to: line.to, insert },
          selection: { anchor: line.from + 6, head: line.from + insert.length },
        });
      } else if (/^- \[ \] /.test(line.text)) {
        editorView.dispatch({
          changes: { from: line.from + 3, to: line.from + 4, insert: "x" },
        });
      } else if (/^- \[[xX]\] /.test(line.text)) {
        editorView.dispatch({
          changes: { from: line.from + 3, to: line.from + 4, insert: " " },
        });
      } else {
        editorView.dispatch({
          changes: { from: line.from, to: line.from, insert: "- [ ] " },
        });
      }
      editorView.focus();
      return;
    }

    const needsLeadingNewline = from > line.from ? "\n" : "";

    if (action === "table") {
      const tableBlock = [
        "| Column 1 | Column 2 |",
        "| --- | --- |",
        "| Value 1 | Value 2 |",
      ].join("\n");
      const insert = `${needsLeadingNewline}${tableBlock}`;
      editorView.dispatch({
        changes: { from, to, insert },
        selection: { anchor: from + insert.length },
      });
      editorView.focus();
      return;
    }

    if (action === "callout") {
      const body = selected
        ? selected
            .split("\n")
            .map((l) => `> ${l}`)
            .join("\n")
        : "> Callout text";
      const insert = `${needsLeadingNewline}> [!NOTE]\n${body}`;
      editorView.dispatch({
        changes: { from, to, insert },
        selection: { anchor: from + insert.length },
      });
      editorView.focus();
      return;
    }
  }

  // Fallback when in Preview mode (CodeMirror not mounted)
  const fallbackSnippets: Record<FormatAction, string> = {
    bold: "**bold text**",
    italic: "*italic text*",
    heading: "## Heading",
    code: "`code`",
    link: "[link text](https://example.com)",
    table: "| Column 1 | Column 2 |\n| --- | --- |\n| Value 1 | Value 2 |",
    task: "- [ ] Task item",
    callout: "> [!NOTE]\n> Callout text",
  };
  const snippet = fallbackSnippets[action];
  const prefix =
    ytext.length > 0 && !ytext.toString().endsWith("\n") ? "\n" : "";
  const appendText = `${prefix}${snippet}`;
  if (ytext.doc) {
    ytext.doc.transact(() => {
      ytext.insert(ytext.length, appendText);
    });
  } else {
    ytext.insert(ytext.length, appendText);
  }
}

/**
 * StackEdit-style Markdown workbench with Split/Edit/Preview modes, synced
 * line-mapped scrolling, formatting toolbar, sanitized KaTeX/Shiki/Mermaid
 * live preview, collapsible Outline/TOC drawer, and .md/.html/PDF export.
 */
export function MarkdownWorkbench({
  ytext,
  docName,
  awareness = null,
  readOnly = false,
  theme = "light",
  forcedViewMode,
  hideToolbar = false,
}: MarkdownWorkbenchProps) {
  const [viewMode, setViewMode] = useState<MarkdownViewMode>("split");
  const effectiveViewMode = forcedViewMode ?? viewMode;
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [sourceText, setSourceText] = useState<string>(() => ytext.toString());
  const [renderedHtml, setRenderedHtml] = useState<string>("");
  const [toc, setToc] = useState<TocHeading[]>([]);
  const [editorView, setEditorView] = useState<EditorView | null>(null);

  const previewScrollRef = useRef<HTMLDivElement | null>(null);
  const previewBodyRef = useRef<HTMLDivElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const renderSeqRef = useRef(0);
  const lastRenderedKeyRef = useRef<string>("");
  const scrollSyncLockRef = useRef<"editor" | "preview" | null>(null);

  // Sync sourceText from collaborative Y.Text
  useEffect(() => {
    const syncFromY = (): void => {
      setSourceText(ytext.toString());
    };
    syncFromY();
    ytext.observe(syncFromY);
    return () => {
      ytext.unobserve(syncFromY);
    };
  }, [ytext]);

  // Render sanitized Markdown HTML + H1-H4 TOC
  useEffect(() => {
    let cancelled = false;
    const seq = ++renderSeqRef.current;
    const key = `${theme}\0${sourceText}`;
    const isInitial = lastRenderedKeyRef.current === "";

    const runRender = async (): Promise<void> => {
      try {
        const result = await renderMarkdownToSafeHtml(sourceText, { theme });
        if (cancelled || seq !== renderSeqRef.current) {
          return;
        }
        lastRenderedKeyRef.current = key;
        setRenderedHtml(result.html);
        setToc(result.toc);
      } catch {
        // Keep last valid preview if unified throws unexpectedly.
      }
    };

    if (isInitial) {
      void runRender();
      return () => {
        cancelled = true;
      };
    }

    const timer = window.setTimeout(() => {
      void runRender();
    }, 60);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sourceText, theme]);

  // Inject sanitized HTML and lazily render Mermaid diagrams with per-block fallback
  useEffect(() => {
    if (effectiveViewMode === "edit") {
      return;
    }
    const container = previewBodyRef.current;
    if (!container) {
      return;
    }

    container.innerHTML = renderedHtml;

    const mermaidCodeNodes = Array.from(
      container.querySelectorAll<HTMLElement>("pre > code.language-mermaid"),
    );
    if (mermaidCodeNodes.length === 0) {
      return;
    }

    let cancelled = false;

    const renderMermaidDiagrams = async (): Promise<void> => {
      let mermaid: (typeof import("mermaid"))["default"];
      try {
        const mermaidMod = await import("mermaid");
        mermaid = mermaidMod.default;
      } catch (err) {
        if (cancelled) return;
        for (const codeEl of mermaidCodeNodes) {
          const preEl = codeEl.parentElement;
          if (!preEl || !preEl.parentNode) continue;
          const card = buildMermaidErrorCard(
            (codeEl.textContent ?? "").trim(),
            err instanceof Error ? err.message : "Failed to load Mermaid.",
            preEl.getAttribute("data-source-line"),
          );
          preEl.replaceWith(card);
        }
        return;
      }

      if (cancelled) {
        return;
      }

      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: theme === "light" ? "default" : "dark",
      });

      for (let i = 0; i < mermaidCodeNodes.length; i++) {
        if (cancelled) return;
        const codeEl = mermaidCodeNodes[i];
        const preEl = codeEl.parentElement;
        if (!preEl || !preEl.parentNode) {
          continue;
        }
        const definition = (codeEl.textContent ?? "").trim();
        const sourceLine = preEl.getAttribute("data-source-line");
        const diagramId = `collab-md-mermaid-${++mermaidRenderCounter}-${i}`;

        try {
          await mermaid.parse(definition);
          const { svg, bindFunctions } = await mermaid.render(
            diagramId,
            definition,
          );
          if (cancelled || !preEl.parentNode) {
            return;
          }
          const wrapper = document.createElement("div");
          wrapper.className =
            "mermaid-diagram my-4 flex justify-center overflow-x-auto rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3";
          wrapper.setAttribute("data-testid", "mermaid-diagram");
          if (sourceLine) {
            wrapper.setAttribute("data-source-line", sourceLine);
          }
          wrapper.innerHTML = svg;
          bindFunctions?.(wrapper);
          preEl.replaceWith(wrapper);
        } catch (err) {
          if (cancelled || !preEl.parentNode) {
            return;
          }
          const message =
            err instanceof Error ? err.message : "Invalid Mermaid syntax.";
          const card = buildMermaidErrorCard(definition, message, sourceLine);
          preEl.replaceWith(card);
        }
      }
    };

    void renderMermaidDiagrams();

    return () => {
      cancelled = true;
    };
  }, [renderedHtml, theme, effectiveViewMode]);

  // Line-mapped synced scroll in Split mode
  useEffect(() => {
    if (effectiveViewMode !== "split" || !editorView) {
      return;
    }
    const previewEl = previewScrollRef.current;
    if (!previewEl) {
      return;
    }
    const editorScrollDOM = editorView.scrollDOM;
    let releaseRaf: number | null = null;

    const releaseLockNextFrame = (): void => {
      if (releaseRaf !== null) {
        window.cancelAnimationFrame(releaseRaf);
      }
      releaseRaf = window.requestAnimationFrame(() => {
        scrollSyncLockRef.current = null;
        releaseRaf = null;
      });
    };

    const handleEditorScroll = (): void => {
      if (scrollSyncLockRef.current === "preview") {
        return;
      }
      scrollSyncLockRef.current = "editor";
      releaseLockNextFrame();

      const maxPreviewScroll = Math.max(
        0,
        previewEl.scrollHeight - previewEl.clientHeight,
      );
      if (editorScrollDOM.scrollTop <= 0) {
        previewEl.scrollTop = 0;
        return;
      }
      if (
        editorScrollDOM.scrollTop + editorScrollDOM.clientHeight >=
        editorScrollDOM.scrollHeight - 2
      ) {
        previewEl.scrollTop = maxPreviewScroll;
        return;
      }

      const block = editorView.lineBlockAtHeight(editorScrollDOM.scrollTop);
      const lineObj = editorView.state.doc.lineAt(block.from);
      const fraction =
        block.height > 0
          ? Math.max(0, Math.min(1, (editorScrollDOM.scrollTop - block.top) / block.height))
          : 0;
      const markers = collectSourceLineMarkers(previewEl);
      previewEl.scrollTop = computePreviewScrollTopForLine(
        lineObj.number + fraction,
        markers,
        maxPreviewScroll,
      );
    };

    const handlePreviewScroll = (): void => {
      if (scrollSyncLockRef.current === "editor") {
        return;
      }
      scrollSyncLockRef.current = "preview";
      releaseLockNextFrame();

      const maxEditorScroll = Math.max(
        0,
        editorScrollDOM.scrollHeight - editorScrollDOM.clientHeight,
      );
      if (previewEl.scrollTop <= 0) {
        editorScrollDOM.scrollTop = 0;
        return;
      }
      if (
        previewEl.scrollTop + previewEl.clientHeight >=
        previewEl.scrollHeight - 2
      ) {
        editorScrollDOM.scrollTop = maxEditorScroll;
        return;
      }

      const markers = collectSourceLineMarkers(previewEl);
      const targetLine = computeLineForPreviewScrollTop(
        previewEl.scrollTop,
        markers,
        editorView.state.doc.lines,
      );
      const lineNumber = Math.max(
        1,
        Math.min(editorView.state.doc.lines, Math.floor(targetLine)),
      );
      const lineInfo = editorView.state.doc.line(lineNumber);
      const block = editorView.lineBlockAt(lineInfo.from);
      const fraction = targetLine - Math.floor(targetLine);
      editorScrollDOM.scrollTop = Math.min(
        maxEditorScroll,
        Math.max(0, block.top + fraction * block.height),
      );
    };

    editorScrollDOM.addEventListener("scroll", handleEditorScroll, {
      passive: true,
    });
    previewEl.addEventListener("scroll", handlePreviewScroll, {
      passive: true,
    });

    return () => {
      if (releaseRaf !== null) {
        window.cancelAnimationFrame(releaseRaf);
      }
      editorScrollDOM.removeEventListener("scroll", handleEditorScroll);
      previewEl.removeEventListener("scroll", handlePreviewScroll);
      scrollSyncLockRef.current = null;
    };
  }, [editorView, effectiveViewMode]);

  // Close Export menu on outside click or Escape
  useEffect(() => {
    if (!exportMenuOpen) {
      return;
    }
    const handlePointerDown = (event: MouseEvent): void => {
      if (
        exportMenuRef.current &&
        !exportMenuRef.current.contains(event.target as Node)
      ) {
        setExportMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        setExportMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [exportMenuOpen]);

  const handleViewReady = useCallback((view: EditorView | null): void => {
    setEditorView(view);
  }, []);

  const handleJumpToHeading = (heading: TocHeading): void => {
    if (previewBodyRef.current) {
      const target =
        previewBodyRef.current.querySelector<HTMLElement>(
          `#${CSS.escape(heading.id)}`,
        ) ??
        previewBodyRef.current.querySelector<HTMLElement>(
          `[data-source-line="${heading.line}"]`,
        );
      target?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    }

    if (editorView) {
      const lineNum = Math.max(
        1,
        Math.min(heading.line, editorView.state.doc.lines),
      );
      const lineInfo = editorView.state.doc.line(lineNum);
      editorView.dispatch({
        selection: { anchor: lineInfo.from },
        scrollIntoView: true,
      });
      editorView.focus();
    }
  };

  const handleExportMarkdown = (): void => {
    setExportMenuOpen(false);
    const base = stripMarkdownExtension(docName);
    triggerFileDownload(`${base}.md`, sourceText, "text/markdown;charset=utf-8");
  };

  const handleExportHtml = async (): Promise<void> => {
    setExportMenuOpen(false);
    const base = stripMarkdownExtension(docName);
    const expectedKey = `${theme}\0${sourceText}`;
    let bodyHtml = renderedHtml;
    if (lastRenderedKeyRef.current !== expectedKey) {
      const result = await renderMarkdownToSafeHtml(sourceText, { theme });
      bodyHtml = result.html;
    }
    const standalone = buildStandaloneHtmlDocument(
      docName || base,
      bodyHtml,
      theme,
    );
    triggerFileDownload(
      `${base}.html`,
      standalone,
      "text/html;charset=utf-8",
    );
  };

  const handlePrintPdf = (): void => {
    setExportMenuOpen(false);
    window.print();
  };

  const showEditor = effectiveViewMode === "split" || effectiveViewMode === "edit";
  const showPreview = effectiveViewMode === "split" || effectiveViewMode === "preview";

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Toolbar */}
      {!hideToolbar && (
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 print:hidden">
        {/* View Mode Switcher */}
        {forcedViewMode === undefined && (
        <div
          role="group"
          aria-label="Markdown view mode"
          className="inline-flex rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5"
        >
          <button
            type="button"
            aria-pressed={viewMode === "split"}
            onClick={() => setViewMode("split")}
            className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs font-medium ${
              viewMode === "split"
                ? "bg-[var(--accent-primary)] text-slate-950"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Columns2 className="h-3.5 w-3.5" />
            Split
          </button>
          <button
            type="button"
            aria-pressed={viewMode === "edit"}
            onClick={() => setViewMode("edit")}
            className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs font-medium ${
              viewMode === "edit"
                ? "bg-[var(--accent-primary)] text-slate-950"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Pencil className="h-3.5 w-3.5" />
            Edit
          </button>
          <button
            type="button"
            aria-pressed={viewMode === "preview"}
            onClick={() => setViewMode("preview")}
            className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs font-medium ${
              viewMode === "preview"
                ? "bg-[var(--accent-primary)] text-slate-950"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Eye className="h-3.5 w-3.5" />
            Preview
          </button>
        </div>
        )}

        {/* Formatting Toolbar */}
        <div
          role="toolbar"
          aria-label="Markdown formatting"
          className="flex flex-wrap items-center gap-1"
        >
          {FORMAT_TOOLBAR_ITEMS.map(({ action, label, title, Icon }) => (
            <button
              key={action}
              type="button"
              title={title}
              aria-label={label}
              disabled={readOnly}
              onClick={() => {
                if (readOnly) return;
                applyMarkdownFormat(action, editorView, ytext);
              }}
              className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Icon className="h-3.5 w-3.5" />
              <span className="hidden xl:inline">{label}</span>
            </button>
          ))}
        </div>

        {/* Outline Toggle + Export Menu */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-pressed={outlineOpen}
            aria-expanded={outlineOpen}
            onClick={() => setOutlineOpen((open) => !open)}
            className={`inline-flex items-center gap-1 rounded border px-2.5 py-1 text-xs ${
              outlineOpen
                ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/15 text-[var(--accent-primary)]"
                : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            }`}
          >
            <ListTree className="h-3.5 w-3.5" />
            Outline
            {toc.length > 0 && (
              <span className="rounded-full bg-[var(--bg-elevated)] px-1.5 text-[10px] font-semibold text-[var(--text-secondary)]">
                {toc.length}
              </span>
            )}
          </button>

          <div ref={exportMenuRef} className="relative">
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
              onClick={() => setExportMenuOpen((open) => !open)}
              className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Download className="h-3.5 w-3.5" />
              Export
              <ChevronDown className="h-3 w-3" />
            </button>

            {exportMenuOpen && (
              <div
                role="menu"
                aria-label="Export options"
                className="absolute right-0 z-30 mt-1 w-52 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] py-1 shadow-lg"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={handleExportMarkdown}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <FileText className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                  Export Markdown (.md)
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => void handleExportHtml()}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <FileCode2 className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                  Export HTML (.html)
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={handlePrintPdf}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <Printer className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                  Print / Save as PDF
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
      )}

      {/* Main Content Area: Optional Outline Drawer + Editor / Preview */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {outlineOpen && (
          <aside
            aria-label="Outline"
            className="w-60 shrink-0 overflow-y-auto border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 print:hidden"
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                Outline
              </span>
              <button
                type="button"
                aria-label="Close outline"
                onClick={() => setOutlineOpen(false)}
                className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {toc.length === 0 ? (
              <p className="text-xs text-[var(--text-muted)]">
                No headings (H1–H4) found.
              </p>
            ) : (
              <nav aria-label="Document headings" className="space-y-0.5">
                {toc.map((heading) => (
                  <button
                    key={heading.id}
                    type="button"
                    onClick={() => handleJumpToHeading(heading)}
                    style={{ paddingLeft: `${(heading.depth - 1) * 12 + 8}px` }}
                    className="flex w-full items-baseline gap-1.5 rounded py-1 pr-2 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                      H{heading.depth}
                    </span>
                    <span className="truncate">{heading.text}</span>
                  </button>
                ))}
              </nav>
            )}
          </aside>
        )}

        <div
          className={`grid min-h-0 flex-1 overflow-hidden ${
            effectiveViewMode === "split" ? "grid-cols-1 md:grid-cols-2" : "grid-cols-1"
          }`}
        >
          {showEditor && (
            <div
              data-testid="markdown-editor-pane"
              className={`min-h-0 overflow-hidden print:hidden ${
                effectiveViewMode === "split"
                  ? "border-b border-[var(--border-subtle)] md:border-b-0 md:border-r"
                  : ""
              }`}
            >
              <CodeEditorPane
                ytext={ytext}
                awareness={awareness}
                language="markdown"
                readOnly={readOnly}
                theme={theme}
                onViewReady={handleViewReady}
                ariaLabel={`Markdown editor for ${docName}`}
              />
            </div>
          )}

          {showPreview && (
            <div
              ref={previewScrollRef}
              data-testid="markdown-preview-pane"
              className="min-h-0 overflow-y-auto bg-[var(--bg-canvas)] px-6 py-5 print:overflow-visible print:bg-white print:p-0 print:text-black"
            >
              <article
                ref={previewBodyRef}
                aria-label="Markdown preview"
                className="markdown-preview mx-auto max-w-3xl text-sm leading-7 text-[var(--text-primary)] [&_a]:text-[var(--accent-primary)] [&_a]:underline [&_blockquote]:my-4 [&_blockquote]:border-l-4 [&_blockquote]:border-[var(--accent-primary)] [&_blockquote]:pl-4 [&_blockquote]:text-[var(--text-secondary)] [&_code]:rounded [&_code]:bg-[var(--bg-elevated)] [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.875em] [&_h1]:mb-3 [&_h1]:mt-5 [&_h1]:border-b [&_h1]:border-[var(--border-subtle)] [&_h1]:pb-2 [&_h1]:text-2xl [&_h1]:font-bold [&_h2]:mb-2.5 [&_h2]:mt-5 [&_h2]:border-b [&_h2]:border-[var(--border-subtle)] [&_h2]:pb-1.5 [&_h2]:text-xl [&_h2]:font-semibold [&_h3]:mb-2 [&_h3]:mt-4 [&_h3]:text-lg [&_h3]:font-semibold [&_h4]:mb-1.5 [&_h4]:mt-3 [&_h4]:text-base [&_h4]:font-semibold [&_hr]:my-6 [&_hr]:border-[var(--border-subtle)] [&_ol]:my-3 [&_ol]:list-decimal [&_ol]:pl-6 [&_p]:my-3 [&_pre]:my-4 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:border [&_pre]:border-[var(--border-subtle)] [&_pre]:bg-[var(--bg-elevated)] [&_pre]:p-3 [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_table]:my-4 [&_table]:w-full [&_table]:border-collapse [&_td]:border [&_td]:border-[var(--border-subtle)] [&_td]:px-3 [&_td]:py-1.5 [&_th]:border [&_th]:border-[var(--border-subtle)] [&_th]:bg-[var(--bg-elevated)] [&_th]:px-3 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-semibold [&_ul]:my-3 [&_ul]:list-disc [&_ul]:pl-6 [&_ul.contains-task-list]:list-none [&_ul.contains-task-list]:pl-1"
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function buildMermaidErrorCard(
  definition: string,
  errorMessage: string,
  sourceLine: string | null,
): HTMLDivElement {
  const card = document.createElement("div");
  card.setAttribute("role", "alert");
  card.setAttribute("data-testid", "mermaid-error-card");
  card.className =
    "my-4 rounded-md border border-red-500/40 bg-red-500/10 p-3 text-xs text-[var(--text-primary)]";
  if (sourceLine) {
    card.setAttribute("data-source-line", sourceLine);
  }

  const header = document.createElement("div");
  header.className = "font-semibold text-red-400";
  header.textContent = "Mermaid syntax error";

  const msg = document.createElement("div");
  msg.className = "mt-1 text-red-300";
  msg.textContent = errorMessage;

  const pre = document.createElement("pre");
  pre.className =
    "mt-2 overflow-x-auto rounded bg-[var(--bg-elevated)] p-2 font-mono text-[11px] text-[var(--text-secondary)]";
  const code = document.createElement("code");
  code.textContent = definition;
  pre.appendChild(code);

  card.appendChild(header);
  card.appendChild(msg);
  card.appendChild(pre);
  return card;
}
