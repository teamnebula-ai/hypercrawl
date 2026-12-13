/** XLSX (SpreadsheetML) -> one markdown table per sheet, capped in rows and columns. */
import type { DocBlock } from "./blocks.js";
import type { OoxmlResult } from "./docx.js";
import type { ZipArchive } from "./zip.js";
import { Deadline, attr, child, coreProps, findAll, kids, parseXml, relationships, textOf, type XNode } from "./xml.js";

/** "AB12" -> zero-based column index 27. */
export function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/i.exec(ref)?.[0]?.toUpperCase() ?? "";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function sharedStrings(xml: string | null): string[] {
  if (!xml) return [];
  return findAll(parseXml(xml), "si").map((si) => {
    // Rich text: concatenate runs; skip phonetic (ruby) runs.
    const runs = kids(si).filter((k) => k.name === "r" || k.name === "t");
    return runs.map((r) => (r.name === "t" ? textOf(r) : textOf(child(r, "t")))).join("");
  });
}

function cellValue(c: XNode, strings: string[]): string {
  const t = attr(c, "t");
  if (t === "inlineStr") return textOf(child(c, "is"));
  const v = textOf(child(c, "v"));
  if (t === "s") return strings[Number(v)] ?? "";
  if (t === "b") return v === "1" ? "TRUE" : v === "0" ? "FALSE" : v;
  return v;
}

export interface SheetLimits {
  maxSheets: number;
  maxRows: number;
  maxCols: number;
}

export function parseXlsx(zip: ZipArchive, deadline: Deadline, lim: SheetLimits): OoxmlResult {
  const wbXml = zip.text("xl/workbook.xml");
  if (!wbXml) throw new Error("xlsx has no xl/workbook.xml");
  const rels = relationships(zip.text("xl/_rels/workbook.xml.rels"), "xl");
  const strings = sharedStrings(zip.text("xl/sharedStrings.xml"));
  const sheets = findAll(parseXml(wbXml), "sheet");
  const blocks: DocBlock[] = [];
  const truncated: OoxmlResult["truncated"] = [];
  const mark = (r: OoxmlResult["truncated"][number]) => { if (!truncated.includes(r)) truncated.push(r); };
  let extracted = 0;

  for (const sheet of sheets) {
    if (extracted >= lim.maxSheets) { mark("pages"); break; }
    if (deadline.passed) { mark("time"); break; }
    if (attr(sheet, "state") === "hidden" || attr(sheet, "state") === "veryHidden") continue;
    const name = attr(sheet, "name") ?? `Sheet ${extracted + 1}`;
    const target = rels.get(attr(sheet, "r:id") ?? "")?.target;
    const xml = target ? zip.text(target) : null;
    if (!xml) continue;
    extracted++;
    const grid: string[][] = [];
    let maxCol = -1;
    for (const row of findAll(parseXml(xml), "row")) {
      if (grid.length >= lim.maxRows) { mark("rows"); break; }
      if (deadline.passed) { mark("time"); break; }
      const cells: string[] = [];
      let next = 0;
      for (const c of kids(row).filter((k) => k.name === "c")) {
        const ref = attr(c, "r");
        const idx = ref ? columnIndex(ref) : next;
        next = idx + 1;
        if (idx >= lim.maxCols) { mark("cols"); continue; }
        if (idx < 0) continue;
        const v = cellValue(c, strings).trim();
        if (!v) continue;
        cells[idx] = v;
        if (idx > maxCol) maxCol = idx;
      }
      if (cells.some((v) => v)) grid.push(Array.from({ length: cells.length }, (_, i) => cells[i] ?? ""));
    }
    blocks.push({ type: "heading", level: 2, text: `Sheet: ${name}` });
    if (grid.length === 0) {
      blocks.push({ type: "paragraph", text: "(empty sheet)" });
      continue;
    }
    // Trim columns that are empty in every row.
    const width = maxCol + 1;
    const used = Array.from({ length: width }, (_, i) => grid.some((r) => (r[i] ?? "") !== ""));
    const rows = grid.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? "").filter((_, i) => used[i]));
    blocks.push({ type: "table", rows });
  }
  const props = coreProps(zip.text("docProps/core.xml"));
  return { blocks, ...props, pages: sheets.length, pagesExtracted: extracted, truncated };
}
