/**
 * The HTML envelope a fetched document travels in through the HTML-shaped crawl
 * and acquire pipelines.
 *
 * - The body is a readable HTML rendering (headings, lists, tables), so callers that
 *   ask for raw HTML still get something sensible.
 * - A `<script type="application/json">` carries the extraction (markdown, metadata,
 *   tables). Hydration picks it up as an inline-json record, so a data intent with a
 *   needle finds text inside the document.
 * - `htmlToMarkdown` returns the extraction's own markdown (GFM tables, page
 *   markers) instead of re-deriving it, but only for envelopes stamped with this
 *   process's random nonce: a web page cannot forge one to smuggle hidden text.
 */
import { randomBytes } from "node:crypto";
import { cleanText, type DocBlock } from "./blocks.js";
import type { DocumentExtraction } from "./types.js";

const NONCE = randomBytes(12).toString("hex");
const MARK_ATTR = "data-hypercrawl-document";
const MARK = `${MARK_ATTR}="${NONCE}"`;
const SCRIPT_ID = "__HYPERCRAWL_DOCUMENT__";

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** JSON safe to embed in a script element (no `</script>`, no HTML comment openers). */
function scriptJson(v: unknown): string {
  return JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function blocksToHtml(blocks: DocBlock[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.type === "heading") out.push(`<h${Math.min(6, Math.max(1, b.level))}>${esc(cleanText(b.text))}</h${Math.min(6, Math.max(1, b.level))}>`);
    else if (b.type === "paragraph") out.push(`<p>${esc(cleanText(b.text)).replace(/\n/g, "<br>")}</p>`);
    else if (b.type === "note") out.push(`<blockquote>${esc(cleanText(b.text))}</blockquote>`);
    else if (b.type === "page") out.push(`<p><em>[${esc(b.label)}]</em></p>`);
    else if (b.type === "list") {
      const tag = b.ordered ? "ol" : "ul";
      out.push(`<${tag}>${b.items.map((i) => `<li>${esc(cleanText(i.text))}</li>`).join("")}</${tag}>`);
    } else if (b.type === "table") {
      out.push(`<table>${b.rows.map((r, ri) => `<tr>${r.map((c) => (ri === 0 ? `<th>${esc(cleanText(c))}</th>` : `<td>${esc(cleanText(c))}</td>`)).join("")}</tr>`).join("")}</table>`);
    }
  }
  return out.join("\n");
}

export interface DocumentEnvelopeData extends Omit<DocumentExtraction, "text"> {
  url?: string;
}

/** Wrap an extraction in the HTML envelope (see module doc). */
export function documentToHtml(doc: DocumentExtraction, blocks: DocBlock[], url?: string): string {
  const { text: _text, ...rest } = doc;
  const data: { document: DocumentEnvelopeData } = { document: { ...rest, ...(url ? { url } : {}) } };
  const title = doc.title ?? (url ? decodeURIComponent(url.split("/").pop() ?? "") : doc.kind.toUpperCase());
  return `<!DOCTYPE html><html ${MARK} data-document-kind="${doc.kind}"><head><meta charset="utf-8"><title>${esc(title)}</title>` +
    `<script type="application/json" id="${SCRIPT_ID}">${scriptJson(data)}</script></head>` +
    `<body><main>${blocksToHtml(blocks)}</main></body></html>`;
}

/** True when the HTML is a document envelope minted by this process. */
export function isDocumentHtml(html: string): boolean {
  return html.length > MARK.length && html.slice(0, 512).includes(MARK);
}

/** The extraction carried by an envelope minted by this process, or null. */
export function documentFromHtml(html: string): DocumentEnvelopeData | null {
  if (!isDocumentHtml(html)) return null;
  const start = html.indexOf(`id="${SCRIPT_ID}">`);
  if (start < 0) return null;
  const from = start + `id="${SCRIPT_ID}">`.length;
  const end = html.indexOf("</script>", from);
  if (end < 0) return null;
  try {
    const parsed = JSON.parse(html.slice(from, end)) as { document?: DocumentEnvelopeData };
    return parsed.document ?? null;
  } catch {
    return null;
  }
}
