import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  Copy,
  FilePlus2,
  GitCompare,
  KeyRound,
  Lock,
  Send,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { GeminiIcon } from "./GeminiIcon";
import {
  DEFAULT_GEMINI_MODEL,
  GEMINI_MODELS,
  buildSystemInstruction,
  buildUserInput,
  clearSessionApiKey,
  computeSimpleLineDiff,
  extractFencedBlock,
  readSessionApiKey,
  streamGeminiResponse,
  writeSessionApiKey,
  type AiActionMode,
  type GeminiModelId,
} from "../ai/gemini-client";
import type { DocKind, WorkspaceDoc, WorkspaceDocumentMeta } from "../collab/workspace-doc";
import { applyMinimalTextReplacement } from "../json/json-ops";

export interface AiAssistantDrawerProps {
  workspaceDoc: WorkspaceDoc;
  activeDoc: WorkspaceDocumentMeta | null;
  readOnly: boolean;
  onCreateDoc: (name: string, kind: DocKind, content: string) => string | void;
  onClose: () => void;
  streamFn?: typeof streamGeminiResponse;
}

interface QuickActionDef {
  mode: AiActionMode;
  label: string;
  defaultPrompt: string;
}

const JSON_QUICK_ACTIONS: readonly QuickActionDef[] = [
  {
    mode: "ask",
    label: "Explain",
    defaultPrompt: "Explain the structure and key fields of this JSON document.",
  },
  {
    mode: "query",
    label: "Generate Query",
    defaultPrompt: "Write a jsonquery expression to filter and sort the main array.",
  },
  {
    mode: "schema",
    label: "Infer Schema",
    defaultPrompt: "Infer a strict JSON Schema matching this document.",
  },
  {
    mode: "transform",
    label: "Transform",
    defaultPrompt: "Normalize keys to camelCase and keep all values intact.",
  },
  {
    mode: "to-markdown",
    label: "JSON → Docs",
    defaultPrompt: "Generate clean Markdown documentation describing this JSON structure.",
  },
];

const MARKDOWN_QUICK_ACTIONS: readonly QuickActionDef[] = [
  {
    mode: "ask",
    label: "Ask / Summarize",
    defaultPrompt: "Summarize the key points and action items from this document.",
  },
  {
    mode: "rewrite",
    label: "Rewrite",
    defaultPrompt: "Polish the wording for clarity and conciseness while keeping all facts.",
  },
  {
    mode: "mermaid",
    label: "Mermaid",
    defaultPrompt: "Create a Mermaid diagram illustrating the main flow described here.",
  },
  {
    mode: "table",
    label: "Table",
    defaultPrompt: "Extract the structured facts from this document into a Markdown table.",
  },
];

function stripExtension(name: string): string {
  return name.trim().replace(/\.(json|md|markdown|txt)$/i, "") || "document";
}

function getPreferredLangs(mode: AiActionMode): readonly string[] | undefined {
  switch (mode) {
    case "query":
      return ["jsonquery", "jq", "text"];
    case "schema":
    case "transform":
      return ["json"];
    case "to-markdown":
    case "rewrite":
    case "table":
      return ["markdown", "md"];
    case "mermaid":
      return ["mermaid"];
    case "ask":
    default:
      return undefined;
  }
}

