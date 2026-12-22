import type { Element, ElementContent, Root } from "hast";
import { toHtml } from "hast-util-to-html";
import { defaultSchema, type Schema } from "hast-util-sanitize";
import { toText } from "hast-util-to-text";
import rehypeKatex from "rehype-katex";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import type { BundledLanguage, Highlighter } from "shiki";
import { unified } from "unified";
import { visit } from "unist-util-visit";

export interface TocHeading {
  id: string;
  depth: number;
  text: string;
  line: number;
}

export interface RenderMarkdownOptions {
  theme?: "dark" | "light";
  highlightCode?: boolean;
}

export interface RenderMarkdownResult {
  html: string;
  toc: TocHeading[];
}

const SOURCE_LINE_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "table",
  "hr",
]);

const HEADING_DEPTH_BY_TAG: Record<string, number> = {
  h1: 1,
  h2: 2,
  h3: 3,
  h4: 4,
};

const SAFE_STYLE_PROP_NAMES =
  "(?:color|background-color|font-style|font-weight|font-size|text-decoration|top|bottom|left|right|margin|margin-top|margin-right|margin-bottom|margin-left|padding|padding-top|padding-right|padding-bottom|padding-left|width|min-width|height|vertical-align|border-bottom-width|border-top-width|border-color)";

const SAFE_INLINE_STYLE_REGEX = new RegExp(
  `^${SAFE_STYLE_PROP_NAMES}\\s*:\\s*[a-zA-Z0-9.\\-%\\s#,]+(\\s*;\\s*${SAFE_STYLE_PROP_NAMES}\\s*:\\s*[a-zA-Z0-9.\\-%\\s#,]+)*\\s*;?$`,
);

const SAFE_CLASS_TOKEN_REGEX = /^[a-zA-Z0-9_-]+$/;

const KATEX_MATHML_TAGS = [
  "math",
  "semantics",
  "mrow",
  "mi",
  "mo",
  "mn",
  "ms",
  "mtext",
  "mspace",
  "msup",
  "msub",
  "msubsup",
  "mfrac",
  "msqrt",
  "mroot",
  "mtable",
  "mtr",
  "mtd",
  "munder",
  "mover",
  "munderover",
  "mstyle",
  "mpadded",
  "menclose",
  "annotation",
  "annotation-xml",
  "mphantom",
  "mglyph",
  "merror",
] as const;

const KATEX_SVG_TAGS = ["svg", "path", "line", "rect", "g"] as const;

/**
 * Strict GitHub-style HAST sanitization schema extended solely for:
 * - `data-source-line` scroll-sync annotations
 * - KaTeX math markup (MathML, layout spans, safe numeric CSS properties, SVG paths)
 * - Shiki syntax-highlighted `<pre>` / `<span>` blocks (when re-sanitizing HTML exports)
 * - `language-*` fenced code blocks (including `language-mermaid`)
 */
export const markdownSanitizeSchema: Schema = {
  ...defaultSchema,
  strip: ["script", "style"],
  tagNames: [
    ...(defaultSchema.tagNames ?? []),
    ...KATEX_MATHML_TAGS,
    ...KATEX_SVG_TAGS,
  ],
  attributes: {
    ...defaultSchema.attributes,
    "*": [
      ...(defaultSchema.attributes?.["*"] ?? []),
      "dataSourceLine",
      "ariaHidden",
    ],
    span: [
      ["className", SAFE_CLASS_TOKEN_REGEX],
      ["style", SAFE_INLINE_STYLE_REGEX],
      "ariaHidden",
    ],
    pre: [
      ["className", SAFE_CLASS_TOKEN_REGEX],
      ["style", SAFE_INLINE_STYLE_REGEX],
      "tabIndex",
    ],
    code: [["className", /^language-./]],
    math: ["xmlns", "display"],
    annotation: ["encoding"],
    "annotation-xml": ["encoding"],
    mo: [
      "fence",
      "separator",
      "stretchy",
      "symmetric",
      "lspace",
      "rspace",
      "accent",
      "movablelimits",
      "minsize",
      "maxsize",
    ],
    mstyle: [
      "mathvariant",
      "mathsize",
      "mathcolor",
      "mathbackground",
      "scriptlevel",
      "displaystyle",
    ],
    mi: ["mathvariant"],
    mspace: ["width", "height", "depth"],
    mfrac: ["linethickness", "numalign", "denomalign", "bevelled"],
    mtable: [
      "columnalign",
      "rowalign",
      "columnspacing",
      "rowspacing",
      "columnlines",
      "rowlines",
      "frame",
      "framespacing",
      "equalrows",
      "equalcolumns",
      "displaystyle",
    ],
    mtd: ["columnalign", "rowalign", "columnspan", "rowspan"],
    mpadded: ["width", "height", "depth", "lspace", "voffset"],
    menclose: ["notation"],
    svg: [
      "xmlns",
      "width",
      "height",
      "viewBox",
      "preserveAspectRatio",
      ["className", SAFE_CLASS_TOKEN_REGEX],
    ],
    path: ["d", "fill", "stroke", "strokeWidth"],
    line: ["x1", "y1", "x2", "y2", "stroke", "strokeWidth"],
    rect: ["x", "y", "width", "height", "fill", "stroke", "strokeWidth"],
    g: ["fill", "stroke", "strokeWidth", "transform"],
  },
};

function rehypeSourceLine() {
  return (tree: Root) => {
    visit(tree, "element", (node: Element) => {
      if (!SOURCE_LINE_TAGS.has(node.tagName)) {
        return;
      }
      const line = node.position?.start.line;
      if (typeof line === "number" && line > 0) {
        node.properties ??= {};
        node.properties.dataSourceLine = String(line);
      }
    });
  };
}

