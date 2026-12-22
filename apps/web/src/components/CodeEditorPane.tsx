import { useEffect, useRef } from "react";
import * as Y from "yjs";
import type { Awareness } from "y-protocols/awareness";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import { createSanitizedAwarenessProxy } from "../collab/awareness-sanitize";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import {
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { defaultKeymap } from "@codemirror/commands";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import {
  forceLinting,
  lintGutter,
  lintKeymap,
  linter,
  type Diagnostic,
} from "@codemirror/lint";
import { json, jsonParseLinter } from "@codemirror/lang-json";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";

export interface CodeEditorPaneProps {
  ytext: Y.Text;
  awareness?: Awareness | null;
  language: "json" | "markdown";
  readOnly?: boolean;
  diagnostics?: readonly Diagnostic[];
  theme?: "dark" | "light";
  onViewReady?: (view: EditorView | null) => void;
  className?: string;
  ariaLabel?: string;
}

function buildEditorTheme(theme: "dark" | "light"): Extension {
  const isDark = theme === "dark";
  return EditorView.theme(
    {
      "&": {
        height: "100%",
        fontSize: "13px",
        fontFamily: "var(--font-mono)",
        backgroundColor: "var(--bg-surface)",
        color: "var(--text-primary)",
      },
      ".cm-scroller": {
        overflow: "auto",
        fontFamily: "var(--font-mono)",
        lineHeight: "1.6",
      },
      ".cm-content": {
        caretColor: "var(--accent-primary)",
        padding: "12px 0",
      },
      ".cm-gutters": {
        backgroundColor: "var(--bg-canvas)",
        color: "var(--text-muted)",
        borderRight: "1px solid var(--border-subtle)",
      },
      ".cm-activeLineGutter": {
        backgroundColor: "var(--bg-elevated)",
        color: "var(--text-primary)",
      },
      ".cm-activeLine": {
        backgroundColor: isDark ? "rgba(56, 189, 248, 0.06)" : "rgba(2, 132, 199, 0.06)",
      },
      "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
        backgroundColor: isDark ? "rgba(56, 189, 248, 0.2)" : "rgba(2, 132, 199, 0.18)",
      },
      ".cm-cursor": {
        borderLeftColor: "var(--accent-primary)",
      },
      ".cm-tooltip": {
        backgroundColor: "var(--bg-elevated)",
        color: "var(--text-primary)",
        border: "1px solid var(--border-strong)",
      },
      ".cm-panels": {
        backgroundColor: "var(--bg-elevated)",
        color: "var(--text-primary)",
        borderTop: "1px solid var(--border-subtle)",
      },
      ".cm-lintRange-error": {
        textDecoration: "underline wavy var(--accent-danger)",
      },
      ".cm-lintRange-warning": {
        textDecoration: "underline wavy var(--accent-warning)",
      },
    },
    { dark: isDark },
  );
}

function clampDiagnostics(
  diagnostics: readonly Diagnostic[],
  docLength: number,
): Diagnostic[] {
  return diagnostics.map((diag) => {
    const from = Math.max(0, Math.min(diag.from, docLength));
    const to = Math.max(from, Math.min(diag.to, docLength));
    return { ...diag, from, to };
  });
}

/**
 * Collaborative CodeMirror 6 editor pane bound to a Y.Text with yCollab live
 * cursors, inline JSON syntax + schema lint diagnostics, and readOnly support.
 */
export function CodeEditorPane({
  ytext,
  awareness = null,
  language,
  readOnly = false,
  diagnostics = [],
  theme = "light",
  onViewReady,
  className = "",
  ariaLabel,
}: CodeEditorPaneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onViewReadyRef = useRef(onViewReady);
  onViewReadyRef.current = onViewReady;

  const languageRef = useRef(language);
  languageRef.current = language;
  const externalDiagnosticsRef = useRef<readonly Diagnostic[]>(diagnostics);
  externalDiagnosticsRef.current = diagnostics;

  const compartmentsRef = useRef({
    language: new Compartment(),
    readOnly: new Compartment(),
    theme: new Compartment(),
    keymap: new Compartment(),
    aria: new Compartment(),
  });

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const compartments = compartmentsRef.current;
    const undoManager = readOnly ? null : new Y.UndoManager(ytext);
    const jsonSyntaxLinter = jsonParseLinter();

    const combinedLinter = linter(
      (view) => {
        const syntaxDiags =
          languageRef.current === "json" ? jsonSyntaxLinter(view) : [];
        const external = clampDiagnostics(
          externalDiagnosticsRef.current,
          view.state.doc.length,
        );
        return [...syntaxDiags, ...external];
      },
      { delay: 200 },
    );

    const buildKeymap = (isReadOnly: boolean) =>
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...foldKeymap,
        ...lintKeymap,
        ...(isReadOnly ? [] : yUndoManagerKeymap),
      ]);

    const safeAwareness = awareness ? createSanitizedAwarenessProxy(awareness) : null;

    const state = EditorState.create({
      doc: ytext.toString(),
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        foldGutter(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        bracketMatching(),
        closeBrackets(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        lintGutter(),
        combinedLinter,
        compartments.language.of(
          language === "json"
            ? json()
            : markdown({ base: markdownLanguage }),
        ),
        compartments.readOnly.of([
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
        ]),
        compartments.theme.of(buildEditorTheme(theme)),
        compartments.keymap.of(buildKeymap(readOnly)),
        compartments.aria.of(
          EditorView.contentAttributes.of({
            "aria-label":
              ariaLabel ??
              (language === "json"
                ? "JSON code editor"
                : "Markdown code editor"),
          }),
        ),
        yCollab(ytext, safeAwareness, {
          undoManager: undoManager ?? false,
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: host,
    });
    viewRef.current = view;
    onViewReadyRef.current?.(view);

    return () => {
      onViewReadyRef.current?.(null);
      view.destroy();
      viewRef.current = null;
      undoManager?.destroy();
    };
    // Re-create EditorView when collaborative document, awareness, or readOnly undoManager mode changes.
  }, [ytext, awareness, readOnly]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const compartments = compartmentsRef.current;
    view.dispatch({
      effects: [
        compartments.language.reconfigure(
          language === "json"
            ? json()
            : markdown({ base: markdownLanguage }),
        ),
        compartments.aria.reconfigure(
          EditorView.contentAttributes.of({
            "aria-label":
              ariaLabel ??
              (language === "json"
                ? "JSON code editor"
                : "Markdown code editor"),
          }),
        ),
      ],
    });
    forceLinting(view);
  }, [language, ariaLabel]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: compartmentsRef.current.theme.reconfigure(buildEditorTheme(theme)),
    });
  }, [theme]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    forceLinting(view);
  }, [diagnostics]);

  return (
    <div
      ref={hostRef}
      data-testid="code-editor-pane"
      className={`h-full w-full overflow-hidden ${className}`}
    />
  );
}
