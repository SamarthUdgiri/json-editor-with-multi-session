import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { WorkspaceDoc, type DocKind } from "../src/collab/workspace-doc";
import { AiAssistantDrawer } from "../src/components/AiAssistantDrawer";
import { GEMINI_API_KEY_STORAGE_KEY, type StreamGeminiOptions } from "../src/ai/gemini-client";

function setupWorkspace(kind: DocKind, name: string, content: string) {
  const workspaceDoc = new WorkspaceDoc();
  const docId = workspaceDoc.createDocument(name, kind, content);
  const activeDoc = workspaceDoc.listDocuments().find((d) => d.id === docId)!;
  const onCreateDoc = vi.fn((n: string, k: DocKind, c: string) =>
    workspaceDoc.createDocument(n, k, c),
  );
  const onClose = vi.fn();
  return { workspaceDoc, docId, activeDoc, onCreateDoc, onClose };
}

function makeFakeStream(reply: string) {
  return vi.fn(async (opts: StreamGeminiOptions) => {
    opts.onDelta(reply, reply);
    return reply;
  });
}

describe("AiAssistantDrawer", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("saves and clears API key in sessionStorage", () => {
    const ctx = setupWorkspace("json", "data.json", '{"a":1}');
    render(
      <AiAssistantDrawer
        workspaceDoc={ctx.workspaceDoc}
        activeDoc={ctx.activeDoc}
        readOnly={false}
        onCreateDoc={ctx.onCreateDoc}
        onClose={ctx.onClose}
        streamFn={makeFakeStream("hi")}
      />,
    );

    const keyInput = screen.getByLabelText("Gemini API key");
    fireEvent.change(keyInput, { target: { value: "AIza-session-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Key" }));

    expect(window.sessionStorage.getItem(GEMINI_API_KEY_STORAGE_KEY)).toBe("AIza-session-key");
    expect(screen.queryByLabelText("Gemini API key")).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Toggle Gemini API key settings"));
    fireEvent.click(screen.getByRole("button", { name: "Clear API key" }));
    expect(window.sessionStorage.getItem(GEMINI_API_KEY_STORAGE_KEY)).toBeNull();
  });

  it("previews diff and applies valid JSON transform to Y.Text", async () => {
    window.sessionStorage.setItem(GEMINI_API_KEY_STORAGE_KEY, "k-test");
    const ctx = setupWorkspace("json", "data.json", '{\n  "user_name": "ada"\n}');
    const streamFn = makeFakeStream('```json\n{\n  "userName": "ada"\n}\n```');

    render(
      <AiAssistantDrawer
        workspaceDoc={ctx.workspaceDoc}
        activeDoc={ctx.activeDoc}
        readOnly={false}
        onCreateDoc={ctx.onCreateDoc}
        onClose={ctx.onClose}
        streamFn={streamFn}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Transform" }));
    fireEvent.click(screen.getByRole("button", { name: "Ask Gemini" }));

    await waitFor(() => {
      expect(screen.getByTestId("ai-response")).toHaveTextContent('"userName": "ada"');
    });

    fireEvent.click(screen.getByRole("button", { name: "Preview Diff" }));
    expect(screen.getByLabelText("Diff preview")).toHaveTextContent('- "user_name": "ada"');
    expect(screen.getByLabelText("Diff preview")).toHaveTextContent('+ "userName": "ada"');

    fireEvent.click(screen.getByRole("button", { name: "Apply to Document" }));
    expect(ctx.workspaceDoc.getDocumentText(ctx.docId)?.toString()).toBe(
      '{\n  "userName": "ada"\n}',
    );
  });

  it("rejects invalid JSON transform without mutating Y.Text", async () => {
    window.sessionStorage.setItem(GEMINI_API_KEY_STORAGE_KEY, "k-test");
    const original = '{"ok": true}';
    const ctx = setupWorkspace("json", "data.json", original);
    const streamFn = makeFakeStream("```json\n{invalid json}\n```");

    render(
      <AiAssistantDrawer
        workspaceDoc={ctx.workspaceDoc}
        activeDoc={ctx.activeDoc}
        readOnly={false}
        onCreateDoc={ctx.onCreateDoc}
        onClose={ctx.onClose}
        streamFn={streamFn}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Transform" }));
    fireEvent.click(screen.getByRole("button", { name: "Ask Gemini" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Apply to Document" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Apply to Document" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Cannot apply invalid JSON");
    expect(ctx.workspaceDoc.getDocumentText(ctx.docId)?.toString()).toBe(original);
  });

  it("creates and binds a JSON Schema document", async () => {
    window.sessionStorage.setItem(GEMINI_API_KEY_STORAGE_KEY, "k-test");
    const ctx = setupWorkspace("json", "user.json", '{"id": 1}');
    const schemaJson = '{"type":"object","properties":{"id":{"type":"number"}}}';
    const streamFn = makeFakeStream(`\`\`\`json\n${schemaJson}\n\`\`\``);

    render(
      <AiAssistantDrawer
        workspaceDoc={ctx.workspaceDoc}
        activeDoc={ctx.activeDoc}
        readOnly={false}
        onCreateDoc={ctx.onCreateDoc}
        onClose={ctx.onClose}
        streamFn={streamFn}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Infer Schema" }));
    fireEvent.click(screen.getByRole("button", { name: "Ask Gemini" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Create & Bind Schema" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Create & Bind Schema" }));
    expect(ctx.onCreateDoc).toHaveBeenCalledWith(
      "user.schema.json",
      "json",
      JSON.stringify(JSON.parse(schemaJson), null, 2),
    );
    const createdId = ctx.onCreateDoc.mock.results[0].value as string;
    expect(ctx.workspaceDoc.getSchemaDocId(ctx.docId)).toBe(createdId);
  });

  it("supports Markdown rewrite and Mermaid append", async () => {
    window.sessionStorage.setItem(GEMINI_API_KEY_STORAGE_KEY, "k-test");
    const ctx = setupWorkspace("markdown", "notes.md", "# Draft\n\nOld text.");
    const streamFn = makeFakeStream("```mermaid\nflowchart LR\n  A-->B\n```");

    render(
      <AiAssistantDrawer
        workspaceDoc={ctx.workspaceDoc}
        activeDoc={ctx.activeDoc}
        readOnly={false}
        onCreateDoc={ctx.onCreateDoc}
        onClose={ctx.onClose}
        streamFn={streamFn}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Mermaid" }));
    fireEvent.click(screen.getByRole("button", { name: "Ask Gemini" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Apply to Document" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Apply to Document" }));
    expect(ctx.workspaceDoc.getDocumentText(ctx.docId)?.toString()).toContain(
      "```mermaid\nflowchart LR\n  A-->B\n```",
    );
  });

  it("hides mutating actions in readOnly mode while allowing ask and copy", async () => {
    window.sessionStorage.setItem(GEMINI_API_KEY_STORAGE_KEY, "k-test");
    const ctx = setupWorkspace("json", "data.json", '{"a":1}');
    const streamFn = makeFakeStream('```json\n{"a":2}\n```');

    render(
      <AiAssistantDrawer
        workspaceDoc={ctx.workspaceDoc}
        activeDoc={ctx.activeDoc}
        readOnly={true}
        onCreateDoc={ctx.onCreateDoc}
        onClose={ctx.onClose}
        streamFn={streamFn}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Transform" }));
    fireEvent.click(screen.getByRole("button", { name: "Ask Gemini" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
    });

    expect(screen.queryByRole("button", { name: "Apply to Document" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save as New Document" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create & Bind Schema" })).not.toBeInTheDocument();
  });
});