export function AiAssistantDrawer({
  workspaceDoc,
  activeDoc,
  readOnly,
  onCreateDoc,
  onClose,
  streamFn = streamGeminiResponse,
}: AiAssistantDrawerProps) {
  const [apiKey, setApiKey] = useState<string>(() => readSessionApiKey());
  const [keyDraft, setKeyDraft] = useState<string>(() => readSessionApiKey());
  const [keyPanelOpen, setKeyPanelOpen] = useState<boolean>(() => !readSessionApiKey());
  const [model, setModel] = useState<GeminiModelId>(DEFAULT_GEMINI_MODEL);
  const [mode, setMode] = useState<AiActionMode>("ask");
  const [prompt, setPrompt] = useState("");
  const [response, setResponse] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  const [copied, setCopied] = useState(false);
  const [truncatedNotice, setTruncatedNotice] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const lastDocKindRef = useRef<DocKind | null>(activeDoc?.kind ?? null);

  useEffect(() => {
    const nextKind = activeDoc?.kind ?? null;
    if (nextKind !== lastDocKindRef.current) {
      lastDocKindRef.current = nextKind;
      setMode("ask");
      setShowDiff(false);
      setActionNotice(null);
    }
  }, [activeDoc?.kind]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const quickActions = activeDoc?.kind === "json" ? JSON_QUICK_ACTIONS : MARKDOWN_QUICK_ACTIONS;
  const extractedBlock = useMemo(
    () => (response ? extractFencedBlock(response, getPreferredLangs(mode)) : null),
    [response, mode],
  );

  const activeSourceText = activeDoc
    ? (workspaceDoc.getDocumentText(activeDoc.id)?.toString() ?? "")
    : "";

  const diffLines = useMemo(() => {
    if (!showDiff || !extractedBlock || (mode !== "transform" && mode !== "rewrite")) {
      return [];
    }
    return computeSimpleLineDiff(activeSourceText, extractedBlock);
  }, [showDiff, extractedBlock, mode, activeSourceText]);

  const handleSaveKey = (): void => {
    const trimmed = keyDraft.trim();
    if (!trimmed) {
      return;
    }
    writeSessionApiKey(trimmed);
    setApiKey(trimmed);
    setKeyDraft(trimmed);
    setKeyPanelOpen(false);
    setError(null);
  };

  const handleClearKey = (): void => {
    clearSessionApiKey();
    setApiKey("");
    setKeyDraft("");
    setKeyPanelOpen(true);
  };

  const handleSelectAction = (action: QuickActionDef): void => {
    setMode(action.mode);
    setShowDiff(false);
    setActionNotice(null);
    if (prompt.trim().length === 0) {
      setPrompt(action.defaultPrompt);
    }
  };

  const handleStop = (): void => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsStreaming(false);
  };

  const handleSubmit = async (): Promise<void> => {
    if (!activeDoc || !apiKey || !prompt.trim() || isStreaming) {
      return;
    }

    const ytext = workspaceDoc.getDocumentText(activeDoc.id);
    if (!ytext) {
      setError("Active document is not available.");
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setError(null);
    setActionNotice(null);
    setShowDiff(false);
    setResponse("");
    setIsStreaming(true);

    const { input, truncated } = buildUserInput(
      activeDoc.name,
      activeDoc.kind,
      ytext.toString(),
      prompt,
    );
    setTruncatedNotice(truncated);

    try {
      await streamFn({
        apiKey,
        model,
        systemInstruction: buildSystemInstruction(activeDoc.kind, mode),
        input,
        signal: controller.signal,
        onDelta: (_chunk, accumulated) => {
          setResponse(accumulated);
        },
      });
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        return;
      }
      setError(err instanceof Error ? err.message : "Gemini request failed.");
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setIsStreaming(false);
      }
    }
  };

  const handleCopy = async (): Promise<void> => {
    const textToCopy = extractedBlock ?? response;
    if (!textToCopy) return;
    await navigator.clipboard?.writeText(textToCopy);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const handleApplyToDocument = (): void => {
    if (readOnly || !activeDoc || !extractedBlock) return;
    const ytext = workspaceDoc.getDocumentText(activeDoc.id);
    if (!ytext) return;

    if (mode === "transform") {
      try {
        const parsed: unknown = JSON.parse(extractedBlock);
        const formatted = JSON.stringify(parsed, null, 2);
        applyMinimalTextReplacement(ytext, formatted);
        setError(null);
        setActionNotice("Applied valid JSON transform to document.");
        setShowDiff(false);
      } catch (err) {
        setError(
          `Cannot apply invalid JSON: ${err instanceof Error ? err.message : "Parse error"}`,
        );
      }
      return;
    }

    if (mode === "rewrite") {
      applyMinimalTextReplacement(ytext, extractedBlock);
      setError(null);
      setActionNotice("Applied Markdown rewrite to document.");
      setShowDiff(false);
      return;
    }

    if (mode === "mermaid" || mode === "table") {
      const snippet =
        mode === "mermaid" ? `\`\`\`mermaid\n${extractedBlock}\n\`\`\`` : extractedBlock;
      const current = ytext.toString();
      const separator = current.length === 0 ? "" : current.endsWith("\n\n") ? "" : "\n\n";
      const insertText = `${separator}${snippet}\n`;
      workspaceDoc.ydoc.transact(() => {
        ytext.insert(ytext.length, insertText);
      });
      setError(null);
      setActionNotice(
        mode === "mermaid"
          ? "Appended Mermaid diagram to document."
          : "Appended Markdown table to document.",
      );
    }
  };

  const handleCreateAndBindSchema = (): void => {
    if (readOnly || !activeDoc || activeDoc.kind !== "json" || !extractedBlock) return;
    try {
      const parsed: unknown = JSON.parse(extractedBlock);
      const formatted = JSON.stringify(parsed, null, 2);
      const schemaName = `${stripExtension(activeDoc.name)}.schema.json`;
      const newDocId = onCreateDoc(schemaName, "json", formatted);
      if (typeof newDocId === "string" && newDocId.length > 0) {
        workspaceDoc.bindSchema(activeDoc.id, newDocId);
        setActionNotice(`Created and bound ${schemaName}.`);
      } else {
        setActionNotice(`Created ${schemaName}.`);
      }
      setError(null);
    } catch (err) {
      setError(
        `Cannot create invalid JSON Schema: ${err instanceof Error ? err.message : "Parse error"}`,
      );
    }
  };

  const handleSaveAsNewDoc = (): void => {
    if (readOnly || !activeDoc || !extractedBlock) return;
    const base = stripExtension(activeDoc.name);
    if (mode === "to-markdown" || mode === "rewrite" || mode === "table") {
      const name = mode === "to-markdown" ? `${base}.md` : `${base}-ai.md`;
      onCreateDoc(name, "markdown", extractedBlock);
      setActionNotice(`Saved ${name}.`);
      setError(null);
      return;
    }
    if (mode === "transform") {
      try {
        const parsed: unknown = JSON.parse(extractedBlock);
        const name = `${base}-transformed.json`;
        onCreateDoc(name, "json", JSON.stringify(parsed, null, 2));
        setActionNotice(`Saved ${name}.`);
        setError(null);
      } catch (err) {
        setError(`Cannot save invalid JSON: ${err instanceof Error ? err.message : "Parse error"}`);
      }
    }
  };

  const canApply =
    !readOnly &&
    Boolean(activeDoc) &&
    Boolean(extractedBlock) &&
    !isStreaming &&
    (mode === "transform" || mode === "rewrite" || mode === "mermaid" || mode === "table");
  const canPreviewDiff =
    Boolean(extractedBlock) && !isStreaming && (mode === "transform" || mode === "rewrite");
  const canBindSchema =
    !readOnly &&
    activeDoc?.kind === "json" &&
    mode === "schema" &&
    Boolean(extractedBlock) &&
    !isStreaming;
  const canSaveNewDoc =
    !readOnly &&
    Boolean(activeDoc) &&
    Boolean(extractedBlock) &&
    !isStreaming &&
    (mode === "to-markdown" || mode === "transform" || mode === "rewrite" || mode === "table");

  return (
    <aside
      aria-label="Gemini AI Assistant"
      className="flex h-full min-h-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)]"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <GeminiIcon className="h-4 w-4 shrink-0" />
          <h2 className="truncate text-xs font-semibold">Gemini AI</h2>
        </div>

        <div className="flex items-center gap-1.5">
          <select
            aria-label="Gemini model"
            value={model}
            onChange={(e) => setModel(e.target.value as GeminiModelId)}
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-1 font-mono text-[10px] text-[var(--text-secondary)] focus:border-[var(--accent-primary)] focus:outline-none"
          >
            {GEMINI_MODELS.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>

          <button
            type="button"
            aria-label="Toggle Gemini API key settings"
            aria-expanded={keyPanelOpen}
            onClick={() => setKeyPanelOpen((open) => !open)}
            className={`inline-flex items-center justify-center rounded border p-1 ${
              apiKey
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                : "border-amber-500/40 bg-amber-500/10 text-amber-300"
            }`}
            title={apiKey ? "API key set in session" : "Set Gemini API key"}
          >
            <KeyRound className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            aria-label="Close Gemini AI Assistant"
            onClick={onClose}
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Privacy Banner */}
      <div className="flex items-start gap-2 border-b border-[var(--border-subtle)] bg-emerald-500/5 px-3 py-2 text-[11px] leading-snug text-[var(--text-secondary)]">
        <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
        <p>
          BYOK browser-direct to Gemini (<code className="font-mono">store: false</code>). Your key
          stays in <code className="font-mono">sessionStorage</code>; the Cloudflare Worker never
          sees plaintext. Active Document content is sent only when you submit.
        </p>
      </div>

      {/* Collapsible API Key Panel */}
      {keyPanelOpen && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5">
          <div className="mb-1.5 flex items-center justify-between">
            <label
              htmlFor="gemini-api-key-input"
              className="font-medium text-[var(--text-primary)]"
            >
              Session API Key
            </label>
            <a
              href="https://aistudio.google.com/apikey"
              target="_blank"
              rel="noopener noreferrer"
              className="text-[11px] text-[var(--accent-primary)] hover:underline"
            >
              Get API key
            </a>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              id="gemini-api-key-input"
              aria-label="Gemini API key"
              type="password"
              value={keyDraft}
              onChange={(e) => setKeyDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleSaveKey();
                }
              }}
              placeholder="Paste AIza... key"
              className="min-w-0 flex-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] focus:border-[var(--accent-primary)] focus:outline-none"
            />
            <button
              type="button"
              onClick={handleSaveKey}
              disabled={!keyDraft.trim()}
              className="rounded bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-semibold text-slate-950 hover:bg-[var(--accent-primary-hover)] disabled:opacity-40"
            >
              Save Key
            </button>
            {apiKey && (
              <button
                type="button"
                onClick={handleClearKey}
                aria-label="Clear API key"
                className="inline-flex items-center gap-1 rounded border border-red-500/40 px-2 py-1 text-[11px] text-red-300 hover:bg-red-500/10"
              >
                <Trash2 className="h-3 w-3" />
                Clear
              </button>
            )}
          </div>
        </div>
      )}

      {/* Active Document & Quick Actions */}
      <div className="space-y-2 border-b border-[var(--border-subtle)] px-3 py-2.5">
        <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
          <span className="truncate">
            Active:{" "}
            <strong className="font-medium text-[var(--text-primary)]">
              {activeDoc ? activeDoc.name : "None selected"}
            </strong>
          </span>
          {readOnly && (
            <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-300">Read-Only</span>
          )}
        </div>

        <div className="flex flex-wrap gap-1">
          {quickActions.map((action) => (
            <button
              key={action.mode}
              type="button"
              aria-pressed={mode === action.mode}
              disabled={!activeDoc}
              onClick={() => handleSelectAction(action)}
              className={`rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-40 ${
                mode === action.mode
                  ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/15 text-[var(--accent-primary)]"
                  : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              {action.label}
            </button>
          ))}
        </div>

        <div className="space-y-1.5">
          <textarea
            aria-label="AI prompt"
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            placeholder={
              activeDoc
                ? `Ask Gemini about ${activeDoc.name}… (Ctrl+Enter)`
                : "Select a document first"
            }
            className="w-full resize-none rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none"
          />

          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] text-[var(--text-muted)]">
              Mode: <code className="font-mono">{mode}</code>
            </span>
            {isStreaming ? (
              <button
                type="button"
                onClick={handleStop}
                className="inline-flex items-center gap-1 rounded border border-red-500/40 bg-red-500/15 px-2.5 py-1 text-[11px] font-semibold text-red-300 hover:bg-red-500/25"
              >
                <Square className="h-3 w-3" />
                Stop
              </button>
            ) : (
              <button
                type="button"
                disabled={!apiKey || !activeDoc || !prompt.trim()}
                onClick={() => void handleSubmit()}
                className="inline-flex items-center gap-1 rounded bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-semibold text-slate-950 hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Send className="h-3 w-3" />
                Ask Gemini
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Response & Actions Area */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-3">
        {truncatedNotice && (
          <div className="mb-2 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
            Document exceeded 200,000 characters and was truncated before sending.
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mb-2 flex items-start gap-1.5 rounded border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-300"
          >
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {actionNotice && (
          <div className="mb-2 flex items-center gap-1.5 rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-300">
            <Check className="h-3.5 w-3.5 shrink-0" />
            <span>{actionNotice}</span>
          </div>
        )}

        {response && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-[11px] hover:bg-[var(--bg-hover)]"
            >
              <Copy className="h-3 w-3" />
              {copied ? "Copied" : "Copy"}
            </button>

            {canPreviewDiff && (
              <button
                type="button"
                aria-pressed={showDiff}
                onClick={() => setShowDiff((prev) => !prev)}
                className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] ${
                  showDiff
                    ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/15 text-[var(--accent-primary)]"
                    : "border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                <GitCompare className="h-3 w-3" />
                {showDiff ? "Hide Diff" : "Preview Diff"}
              </button>
            )}

            {canApply && (
              <button
                type="button"
                onClick={handleApplyToDocument}
                className="inline-flex items-center gap-1 rounded bg-[var(--accent-primary)] px-2 py-1 text-[11px] font-semibold text-slate-950 hover:bg-[var(--accent-primary-hover)]"
              >
                <Check className="h-3 w-3" />
                Apply to Document
              </button>
            )}

            {canBindSchema && (
              <button
                type="button"
                onClick={handleCreateAndBindSchema}
                className="inline-flex items-center gap-1 rounded bg-[var(--accent-primary)] px-2 py-1 text-[11px] font-semibold text-slate-950 hover:bg-[var(--accent-primary-hover)]"
              >
                <ShieldCheck className="h-3 w-3" />
                Create &amp; Bind Schema
              </button>
            )}

            {canSaveNewDoc && (
              <button
                type="button"
                onClick={handleSaveAsNewDoc}
                className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-[11px] hover:bg-[var(--bg-hover)]"
              >
                <FilePlus2 className="h-3 w-3" />
                Save as New Document
              </button>
            )}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5">
          {showDiff && diffLines.length > 0 ? (
            <pre
              aria-label="Diff preview"
              className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed"
            >
              {diffLines.map((line, index) => (
                <div
                  key={index}
                  className={
                    line.type === "added"
                      ? "bg-emerald-500/15 text-emerald-300"
                      : line.type === "removed"
                        ? "bg-red-500/15 text-red-300"
                        : "text-[var(--text-secondary)]"
                  }
                >
                  {line.type === "added" ? "+ " : line.type === "removed" ? "- " : "  "}
                  {line.text}
                </div>
              ))}
            </pre>
          ) : response ? (
            <pre
              data-testid="ai-response"
              className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-[var(--text-primary)]"
            >
              {response}
            </pre>
          ) : (
            <p className="text-[11px] text-[var(--text-muted)]">
              {isStreaming
                ? "Waiting for Gemini response…"
                : "Choose a quick action or write a prompt to analyze or edit the active document."}
            </p>
          )}
        </div>
      </div>
    </aside>
  );
}
