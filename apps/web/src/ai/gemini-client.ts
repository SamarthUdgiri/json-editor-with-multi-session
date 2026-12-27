import { GoogleGenAI, type Interactions } from "@google/genai";
import type { DocKind } from "../collab/workspace-doc";

export const GEMINI_API_KEY_STORAGE_KEY = "collab-ws:geminiApiKey";
export const MAX_AI_DOCUMENT_CHARS = 200_000;
const MAX_DIFF_LINES = 2_000;

export const GEMINI_MODELS = ["gemini-helium", "gemini-4-neon", "gemini-3.5-flash-lite"] as const;
export type GeminiModelId = (typeof GEMINI_MODELS)[number];
export const DEFAULT_GEMINI_MODEL: GeminiModelId = "gemini-helium";

export type AiActionMode =
  "ask" | "query" | "schema" | "transform" | "to-markdown" | "rewrite" | "mermaid" | "table";

export interface DiffLine {
  type: "unchanged" | "added" | "removed";
  text: string;
}

export interface StreamGeminiRequest {
  apiKey: string;
  model: GeminiModelId;
  systemInstruction: string;
  input: string;
  signal?: AbortSignal;
}

export type StreamEventLike =
  | Interactions.InteractionSSEEvent
  | {
      event_type?: string;
      delta?: { type?: string; text?: string };
    };

export interface StreamGeminiOptions extends StreamGeminiRequest {
  onDelta: (chunk: string, accumulated: string) => void;
  createStream?: (request: StreamGeminiRequest) => Promise<AsyncIterable<StreamEventLike>>;
}

