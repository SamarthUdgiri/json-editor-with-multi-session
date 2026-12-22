import { describe, expect, it } from "vitest";
import { buildStandaloneHtmlDocument } from "../../src/markdown/export.js";
import { renderMarkdownToSafeHtml } from "../../src/markdown/pipeline.js";

describe("markdown pipeline", () => {
  it("renders GFM tables, task lists, KaTeX math, data-source-line, and H1-H4 TOC", async () => {
    const markdown = [
      "# Title One",
      "",
      "Paragraph with inline math $E=mc^2$.",
      "",
      "## Section Two",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "### Sub Section",
      "",
      "- [x] Completed task",
      "- [ ] Open task",
      "",
      "#### Deep Heading",
      "",
      "##### Ignored H5",
      "",
      "###### Ignored H6",
      "",
      "$$",
      "\\frac{a}{b}",
      "$$",
    ].join("\n");

    const { html, toc } = await renderMarkdownToSafeHtml(markdown);

    // GFM table
    expect(html).toContain('<table data-source-line="7">');
    expect(html).toContain("<th>Col A</th>");
    expect(html).toContain("<td>1</td>");

    // GFM task list
    expect(html).toContain('class="contains-task-list"');
    expect(html).toContain('class="task-list-item"');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("checked");

    // KaTeX inline & display math
    expect(html).toContain('class="katex"');
    expect(html).toContain('class="katex-display"');
    expect(html).toContain("E=mc^2");

    // data-source-line annotations on block elements
    expect(html).toContain('data-source-line="1"');
    expect(html).toContain('data-source-line="3"');
    expect(html).toContain('data-source-line="7"');

    // H1-H4 TOC extraction (H5/H6 excluded)
    expect(toc).toHaveLength(4);
    expect(toc.map((h) => ({ depth: h.depth, text: h.text, line: h.line }))).toEqual([
      { depth: 1, text: "Title One", line: 1 },
      { depth: 2, text: "Section Two", line: 5 },
      { depth: 3, text: "Sub Section", line: 11 },
      { depth: 4, text: "Deep Heading", line: 16 },
    ]);
    for (const heading of toc) {
      expect(heading.id.length).toBeGreaterThan(0);
      expect(html).toContain(`id="${heading.id}"`);
    }
  });

  it("deduplicates repeated heading IDs in TOC", async () => {
    const markdown = "# Overview\n\n## Overview\n\n### Overview\n";
    const { html, toc } = await renderMarkdownToSafeHtml(markdown);

    expect(toc).toHaveLength(3);
    const ids = toc.map((h) => h.id);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) {
      expect(html).toContain(`id="${id}"`);
    }
  });

  it("strips XSS vectors while preserving KaTeX classes and language-mermaid blocks (Review Focus #3)", async () => {
    const markdown = [
      "<script>alert(1)</script>",
      "",
      '<img src=x onerror="alert(1)">',
      "",
      "[x](javascript:alert(1))",
      "",
      "[y](JaVaScRiPt:alert(1))",
      "",
      "[z](data:text/html,<script>alert(1)</script>)",
      "",
      "[v](vbscript:msgbox(1))",
      "",
      "![bad](javascript:alert(1))",
      "",
      "Inline math $x^2 + y^2 = z^2$ survives.",
      "",
      "```mermaid",
      "graph TD",
      "  A[Start] --> B[End]",
      "```",
    ].join("\n");

    const { html } = await renderMarkdownToSafeHtml(markdown);

    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror");
    expect(html).not.toMatch(/javascript:/i);
    expect(html).not.toMatch(/vbscript:/i);
    expect(html).not.toContain("data:text/html");
    expect(html).toContain("<a>x</a>");
    expect(html).toContain("<a>y</a>");
    expect(html).toContain("<a>z</a>");
    expect(html).toContain("<a>v</a>");
    expect(html).toContain('class="katex"');
    expect(html).toContain('class="language-mermaid"');
    expect(html).toContain("graph TD");
  });

  it("lazy-loads Shiki to syntax highlight fenced code blocks while leaving mermaid untouched", async () => {
    const markdown = [
      "```ts",
      "const answer: number = 42;",
      "```",
      "",
      "```mermaid",
      "sequenceDiagram",
      "  Alice->>Bob: Hi",
      "```",
    ].join("\n");

    const { html } = await renderMarkdownToSafeHtml(markdown, { theme: "dark" });

    expect(html).toContain("shiki");
    expect(html).toContain("const");
    expect(html).toContain("42");
    expect(html).toContain('class="language-mermaid"');
  });

  it("falls back cleanly for unknown fenced code block languages", async () => {
    const markdown = "```nonexistent-lang-xyz\nhello world\n```";
    const { html } = await renderMarkdownToSafeHtml(markdown);

    expect(html).toContain('class="language-nonexistent-lang-xyz"');
    expect(html).toContain("hello world");
  });
});

describe("buildStandaloneHtmlDocument", () => {
  it("emits complete self-contained HTML without executing unescaped scripts", () => {
    const maliciousTitle = "Doc </title><script>alert(1)</script>";
    const bodyWithXss =
      '<h1>Safe Heading</h1><p>Text</p><script>alert(2)</script><img src="https://example.com/a.png" onerror="alert(3)"><a href="javascript:alert(4)">bad</a>';

    const doc = buildStandaloneHtmlDocument(maliciousTitle, bodyWithXss, "dark");

    expect(doc).toContain("<!DOCTYPE html>");
    expect(doc).toContain('<html lang="en" class="dark">');
    expect(doc).toContain("&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(doc).toContain("<h1>Safe Heading</h1>");
    expect(doc).not.toContain("<script");
    expect(doc).not.toContain("onerror");
    expect(doc).not.toContain("javascript:");
  });

  it("supports light theme class and styles", () => {
    const doc = buildStandaloneHtmlDocument("Light Notes", "<p>Hello</p>", "light");

    expect(doc).toContain('<html lang="en" class="light">');
    expect(doc).toContain("<title>Light Notes</title>");
    expect(doc).toContain("<p>Hello</p>");
    expect(doc).toContain('<meta name="referrer" content="no-referrer" />');
  });

  it("preserves external link rel/target hardening and avoids double user-content- IDs", async () => {
    const { html } = await renderMarkdownToSafeHtml(
      "# Heading\n\n[External](https://example.com/docs)",
    );
    const doc = buildStandaloneHtmlDocument("Export", html, "dark");

    expect(doc).toContain('id="user-content-heading"');
    expect(doc).not.toContain("user-content-user-content-");
    expect(doc).toContain('target="_blank"');
    expect(doc).toContain('rel="noopener noreferrer"');
  });

  it("strips disallowed inline CSS properties like position: fixed on span", async () => {
    const { html } = await renderMarkdownToSafeHtml(
      '<span style="position: fixed; color: red">hi</span>',
    );
    expect(html).not.toContain("position");
    expect(html).not.toContain("fixed");
  });
});
