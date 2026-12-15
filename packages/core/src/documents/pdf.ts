/**
 * PDF layout: raw positioned text runs -> blocks in reading order.
 *
 * - runs on one baseline become a line; wide horizontal gaps split a line into
 *   segments (cells or columns);
 * - a page whose lines consistently split at one gutter into two long segments is
 *   read as two columns (left column first);
 * - consecutive lines with aligned segments become a table (a row may leave cells of
 *   the first row's columns empty);
 * - larger-than-body lines become headings, bullet/number prefixes become lists,
 *   and close lines merge into paragraphs (de-hyphenated);
 * - each page starts with a `[page N]` marker; image-only pages are reported as
 *   scanned; their text comes from OCR only when OCR is on (see ocr.ts).
 */
import type { DocBlock } from "./blocks.js";
import type { RawPdf, RawPdfItem, RawPdfPage } from "./pdf-raw.js";

interface Segment { x0: number; x1: number; text: string }
interface Line { y: number; h: number; x0: number; x1: number; segments: Segment[] }

const median = (xs: number[]): number => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

function buildLines(items: RawPdfItem[]): Line[] {
  const runs = items.filter((it) => it.s.length > 0).sort((a, b) => b.y - a.y || a.x - b.x);
  const groups: RawPdfItem[][] = [];
  for (const it of runs) {
    const g = groups[groups.length - 1];
    const ref = g?.[0];
    if (g && ref && Math.abs(ref.y - it.y) <= 0.45 * Math.max(ref.h, it.h)) g.push(it);
    else groups.push([it]);
  }
  const lines: Line[] = [];
  for (const g of groups) {
    g.sort((a, b) => a.x - b.x);
    const h = Math.max(...g.map((i) => i.h));
    const segments: Segment[] = [];
    let cur: Segment | null = null;
    let prevEnd = -Infinity;
    for (const it of g) {
      // Whitespace runs (PDF.js emits one spanning each gap) carry no text; the gap
      // itself decides between a space and a segment break.
      if (!it.s.trim()) continue;
      const gap = it.x - prevEnd;
      if (!cur || gap > 1.8 * h) {
        cur = { x0: it.x, x1: it.x + it.w, text: it.s };
        segments.push(cur);
      } else {
        const needsSpace = gap > 0.15 * h && !/\s$/.test(cur.text) && !/^\s/.test(it.s);
        cur.text += (needsSpace ? " " : "") + it.s;
        cur.x1 = Math.max(cur.x1, it.x + it.w);
      }
      prevEnd = Math.max(prevEnd, it.x + it.w);
    }
    for (const s of segments) s.text = s.text.replace(/\s+/g, " ").trim();
    const kept = segments.filter((s) => s.text);
    if (!kept.length) continue;
    lines.push({ y: g[0]!.y, h, x0: kept[0]!.x0, x1: kept[kept.length - 1]!.x1, segments: kept });
  }
  return lines;
}

/** The gutter x of a two-column page, or null. */
function twoColumnGutter(lines: Line[], page: RawPdfPage): number | null {
  if (lines.length < 6) return null;
  const pairs = lines.filter((l) => l.segments.length === 2 && l.segments.every((s) => s.text.length >= 20));
  if (pairs.length < Math.max(3, lines.length * 0.3)) return null;
  const g = median(pairs.map((l) => (l.segments[0]!.x1 + l.segments[1]!.x0) / 2));
  if (g < page.width * 0.3 || g > page.width * 0.7) return null;
  const crossing = lines.filter((l) => l.segments.some((s) => s.x0 < g - 2 && s.x1 > g + 2)).length;
  return crossing <= lines.length * 0.15 ? g : null;
}

function orderedLines(page: RawPdfPage): Line[] {
  const lines = buildLines(page.items);
  const g = twoColumnGutter(lines, page);
  if (g === null) return lines;
  // Lines spanning the gutter (titles, footers) keep their position relative to the
  // columns: those above the first column line go first, the rest after.
  const left = page.items.filter((i) => i.x + i.w / 2 < g);
  const right = page.items.filter((i) => i.x + i.w / 2 >= g);
  const L = buildLines(left);
  const R = buildLines(right);
  const spanning = L.filter((l) => l.x1 > g + 2);
  const leftOnly = L.filter((l) => !spanning.includes(l));
  const top = leftOnly[0]?.y ?? Infinity;
  const head = spanning.filter((l) => l.y > top);
  const tail = spanning.filter((l) => l.y <= top);
  return [...head, ...leftOnly, ...R, ...tail];
}

function sameColumn(s: Segment, t: Segment, tol: number): boolean {
  return Math.abs(s.x0 - t.x0) <= tol || Math.abs(s.x1 - t.x1) <= tol ||
    (t.x0 < s.x1 && s.x0 < t.x1); // overlapping column ranges
}

function aligned(a: Line, b: Line): boolean {
  if (a.segments.length !== b.segments.length || a.segments.length < 2) return false;
  const tol = 2.5 * Math.max(a.h, b.h);
  return a.segments.every((s, j) => sameColumn(s, b.segments[j]!, tol));
}

/**
 * Map each segment of `b` to a column of `head` (a table's widest row), in order and
 * one segment per column: rows with empty cells have fewer segments. Returns the
 * cells (empty strings for missing ones) or null when `b` does not fit the columns.
 */