function slugifyHeading(text: string): string {
  const base = text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return base || "section";
}

function extractTocAndAssignIds(tree: Root): TocHeading[] {
  const toc: TocHeading[] = [];
  const slugCounts = new Map<string, number>();

  visit(tree, "element", (node: Element) => {
    const depth = HEADING_DEPTH_BY_TAG[node.tagName];
    if (!depth) {
      return;
    }

    const text = toText(node).replace(/\s+/g, " ").trim();
    const baseSlug = slugifyHeading(text);
    const seen = slugCounts.get(baseSlug) ?? 0;
    slugCounts.set(baseSlug, seen + 1);

    const uniqueSlug = seen === 0 ? baseSlug : `${baseSlug}-${seen}`;
    const id = `user-content-${uniqueSlug}`;

    node.properties ??= {};
    node.properties.id = id;

    toc.push({
      id,
      depth,
      text,
      line: node.position?.start.line ?? 1,
    });
  });

  return toc;
}

export function hardenExternalLinks(tree: Root): void {
  visit(tree, "element", (node: Element) => {
    if (node.tagName !== "a") {
      return;
    }
    const href = node.properties?.href;
    if (typeof href === "string" && /^https?:\/\//i.test(href)) {
      node.properties.rel = ["noopener", "noreferrer"];
      node.properties.target = "_blank";
    }
  });
}

function extractCodeLanguage(codeNode: Element): string | null {
  const classList = codeNode.properties?.className;
  if (!Array.isArray(classList)) {
    return null;
  }
  for (const cls of classList) {
    if (typeof cls === "string" && cls.startsWith("language-")) {
      return cls.slice("language-".length).toLowerCase();
    }
  }
  return null;
}

let shikiModulePromise: Promise<typeof import("shiki")> | null = null;
let highlighterPromise: Promise<Highlighter> | null = null;

async function getLazyShiki(): Promise<{
  shiki: typeof import("shiki");
  highlighter: Highlighter;
}> {
  if (!shikiModulePromise) {
    shikiModulePromise = import("shiki");
  }
  const shiki = await shikiModulePromise;
  if (!highlighterPromise) {
    highlighterPromise = shiki.createHighlighter({
      themes: ["github-dark", "github-light"],
      langs: [],
      engine: shiki.createJavaScriptRegexEngine({ forgiving: true }),
    });
  }
  const highlighter = await highlighterPromise;
  return { shiki, highlighter };
}

interface HighlightCandidate {
  preNode: Element;
  codeText: string;
  lang: string;
}

function collectHighlightCandidates(tree: Root): HighlightCandidate[] {
  const candidates: HighlightCandidate[] = [];

  visit(tree, "element", (node: Element) => {
    if (node.tagName !== "pre" || node.children.length === 0) {
      return;
    }
    const firstChild = node.children[0];
    if (!firstChild || firstChild.type !== "element" || firstChild.tagName !== "code") {
      return;
    }
    const lang = extractCodeLanguage(firstChild);
    if (!lang || lang === "mermaid" || lang === "math") {
      return;
    }
    const codeText = toText(firstChild, { whitespace: "pre" });
    candidates.push({ preNode: node, codeText, lang });
  });

  return candidates;
}

async function applyShikiHighlighting(
  tree: Root,
  theme: "dark" | "light"
): Promise<void> {
  const candidates = collectHighlightCandidates(tree);
  if (candidates.length === 0) {
    return;
  }

  let shiki: typeof import("shiki");
  let highlighter: Highlighter;
  try {
    ({ shiki, highlighter } = await getLazyShiki());
  } catch {
    return;
  }

  const shikiTheme = theme === "light" ? "github-light" : "github-dark";

  for (const { preNode, codeText, lang } of candidates) {
    try {
      const loaded = highlighter.getLoadedLanguages();
      if (!loaded.includes(lang)) {
        const isBundled =
          Object.prototype.hasOwnProperty.call(shiki.bundledLanguages, lang) ||
          Object.prototype.hasOwnProperty.call(shiki.bundledLanguagesAlias, lang);
        if (!isBundled) {
          continue;
        }
        await highlighter.loadLanguage(lang as BundledLanguage);
      }

      const highlightedRoot = highlighter.codeToHast(codeText, {
        lang,
        theme: shikiTheme,
      });
      const highlightedPre = highlightedRoot.children.find(
        (child): child is Element =>
          child.type === "element" && child.tagName === "pre"
      );
      if (!highlightedPre) {
        continue;
      }

      const existingSourceLine = preNode.properties?.dataSourceLine;
      preNode.properties = {
        ...highlightedPre.properties,
        ...(existingSourceLine !== undefined
          ? { dataSourceLine: existingSourceLine }
          : {}),
      };
      preNode.children = highlightedPre.children as ElementContent[];
    } catch {
      // Unknown or failed language falls back cleanly to plain <pre><code>.
    }
  }
}

export async function renderMarkdownToSafeHtml(
  markdown: string,
  options?: RenderMarkdownOptions
): Promise<RenderMarkdownResult> {
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath)
    .use(remarkRehype)
    .use(rehypeSourceLine)
    .use(rehypeKatex, { maxSize: 10, maxExpand: 100 })
    .use(rehypeSanitize, markdownSanitizeSchema);

  const mdast = processor.parse(markdown);
  const hast = (await processor.run(mdast)) as Root;

  const toc = extractTocAndAssignIds(hast);
  hardenExternalLinks(hast);

  if (options?.highlightCode !== false) {
    await applyShikiHighlighting(hast, options?.theme ?? "light");
  }

  return {
    html: toHtml(hast),
    toc,
  };
}
