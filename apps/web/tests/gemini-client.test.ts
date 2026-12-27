import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  GEMINI_API_KEY_STORAGE_KEY,
  MAX_AI_DOCUMENT_CHARS,
  buildSystemInstruction,
  buildUserInput,
  clearSessionApiKey,
  computeSimpleLineDiff,
  extractFencedBlock,
  readSessionApiKey,
  streamGeminiResponse,
  writeSessionApiKey,
  type StreamEventLike,
} from "../src/ai/gemini-client";

async function* makeStream(events: StreamEventLike[]): AsyncGenerator<StreamEventLike> {
  for (const event of events) {
    yield event;
  }
}

describe("gemini-client", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  describe("sessionStorage API key helpers", () => {
    it("reads, writes (trimmed), and clears the key from sessionStorage only", () => {
      expect(readSessionApiKey()).toBe("");
      writeSessionApiKey("  test-key-123  ");
      expect(readSessionApiKey()).toBe("test-key-123");
      expect(window.sessionStorage.getItem(GEMINI_API_KEY_STORAGE_KEY)).toBe("test-key-123");
      expect(window.localStorage.getItem(GEMINI_API_KEY_STORAGE_KEY)).toBeNull();
      clearSessionApiKey();
      expect(readSessionApiKey()).toBe("");
    });
  });

  describe("buildSystemInstruction", () => {
    it("returns targeted instructions per mode", () => {
      expect(buildSystemInstruction("json", "query")).toContain("jsonquery");
      expect(buildSystemInstruction("json", "schema")).toContain("JSON Schema");
      expect(buildSystemInstruction("json", "transform")).toContain("transformed JSON");
      expect(buildSystemInstruction("markdown", "mermaid")).toContain("Mermaid");
      expect(buildSystemInstruction("markdown", "rewrite")).toContain("Markdown");
      expect(buildSystemInstruction("json", "ask")).toContain("JSON document");
    });
  });

  describe("buildUserInput", () => {
    it("includes full content without truncation notice under limit", () => {
      const { input, truncated } = buildUserInput("a.json", "json", '{"ok":true}', "Explain");
      expect(truncated).toBe(false);
      expect(input).toContain("Active Document: a.json (json)");
      expect(input).toContain('{"ok":true}');
      expect(input).not.toContain("truncated");
    });

    it("truncates content above MAX_AI_DOCUMENT_CHARS and sets truncated=true", () => {
      const large = "x".repeat(MAX_AI_DOCUMENT_CHARS + 50);
      const { input, truncated } = buildUserInput("big.json", "json", large, "Summarize");
      expect(truncated).toBe(true);
      expect(input).toContain("truncated");
      expect(input).not.toContain("x".repeat(MAX_AI_DOCUMENT_CHARS + 1));
    });
  });

  describe("extractFencedBlock", () => {
    it("prefers requested language block over earlier blocks", () => {
      const md = ["Note:", "```txt", "ignored", "```", "```json", '{"a":1}', "```"].join("\n");
      expect(extractFencedBlock(md, ["json"])).toBe('{"a":1}');
    });

    it("falls back to first fenced block when preferred language is absent", () => {
      const md = "```\nhello\n```";
      expect(extractFencedBlock(md, ["json"])).toBe("hello");
    });

    it("returns null when there are no fenced blocks", () => {
      expect(extractFencedBlock("plain text answer")).toBeNull();
    });
  });

  describe("computeSimpleLineDiff", () => {
    it("marks unchanged, removed, and added lines", () => {
      const before = "line1\nline2\nline3";
      const after = "line1\nline2-updated\nline3\nline4";
      expect(computeSimpleLineDiff(before, after)).toEqual([
        { type: "unchanged", text: "line1" },
        { type: "removed", text: "line2" },
        { type: "added", text: "line2-updated" },
        { type: "unchanged", text: "line3" },
        { type: "added", text: "line4" },
      ]);
    });

    it("skips diff when line count exceeds cap", () => {
      const big = Array.from({ length: 2005 }, (_, i) => `l${i}`).join("\n");
      const result = computeSimpleLineDiff(big, "short");
      expect(result).toHaveLength(1);
      expect(result[0].text).toContain("Diff skipped");
    });
  });

  describe("streamGeminiResponse", () => {
    it("accumulates step.delta text events, calls onDelta, and ignores unknown events", async () => {
      const deltas: Array<[string, string]> = [];
      const createStream = vi.fn(async () =>
        makeStream([
          { event_type: "interaction.created" },
          { event_type: "step.start" },
          { event_type: "step.delta", delta: { type: "thought_summary" } },
          { event_type: "step.delta", delta: { type: "text", text: "Hello " } },
          { event_type: "future.unknown_event" },
          { event_type: "step.delta", delta: { type: "text", text: "world!" } },
          { event_type: "interaction.completed" },
        ]),
      );

      const final = await streamGeminiResponse({
        apiKey: "k-123",
        model: "gemini-helium",
        systemInstruction: "sys",
        input: "in",
        onDelta: (chunk, acc) => deltas.push([chunk, acc]),
        createStream,
      });

      expect(final).toBe("Hello world!");
      expect(deltas).toEqual([
        ["Hello ", "Hello "],
        ["world!", "Hello world!"],
      ]);
      expect(createStream).toHaveBeenCalledWith({
        apiKey: "k-123",
        model: "gemini-helium",
        systemInstruction: "sys",
        input: "in",
        signal: undefined,
      });
    });

    it("aborts cleanly when AbortSignal fires mid-stream", async () => {
      const controller = new AbortController();
      const createStream = vi.fn(async () =>
        makeStream([
          { event_type: "step.delta", delta: { type: "text", text: "part1" } },
          { event_type: "step.delta", delta: { type: "text", text: "part2" } },
        ]),
      );

      await expect(
        streamGeminiResponse({
          apiKey: "k-123",
          model: "gemini-helium",
          systemInstruction: "sys",
          input: "in",
          signal: controller.signal,
          onDelta: () => controller.abort(),
          createStream,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("passes store: false via default SDK call", async () => {
      const createSpy = vi.fn(async () =>
        makeStream([{ event_type: "step.delta", delta: { type: "text", text: "ok" } }]),
      );

      vi.resetModules();
      vi.doMock("@google/genai", () => ({
        GoogleGenAI: class {
          interactions = { create: createSpy };
        },
      }));

      const { streamGeminiResponse: mockedStream } = await import("../src/ai/gemini-client");
      const out = await mockedStream({
        apiKey: "api-key",
        model: "gemini-helium",
        systemInstruction: "sys-inst",
        input: "prompt",
        onDelta: () => {},
      });

      expect(out).toBe("ok");
      expect(createSpy).toHaveBeenCalledWith(
        {
          model: "gemini-helium",
          input: "prompt",
          system_instruction: "sys-inst",
          store: false,
          stream: true,
        },
        undefined,
      );

      vi.doUnmock("@google/genai");
    });
  });
});