function fitColumns(head: Line, b: Line): string[] | null {
  if (head.segments.length < 3 || b.segments.length < 2 || b.segments.length > head.segments.length) return null;
  const tol = 2.5 * Math.max(head.h, b.h);
  const cells: string[] = head.segments.map(() => "");
  let col = 0;
  for (const t of b.segments) {
    while (col < head.segments.length && !sameColumn(head.segments[col]!, t, tol)) col++;
    if (col >= head.segments.length) return null;
    cells[col++] = t.text;
  }
  return cells;
}
const BULLET = /^([•◦▪▫‣⁃●○■□–\-*])\s+/;
const NUMBERED = /^(\d{1,3}|[a-z])[.)]\s+/i;

function pageBlocks(lines: Line[], bodyH: number): DocBlock[] {
  const blocks: DocBlock[] = [];
  let i = 0;
  let para: { text: string; last: Line } | null = null;
  let list: Extract<DocBlock, { type: "list" }> | null = null;
  let listLast: Line | null = null;
  const flush = () => {
    if (para) blocks.push({ type: "paragraph", text: para.text });
    para = null;
    if (list) blocks.push(list);
    list = null;
  };
  while (i < lines.length) {
    const line = lines[i]!;
    // Table: a run of >= 2 aligned multi-segment lines.
    let j = i;
    const rows: string[][] = [line.segments.map((s) => s.text)];
    while (j + 1 < lines.length) {
      const next = lines[j + 1]!;
      const cells = aligned(line, next) ? next.segments.map((s) => s.text) : fitColumns(line, next);
      // Rows of a table sit close together (no paragraph-sized gaps).
      if (!cells || lines[j]!.y - next.y > 3 * Math.max(lines[j]!.h, next.h)) break;
      rows.push(cells);
      j++;
    }
    if (j > i) {
      flush();
      blocks.push({ type: "table", rows });
      i = j + 1;
      continue;
    }
    const text = line.segments.map((s) => s.text).join(" ");
    const big = bodyH > 0 && line.h >= bodyH * 1.25 && text.length <= 120;
    if (big) {
      flush();
      blocks.push({ type: "heading", level: line.h >= bodyH * 1.7 ? 1 : 2, text });
      i++;
      continue;
    }
    const b = BULLET.exec(text);
    const n = b ? null : NUMBERED.exec(text);
    if (b || n) {
      if (para) { blocks.push({ type: "paragraph", text: para.text }); para = null; }
      const ordered = Boolean(n);
      if (list && list.ordered !== ordered) { blocks.push(list); list = null; }
      list ??= { type: "list", ordered, items: [] };
      list.items.push({ text: text.slice((b ?? n)![0].length), level: 0 });
      listLast = line;
      i++;
      continue;
    }
    const prev = para?.last ?? null;
    const close = prev !== null && prev.y - line.y <= 1.75 * Math.max(prev.h, line.h) && prev.y > line.y &&
      Math.abs(prev.h - line.h) <= 0.2 * Math.max(prev.h, line.h);
    if (list && !para) {
      // A wrapped list item continues on the next close line; anything else ends the list.
      const items = list.items;
      const lastItem = items[items.length - 1]!;
      if (listLast && listLast.y - line.y <= 1.75 * Math.max(listLast.h, line.h) && listLast.y > line.y) {
        lastItem.text += " " + text;
        listLast = line;
        i++;
        continue;
      }
      blocks.push(list);
      list = null;
    }
    if (para && close) {
      para.text = /[A-Za-z]-$/.test(para.text) && /^[a-z]/.test(text) ? para.text.slice(0, -1) + text : `${para.text} ${text}`;
      para.last = line;
    } else {
      if (para) blocks.push({ type: "paragraph", text: para.text });
      para = { text, last: line };
    }
    i++;
  }
  flush();
  return blocks;
}

export interface PdfLayout {
  blocks: DocBlock[];
  scannedPages: number[];
}

/** OCR text -> paragraphs (blank lines split paragraphs; single newlines join lines). */
function ocrBlocks(text: string): DocBlock[] {
  return text.split(/\n\s*\n/).map((p) => p.split("\n").map((l) => l.trim()).filter(Boolean).join(" "))
    .filter(Boolean).map((t) => ({ type: "paragraph", text: t }));
}

/** Lay out pages; `ocrText` (page -> recognised text) fills image-only pages. */
export function layoutPdf(raw: RawPdf, ocrText: Map<number, string> = new Map()): PdfLayout {
  const perPage = raw.pages.map(orderedLines);
  const bodyH = median(perPage.flat().flatMap((l) => Array(Math.max(1, Math.round(l.segments.reduce((a, s) => a + s.text.length, 0) / 20))).fill(l.h) as number[]));
  const blocks: DocBlock[] = [];
  const scannedPages: number[] = [];
  raw.pages.forEach((page, idx) => {
    const lines = perPage[idx]!;
    const chars = lines.reduce((a, l) => a + l.segments.reduce((b, s) => b + s.text.length, 0), 0);
    blocks.push({ type: "page", label: `page ${idx + 1}` });
    if (chars < 10 && page.images > 0) {
      scannedPages.push(idx + 1);
      const ocr = ocrText.get(idx + 1);
      if (ocr !== undefined && ocr.trim()) {
        blocks.push({ type: "note", text: "Text recovered by OCR (image-only page)" }, ...ocrBlocks(ocr));
        return;
      }
      blocks.push({ type: "paragraph", text: "(image-only page: no extractable text; OCR not performed)" });
      return;
    }
    blocks.push(...pageBlocks(lines, bodyH));
  });
  return { blocks, scannedPages };
}
