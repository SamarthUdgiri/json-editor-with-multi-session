import type { Element, Root } from "hast";
import { fromHtmlIsomorphic } from "hast-util-from-html-isomorphic";
import { sanitize } from "hast-util-sanitize";
import { toHtml } from "hast-util-to-html";
import { visit } from "unist-util-visit";
import { hardenExternalLinks, markdownSanitizeSchema } from "./pipeline.js";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sanitizeHtmlBody(bodyHtml: string): string {
  const fragment = fromHtmlIsomorphic(bodyHtml, { fragment: true });
  const safeTree = sanitize(fragment, markdownSanitizeSchema) as Root;
  visit(safeTree, "element", (node: Element) => {
    if (
      typeof node.properties?.id === "string" &&
      node.properties.id.startsWith("user-content-user-content-")
    ) {
      node.properties.id = node.properties.id.slice("user-content-".length);
    }
  });
  hardenExternalLinks(safeTree);
  return toHtml(safeTree);
}

const STANDALONE_STYLES = `
:root,
html.dark {
  color-scheme: dark;
  --bg-canvas: #0b0e14;
  --bg-surface: #111622;
  --bg-elevated: #171e2e;
  --border-subtle: #252f45;
  --text-primary: #e6edf7;
  --text-secondary: #9aa7bd;
  --accent-primary: #38bdf8;
}

html.light {
  color-scheme: light;
  --bg-canvas: #f8fafc;
  --bg-surface: #ffffff;
  --bg-elevated: #f1f5f9;
  --border-subtle: #e2e8f0;
  --text-primary: #0f172a;
  --text-secondary: #475569;
  --accent-primary: #0284c7;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  padding: 2.5rem 1.5rem;
  background-color: var(--bg-canvas);
  color: var(--text-primary);
  font-family: "Inter", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  line-height: 1.7;
}

main.markdown-body {
  max-width: 52rem;
  margin: 0 auto;
  background-color: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: 0.75rem;
  padding: 2rem 2.5rem;
}

h1, h2, h3, h4, h5, h6 {
  margin-top: 1.6em;
  margin-bottom: 0.6em;
  line-height: 1.3;
  font-weight: 600;
}

h1:first-child, h2:first-child {
  margin-top: 0;
}

h1, h2 {
  padding-bottom: 0.3em;
  border-bottom: 1px solid var(--border-subtle);
}

a {
  color: var(--accent-primary);
  text-decoration: none;
}

a:hover {
  text-decoration: underline;
}

code {
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.9em;
  background-color: var(--bg-elevated);
  padding: 0.15em 0.35em;
  border-radius: 0.25rem;
}

pre {
  background-color: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: 0.5rem;
  padding: 1rem;
  overflow-x: auto;
}

pre code {
  background: transparent;
  padding: 0;
}

blockquote {
  margin: 1rem 0;
  padding: 0.25rem 1rem;
  border-left: 3px solid var(--accent-primary);
  color: var(--text-secondary);
}

table {
  width: 100%;
  border-collapse: collapse;
  margin: 1.25rem 0;
}

th, td {
  border: 1px solid var(--border-subtle);
  padding: 0.5rem 0.75rem;
  text-align: left;
}

th {
  background-color: var(--bg-elevated);
  font-weight: 600;
}

ul.contains-task-list {
  list-style: none;
  padding-left: 0.25rem;
}

li.task-list-item input[type="checkbox"] {
  margin-right: 0.5rem;
}

hr {
  border: 0;
  border-top: 1px solid var(--border-subtle);
  margin: 2rem 0;
}

.katex-display {
  display: block;
  margin: 1em 0;
  text-align: center;
  overflow-x: auto;
}

.katex-mathml {
  position: absolute;
  clip: rect(1px, 1px, 1px, 1px);
  padding: 0;
  border: 0;
  height: 1px;
  width: 1px;
  overflow: hidden;
}

@media print {
  body {
    background: #ffffff;
    color: #000000;
    padding: 0;
  }
  main.markdown-body {
    border: none;
    background: #ffffff;
    padding: 0;
    max-width: none;
  }
}
`;

export function buildStandaloneHtmlDocument(
  title: string,
  bodyHtml: string,
  theme: "dark" | "light",
): string {
  const safeTheme = theme === "light" ? "light" : "dark";
  const safeTitle = escapeHtml(title.trim() || "Untitled Document");
  const safeBody = sanitizeHtmlBody(bodyHtml);

  return `<!DOCTYPE html>
<html lang="en" class="${safeTheme}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="referrer" content="no-referrer" />
  <title>${safeTitle}</title>
  <style>${STANDALONE_STYLES}</style>
</head>
<body>
  <main class="markdown-body">
    ${safeBody}
  </main>
</body>
</html>
`;
}
