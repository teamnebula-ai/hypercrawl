/** XLSX (SpreadsheetML) -> one markdown table per sheet, capped in rows and columns. */
import type { DocBlock } from "./blocks.js";
import type { OoxmlResult } from "./docx.js";
import type { ZipArchive } from "./zip.js";
import { builtinDateFormat, formatExcelNumber } from "./xl-dates.js";
import { Deadline, attr, child, coreProps, find, findAll, kids, parseXml, relationships, textOf, type XNode } from "./xml.js";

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

/** Cell style index -> number format code (built-in date codes or the workbook's own). */
export function cellFormats(stylesXml: string | null): string[] {
  if (!stylesXml) return [];
  const root = parseXml(stylesXml);
  const custom = new Map<number, string>();
  for (const f of findAll(find(root, "numFmts"), "numFmt")) {
    const id = Number(attr(f, "numFmtId"));
    const code = attr(f, "formatCode");
    if (Number.isInteger(id) && code !== undefined) custom.set(id, code);
  }
  return findAll(find(root, "cellXfs"), "xf").map((xf) => {
    const id = Number(attr(xf, "numFmtId") ?? 0);
    return custom.get(id) ?? builtinDateFormat(id) ?? "";
  });
}

/** True when the workbook uses the 1904 date system. */
export function uses1904(workbookXml: string): boolean {
  const v = attr(find(parseXml(workbookXml), "workbookPr"), "date1904");
  return v === "1" || v === "true";
}

interface CellContext { strings: string[]; formats: string[]; date1904: boolean }

function cellValue(c: XNode, ctx: CellContext): string {
  const t = attr(c, "t");
  if (t === "inlineStr") return textOf(child(c, "is"));
  const v = textOf(child(c, "v"));
  if (t === "s") return ctx.strings[Number(v)] ?? "";
  if (t === "b") return v === "1" ? "TRUE" : v === "0" ? "FALSE" : v;
  if (t === undefined || t === "n") {
    const s = attr(c, "s");
    return s ? formatExcelNumber(v, ctx.formats[Number(s)], ctx.date1904) : v;
  }
  return v;
}

/** Rows of cells -> one table, dropping columns empty in every row (shared with XLS). */
export function gridToTable(grid: string[][], maxCol: number): string[][] {
  const width = maxCol + 1;
  const used = Array.from({ length: width }, (_, i) => grid.some((r) => (r[i] ?? "") !== ""));
  return grid.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? "").filter((_, i) => used[i]));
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
  const stylesTarget = [...rels.values()].find((r) => /\/styles$/.test(r.type))?.target ?? "xl/styles.xml";
  const ctx: CellContext = { strings, formats: cellFormats(zip.text(stylesTarget)), date1904: uses1904(wbXml) };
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
        const v = cellValue(c, ctx).trim();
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
    blocks.push({ type: "table", rows: gridToTable(grid, maxCol) });
  }
  const props = coreProps(zip.text("docProps/core.xml"));
  return { blocks, ...props, pages: sheets.length, pagesExtracted: extracted, truncated };
}
