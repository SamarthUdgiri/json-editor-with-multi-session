import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { MarkdownWorkbench } from "../../src/components/markdown/MarkdownWorkbench";

const mermaidMocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  parse: vi.fn(),
  render: vi.fn(),
}));

vi.mock("mermaid", () => ({
  default: mermaidMocks,
}));

const FORMAT_BUTTON_LABELS = [
  "Bold",
  "Italic",
  "Heading",
  "Code",
  "Link",
  "Table",
  "Task List",
  "Callout",
];

function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === "function") {
    return blob.text();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read blob"));
    reader.readAsText(blob);
  });
}

describe("MarkdownWorkbench", () => {
  beforeEach(() => {
    mermaidMocks.initialize.mockReset();
    mermaidMocks.parse.mockReset();
    mermaidMocks.render.mockReset();

    mermaidMocks.parse.mockImplementation(async (def: string) => {
      if (def.includes("INVALID_SYNTAX")) {
        throw new Error("Syntax error in text");
      }
      return { diagramType: "flowchart" };
    });

    mermaidMocks.render.mockImplementation(async (id: string, def: string) => ({
      svg: `<svg data-diagram-id="${id}" data-def="${def.slice(0, 20)}"><g></g></svg>`,
      bindFunctions: undefined,
    }));

    if (typeof Range !== "undefined" && !Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () =>
        ({
          length: 0,
          item: () => null,
          [Symbol.iterator]: function* () {},
        }) as unknown as DOMRectList;
    }

    if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }

    if (typeof CSS === "undefined") {
      vi.stubGlobal("CSS", {
        escape: (val: string) => val.replace(/[^a-zA-Z0-9_-]/g, "\\$&"),
      });
    } else if (typeof CSS.escape !== "function") {
      CSS.escape = (val: string) => val.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
    }
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function createDoc(initialMarkdown: string): {
    ydoc: Y.Doc;
    ytext: Y.Text;
    awareness: Awareness;
  } {
    const ydoc = new Y.Doc();
    const ytext = ydoc.getText("content");
    ytext.insert(0, initialMarkdown);
    const awareness = new Awareness(ydoc);
    return { ydoc, ytext, awareness };
  }

  it("renders Split mode by default and toggles between Split, Edit, and Preview modes", async () => {
    const { ytext, awareness } = createDoc("# Hello Split\n\nBody paragraph.");
    render(
      <MarkdownWorkbench
        ytext={ytext}
        docName="notes.md"
        awareness={awareness}
        readOnly={false}
        theme="dark"
      />,
    );

    const splitBtn = screen.getByRole("button", { name: /^split$/i });
    const editBtn = screen.getByRole("button", { name: /^edit$/i });
    const previewBtn = screen.getByRole("button", { name: /^preview$/i });

    expect(splitBtn).toHaveAttribute("aria-pressed", "true");
    expect(editBtn).toHaveAttribute("aria-pressed", "false");
    expect(previewBtn).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("markdown-editor-pane")).toBeInTheDocument();
    expect(screen.getByTestId("markdown-preview-pane")).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Hello Split" })).toBeInTheDocument();
    });

    // Switch to Edit mode
    fireEvent.click(editBtn);
    expect(editBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("markdown-editor-pane")).toBeInTheDocument();
    expect(screen.queryByTestId("markdown-preview-pane")).not.toBeInTheDocument();

    // Switch to Preview mode
    fireEvent.click(previewBtn);
    expect(previewBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByTestId("markdown-editor-pane")).not.toBeInTheDocument();
    expect(screen.getByTestId("markdown-preview-pane")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Hello Split" })).toBeInTheDocument();
    });

    // Back to Split mode
    fireEvent.click(splitBtn);
    expect(splitBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("markdown-editor-pane")).toBeInTheDocument();
    expect(screen.getByTestId("markdown-preview-pane")).toBeInTheDocument();
  });

  it("toggles collapsible Outline/TOC drawer (H1-H4) and jumps to clicked headings", async () => {
    const md = [
      "# Overview",
      "",
      "## Architecture",
      "",
      "### Details",
      "",
      "#### Edge Cases",
      "",
      "##### Excluded H5",
    ].join("\n");
    const { ytext, awareness } = createDoc(md);

    render(
      <MarkdownWorkbench
        ytext={ytext}
        docName="spec.md"
        awareness={awareness}
        readOnly={false}
        theme="dark"
      />,
    );

    const outlineBtn = screen.getByRole("button", { name: /outline/i });
    expect(outlineBtn).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("complementary", { name: /outline/i })).not.toBeInTheDocument();

    await waitFor(() => {
      expect(outlineBtn).toHaveTextContent("4");
    });

    fireEvent.click(outlineBtn);
    expect(outlineBtn).toHaveAttribute("aria-expanded", "true");

    const drawer = screen.getByRole("complementary", { name: /outline/i });
    expect(drawer).toBeInTheDocument();
    expect(drawer).toHaveTextContent("Overview");
    expect(drawer).toHaveTextContent("Architecture");
    expect(drawer).toHaveTextContent("Details");
    expect(drawer).toHaveTextContent("Edge Cases");
    expect(drawer).not.toHaveTextContent("Excluded H5");

    const scrollIntoViewSpy = vi.fn();
    const targetHeading = screen.getByRole("heading", { name: "Architecture" });
    targetHeading.scrollIntoView = scrollIntoViewSpy;

    fireEvent.click(screen.getByRole("button", { name: /H2\s*Architecture/i }));
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);

    // Close via drawer close button
    fireEvent.click(screen.getByRole("button", { name: /close outline/i }));
    expect(screen.queryByRole("complementary", { name: /outline/i })).not.toBeInTheDocument();
  });

  it("disables all formatting toolbar buttons when readOnly={true} and applies edits when readOnly={false}", () => {
    const { ytext, awareness } = createDoc("Initial line");
    const { rerender } = render(
      <MarkdownWorkbench
        ytext={ytext}
        docName="readonly.md"
        awareness={awareness}
        readOnly={true}
        theme="dark"
      />,
    );

    for (const label of FORMAT_BUTTON_LABELS) {
      const btn = screen.getByRole("button", { name: label });
      expect(btn).toBeDisabled();
    }
    expect(ytext.toString()).toBe("Initial line");

    // Re-render in editable mode
    rerender(
      <MarkdownWorkbench
        ytext={ytext}
        docName="readonly.md"
        awareness={awareness}
        readOnly={false}
        theme="dark"
      />,
    );

    for (const label of FORMAT_BUTTON_LABELS) {
      const btn = screen.getByRole("button", { name: label });
      expect(btn).toBeEnabled();
    }

    fireEvent.click(screen.getByRole("button", { name: "Bold" }));
    expect(ytext.toString()).toContain("**bold text**");

    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    expect(ytext.toString()).toContain("| Column 1 | Column 2 |");

    fireEvent.click(screen.getByRole("button", { name: "Callout" }));
    expect(ytext.toString()).toContain("> [!NOTE]");
  });

  it("renders sanitized preview with Mermaid diagrams and isolated per-diagram syntax error fallback", async () => {
    const md = [
      "# Diagrams",
      "",
      '<script>alert("xss")</script>',
      "",
      "Math: $E=mc^2$",
      "",
      "```mermaid",
      "graph TD",
      "  A --> B",
      "```",
      "",
      "```mermaid",
      "INVALID_SYNTAX --> ???",
      "```",
    ].join("\n");
    const { ytext, awareness } = createDoc(md);

    render(
      <MarkdownWorkbench
        ytext={ytext}
        docName="diagrams.md"
        awareness={awareness}
        readOnly={false}
        theme="dark"
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("mermaid-diagram")).toBeInTheDocument();
      expect(screen.getByTestId("mermaid-error-card")).toBeInTheDocument();
    });

    const preview = screen.getByLabelText("Markdown preview");
    expect(preview.innerHTML).not.toContain("<script");
    expect(preview.querySelector(".katex")).toBeInTheDocument();
    expect(preview.querySelector("[data-source-line]")).toBeInTheDocument();

    // Valid diagram rendered SVG while broken diagram rendered isolated fallback card
    expect(screen.getByTestId("mermaid-diagram").querySelector("svg")).toBeInTheDocument();
    const errorCard = screen.getByTestId("mermaid-error-card");
    expect(errorCard).toHaveTextContent(/mermaid syntax error/i);
    expect(errorCard).toHaveTextContent("Syntax error in text");
    expect(errorCard).toHaveTextContent("INVALID_SYNTAX --> ???");
  });

  it("exports .md, standalone .html, and triggers window.print() from the Export menu", async () => {
    const createdBlobs: Blob[] = [];
    const downloadedFiles: string[] = [];

    const createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return "blob:test-export";
    });
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", {
      ...window.URL,
      createObjectURL,
      revokeObjectURL,
    });

    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloadedFiles.push(this.download);
      });
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});

    const { ytext, awareness } = createDoc("# Export Title\n\nSome **content**.");

    render(
      <MarkdownWorkbench
        ytext={ytext}
        docName="report.md"
        awareness={awareness}
        readOnly={true}
        theme="light"
      />,
    );

    // Wait for initial async markdown preview render
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Export Title" })).toBeInTheDocument();
    });

    // Export menu remains usable in readOnly mode
    const exportBtn = screen.getByRole("button", { name: /export/i });
    expect(exportBtn).toBeEnabled();

    // 1. Export .md
    fireEvent.click(exportBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: /export markdown/i }));
    expect(anchorClickSpy).toHaveBeenCalledTimes(1);
    expect(downloadedFiles[0]).toBe("report.md");
    expect(await readBlobText(createdBlobs[0])).toBe("# Export Title\n\nSome **content**.");

    // 2. Export .html
    fireEvent.click(exportBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: /export html/i }));
    await waitFor(() => {
      expect(anchorClickSpy).toHaveBeenCalledTimes(2);
    });
    expect(downloadedFiles[1]).toBe("report.html");
    const exportedHtml = await readBlobText(createdBlobs[1]);
    expect(exportedHtml).toContain("<!DOCTYPE html>");
    expect(exportedHtml).toContain('<html lang="en" class="light">');
    expect(exportedHtml).toContain("<title>report.md</title>");
    expect(exportedHtml).toContain("Export Title");

    // 3. Print / Save as PDF
    fireEvent.click(exportBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: /print \/ save as pdf/i }));
    expect(printSpy).toHaveBeenCalledTimes(1);
  });

  it("synchronizes scroll between editor and preview via data-source-line in Split mode", async () => {
    const md = [
      "# Line 1",
      "",
      "Paragraph line 3",
      "",
      "## Line 5",
      "",
      "Paragraph line 7",
    ].join("\n");
    const { ytext, awareness } = createDoc(md);

    render(
      <MarkdownWorkbench
        ytext={ytext}
        docName="sync.md"
        awareness={awareness}
        readOnly={false}
        theme="dark"
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Line 5" })).toBeInTheDocument();
    });

    const previewPane = screen.getByTestId("markdown-preview-pane");
    const editorScroller = document.querySelector(".cm-scroller") as HTMLElement;
    expect(editorScroller).toBeInTheDocument();

    Object.defineProperty(editorScroller, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(editorScroller, "clientHeight", { value: 200, configurable: true });
    Object.defineProperty(previewPane, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(previewPane, "clientHeight", { value: 200, configurable: true });

    previewPane.getBoundingClientRect = () => ({ top: 0 } as DOMRect);
    const markers = previewPane.querySelectorAll<HTMLElement>("[data-source-line]");
    markers.forEach((el, idx) => {
      el.getBoundingClientRect = () => ({ top: idx * 200 } as DOMRect);
    });

    editorScroller.scrollTop = 40;
    fireEvent.scroll(editorScroller);
    expect(previewPane.scrollTop).toBeGreaterThan(0);

    // Also test bottom clamp
    editorScroller.scrollTop = 800;
    fireEvent.scroll(editorScroller);
    expect(previewPane.scrollTop).toBe(800);
  });
});
