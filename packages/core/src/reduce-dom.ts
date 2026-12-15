import * as cheerio from "./cheerio.js";
import type { Element } from "domhandler";

const NOISE = ["script", "style", "noscript", "iframe", "svg"];
const KEEP_ATTRS = ["id", "class", "role", "aria-label", "slot", "name", "type", "href"];

// Landmark / list / table / form containers + headings — the skeleton a
// selector generator reasons about. Everything else is emitted only when it
// carries a kept attribute (see hasKeptAttr) or is a repeated-sibling head.
const STRUCTURAL = new Set([
  "header", "nav", "main", "article", "section", "aside", "footer",
  "ul", "ol", "li", "table", "tr", "form",
  "h1", "h2", "h3", "h4", "h5", "h6",
]);

// A parent with this many structurally-similar children gets collapsed to a
// single representative + a "… (×N similar)" marker.
const REPEAT_THRESHOLD = 3;

export function reduceDom(html: string, maxChars = 12000): string {
  const $ = cheerio.load(html);
  for (const sel of NOISE) $(sel).remove();
  const lines: string[] = [];
  let used = 0;
  $("body *").each((_, el) => {
    if (used >= maxChars) return false;
    const tag = (el as { tagName?: string }).tagName;
    if (!tag) return;
    const $el = $(el);
    const attrs: string[] = [];
    const raw = ($el.attr() ?? {}) as Record<string, string>;
    for (const a of KEEP_ATTRS) if (raw[a]) attrs.push(`${a}="${raw[a].slice(0, 80)}"`);
    for (const k of Object.keys(raw)) if (k.startsWith("data-")) attrs.push(`${k}="${(raw[k] ?? "").slice(0, 80)}"`);
    const text = $el.clone().children().remove().end().text().trim().replace(/\s+/g, " ").slice(0, 80);
    const line = `<${tag}${attrs.length ? " " + attrs.join(" ") : ""}>${text}`;
    // Skip an over-budget element and keep scanning — returning false here
    // would BREAK the whole iteration, silently dropping every later element
    // (incl. small ones that still fit) just because this one was too big.
    if (used + line.length + 1 > maxChars) return;
    lines.push(line);
    used += line.length + 1;
    return;
  });
  return lines.join("\n");
}

type DigestEntry = { depth: number; line: string };

/**
 * Hierarchy-aware DOM digest for tool generation. Where reduceDom flattens the
 * body into a truncated line list, this preserves nesting via indentation,
 * keeps structural/landmark/heading elements (plus anything carrying a kept
 * attribute), and COLLAPSES runs of structurally-similar siblings — a list of
 * <li>, a grid of <div class="card"> — into one representative followed by a
 * "… (×N similar)" marker. That repeated-item signal is the single most useful
 * thing for generating list/card extractor selectors, and it saves budget.
 *
 * Budget is enforced depth-first: the deepest (least-informative) nodes are
 * dropped before any top-level region, so the digest is never tail-cut such
 * that later landmark regions silently vanish.
 */
export function structuralDigest(html: string, maxChars = 12000): string {
  const $ = cheerio.load(html);
  for (const sel of NOISE) $(sel).remove();

  const entries: DigestEntry[] = [];

  const rawOf = (el: Element): Record<string, string> =>
    ($(el).attr() ?? {}) as Record<string, string>;

  const hasKeptAttr = (raw: Record<string, string>): boolean => {
    for (const a of KEEP_ATTRS) if (raw[a]) return true;
    for (const k of Object.keys(raw)) if (k.startsWith("data-")) return true;
    return false;
  };

  // tag + first class token: folds together <li>…</li> and <div class="card">…
  // runs while keeping distinct components (div.card vs div.banner) apart.
  const signatureOf = (tag: string, raw: Record<string, string>): string => {
    const first = (raw.class ?? "").trim().split(/\s+/)[0] ?? "";
    return `${tag}|${first}`;
  };

  const lineFor = (tag: string, raw: Record<string, string>, text: string, depth: number): string => {
    const attrs: string[] = [];
    for (const a of KEEP_ATTRS) if (raw[a]) attrs.push(`${a}="${raw[a].slice(0, 80)}"`);
    for (const k of Object.keys(raw)) if (k.startsWith("data-")) attrs.push(`${k}="${(raw[k] ?? "").slice(0, 80)}"`);
    return `${"  ".repeat(depth)}<${tag}${attrs.length ? " " + attrs.join(" ") : ""}>${text.slice(0, 80)}`;
  };

  const directText = (el: Element): string =>
    $(el).clone().children().remove().end().text().trim().replace(/\s+/g, " ");

  // Recurse over a parent's element children. `depth` is the indentation for
  // emitted children; it only advances through nodes we actually print, so the
  // digest reflects structural nesting rather than raw wrapper-div depth.
  const walk = (parent: Element | null, depth: number): void => {
    const kids = (parent ? $(parent).children() : $("body").children()).toArray() as Element[];
    // Element children only (NOISE was stripped document-wide above; the guard
    // stays defensive). Collapse operates on CONTIGUOUS runs of the same
    // signature, so two separate same-signature runs — or a run split by a
    // differently-classed item (a featured/ad card) — each surface on their
    // own instead of the later run(s) being folded into the first by a global
    // sibling count (which silently dropped everything after the first run).
    const els = kids.filter((el) => el.tagName && !NOISE.includes(el.tagName));

    let i = 0;
    while (i < els.length) {
      const el = els[i]!;
      const tag = el.tagName;
      const raw = rawOf(el);
      const s = signatureOf(tag, raw);

      // Extend the contiguous run of identical-signature siblings.
      let j = i + 1;
      while (j < els.length && signatureOf(els[j]!.tagName, rawOf(els[j]!)) === s) j++;
      const runLen = j - i;

      if (runLen >= REPEAT_THRESHOLD) {
        entries.push({ depth, line: lineFor(tag, raw, directText(el), depth) });
        walk(el, depth + 1); // expand ONE representative so its fields are visible
        entries.push({ depth, line: `${"  ".repeat(depth)}… (×${runLen} similar)` });
        i = j;
        continue;
      }

      // Short run: emit each element under the normal structural/kept-attr gate.
      for (let k = i; k < j; k++) {
        const e = els[k]!;
        const eraw = rawOf(e);
        const emit = STRUCTURAL.has(e.tagName) || hasKeptAttr(eraw);
        if (emit) entries.push({ depth, line: lineFor(e.tagName, eraw, directText(e), depth) });
        walk(e, emit ? depth + 1 : depth);
      }
      i = j;
    }
  };

  walk(null, 0);

  // Depth-first budget: while over maxChars, drop the deepest node. Ties break
  // to the LAST occurrence so earlier top-level regions survive — the removal
  // order is deepest-and-latest first, never a flat tail cut.
  let total = entries.reduce((acc, e) => acc + e.line.length, 0) + Math.max(0, entries.length - 1);
  while (total > maxChars && entries.length > 0) {
    let idx = 0;
    let maxDepth = -1;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e && e.depth >= maxDepth) {
        maxDepth = e.depth;
        idx = i;
      }
    }
    const nBefore = entries.length;
    const removed = entries.splice(idx, 1)[0];
    if (!removed) break;
    total -= removed.line.length + (nBefore >= 2 ? 1 : 0);
  }

  const out = entries.map((e) => e.line).join("\n");
  // Final guard for the pathological single-line-over-budget case.
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}