export function readSessionApiKey(): string {
  try {
    return window.sessionStorage.getItem(GEMINI_API_KEY_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function writeSessionApiKey(key: string): void {
  try {
    window.sessionStorage.setItem(GEMINI_API_KEY_STORAGE_KEY, key.trim());
  } catch {
    // Ignore storage quota or private-mode access errors.
  }
}

export function clearSessionApiKey(): void {
  try {
    window.sessionStorage.removeItem(GEMINI_API_KEY_STORAGE_KEY);
  } catch {
    // Ignore storage access errors.
  }
}

export function buildSystemInstruction(kind: DocKind, mode: AiActionMode): string {
  const docLabel = kind === "json" ? "JSON" : "Markdown";
  switch (mode) {
    case "query":
      return [
        "You are an expert in @jsonquerylang/jsonquery.",
        "Given the user's JSON document and request, return a valid jsonquery expression inside a single fenced ```jsonquery code block.",
        "Keep any explanation brief and after the code block.",
      ].join(" ");
    case "schema":
      return [
        "You are a JSON Schema expert.",
        "Infer a clean, accurate JSON Schema (draft-07 / draft 2020-12 compatible with Ajv) for the provided JSON document.",
        "Return the complete valid JSON Schema inside a single fenced ```json code block.",
      ].join(" ");
    case "transform":
      return [
        "You are a JSON transformation assistant.",
        "Apply the requested transformation to the provided JSON document.",
        "Return the complete, valid transformed JSON inside a single fenced ```json code block with no trailing commas or comments.",
      ].join(" ");
    case "to-markdown":
      return [
        "You are a technical documentation writer.",
        "Convert the provided JSON document into clear, well-structured GitHub Flavored Markdown documentation.",
        "Return the Markdown inside a single fenced ```markdown code block.",
      ].join(" ");
    case "rewrite":
      return [
        "You are a concise technical editor.",
        "Rewrite and polish the provided Markdown document according to the user's instructions while preserving structure, links, math, and code blocks.",
        "Return the complete updated Markdown inside a single fenced ```markdown code block.",
      ].join(" ");
    case "mermaid":
      return [
        "You are a Mermaid diagram specialist.",
        "Generate a valid Mermaid diagram (flowchart, sequenceDiagram, stateDiagram-v2, classDiagram, or erDiagram) based on the Markdown document and request.",
        "Quote labels containing parentheses or brackets. Return only the diagram inside a single fenced ```mermaid code block.",
      ].join(" ");
    case "table":
      return [
        "You are a Markdown formatting assistant.",
        "Extract structured data from the provided Markdown document into a clean GitHub Flavored Markdown table.",
        "Return the table inside a single fenced ```markdown code block.",
      ].join(" ");
    case "ask":
    default:
      return `You are a concise, accurate assistant helping a developer work with a ${docLabel} document. Ground answers strictly in the provided document content.`;
  }
}

export function buildUserInput(
  docName: string,
  kind: DocKind,
  sourceText: string,
  userPrompt: string,
): { input: string; truncated: boolean } {
  const truncated = sourceText.length > MAX_AI_DOCUMENT_CHARS;
  const content = truncated ? sourceText.slice(0, MAX_AI_DOCUMENT_CHARS) : sourceText;
  const fenceLang = kind === "json" ? "json" : "markdown";
  const notice = truncated
    ? `\n\n[Note: Document truncated to first ${MAX_AI_DOCUMENT_CHARS.toLocaleString()} characters.]`
    : "";

  const input = [
    `Request: ${userPrompt.trim()}`,
    `Active Document: ${docName} (${kind})${notice}`,
    `\`\`\`${fenceLang}\n${content}\n\`\`\``,
  ].join("\n\n");

  return { input, truncated };
}

export function extractFencedBlock(
  text: string,
  preferredLangs?: readonly string[],
): string | null {
  const fenceRegex = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
  const blocks: Array<{ lang: string; body: string }> = [];

  for (const match of text.matchAll(fenceRegex)) {
    const lang = (match[1] ?? "").trim().toLowerCase();
    const body = (match[2] ?? "").replace(/\r?\n$/, "");
    blocks.push({ lang, body });
  }

  if (blocks.length === 0) {
    return null;
  }

  if (preferredLangs && preferredLangs.length > 0) {
    const normalized = preferredLangs.map((l) => l.toLowerCase());
    const preferred = blocks.find((b) => normalized.includes(b.lang));
    if (preferred) {
      return preferred.body;
    }
  }

  return blocks[0].body;
}

export function computeSimpleLineDiff(before: string, after: string): DiffLine[] {
  const beforeLines = before.split(/\r?\n/);
  const afterLines = after.split(/\r?\n/);

  if (beforeLines.length > MAX_DIFF_LINES || afterLines.length > MAX_DIFF_LINES) {
    return [
      {
        type: "removed",
        text: `[Diff skipped: ${beforeLines.length} lines -> ${afterLines.length} lines exceeds ${MAX_DIFF_LINES}-line preview cap]`,
      },
    ];
  }

  let prefix = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix++;
  }

  let beforeEnd = beforeLines.length;
  let afterEnd = afterLines.length;
  while (
    beforeEnd > prefix &&
    afterEnd > prefix &&
    beforeLines[beforeEnd - 1] === afterLines[afterEnd - 1]
  ) {
    beforeEnd--;
    afterEnd--;
  }

  const diff: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) {
    diff.push({ type: "unchanged", text: beforeLines[i] });
  }

  const midA = beforeLines.slice(prefix, beforeEnd);
  const midB = afterLines.slice(prefix, afterEnd);
  const m = midA.length;
  const n = midB.length;

  // Guard quadratic LCS allocation for large changed regions.
  if (m * n > 250_000) {
    for (const line of midA) {
      diff.push({ type: "removed", text: line });
    }
    for (const line of midB) {
      diff.push({ type: "added", text: line });
    }
  } else {
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] =
          midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        diff.push({ type: "unchanged", text: midA[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        diff.push({ type: "removed", text: midA[i] });
        i++;
      } else {
        diff.push({ type: "added", text: midB[j] });
        j++;
      }
    }
    while (i < m) {
      diff.push({ type: "removed", text: midA[i++] });
    }
    while (j < n) {
      diff.push({ type: "added", text: midB[j++] });
    }
  }

  for (let k = beforeEnd; k < beforeLines.length; k++) {
    diff.push({ type: "unchanged", text: beforeLines[k] });
  }

  return diff;
}

async function defaultCreateStream(
  request: StreamGeminiRequest,
): Promise<AsyncIterable<StreamEventLike>> {
  const client = new GoogleGenAI({ apiKey: request.apiKey });
  return client.interactions.create(
    {
      model: request.model,
      input: request.input,
      system_instruction: request.systemInstruction,
      store: false,
      stream: true,
    },
    request.signal ? { signal: request.signal } : undefined,
  );
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export async function streamGeminiResponse(options: StreamGeminiOptions): Promise<string> {
  const { apiKey, model, systemInstruction, input, signal, onDelta, createStream } = options;

  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const stream = await (createStream ?? defaultCreateStream)({
    apiKey,
    model,
    systemInstruction,
    input,
    signal,
  });

  let accumulated = "";

  try {
    for await (const event of stream) {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      if (
        event.event_type === "step.delta" &&
        event.delta?.type === "text" &&
        typeof event.delta.text === "string"
      ) {
        accumulated += event.delta.text;
        onDelta(event.delta.text, accumulated);
      }
    }
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) {
      throw new DOMException("Aborted", "AbortError");
    }
    throw err;
  }

  return accumulated;
}
