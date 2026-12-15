/**
 * Legacy Office binaries -> blocks, from the OLE2 container (see cfb.ts):
 *
 * - .doc (Word 97-2003): text from the piece table (CLX) of the WordDocument
 *   stream, field codes dropped and field results kept, table cells from cell
 *   marks. Paragraph styles are not read, so there are no headings.
 * - .xls (Excel 97-2003, BIFF8): every visible worksheet as a table; shared
 *   strings (SST + CONTINUE), numbers, RK/MULRK, booleans, cached formula results,
 *   and dates as ISO from the workbook's FORMAT/XF records and DATEMODE.
 * - .ppt (PowerPoint 97-2003): text atoms per slide from SlideListWithText
 *   (slides and notes); master-slide placeholder text is skipped.
 *
 * Older generations (Word 6/95, Excel 5/95 BIFF5, PowerPoint 95) and OLE files
 * without one of these streams are reported as "unsupported legacy format".
 * Encrypted files are reported as ENCRYPTED. Every reader is bounded by the
 * cooperative deadline and the row/column/sheet caps.
 */
import type { DocBlock } from "./blocks.js";
import { openCfb, summaryInfo, type CfbArchive } from "./cfb.js";
import type { OoxmlResult } from "./docx.js";
import { DocumentError, type OfficeKind } from "./types.js";
import { builtinDateFormat, formatExcelNumber } from "./xl-dates.js";
import { gridToTable, type SheetLimits } from "./xlsx.js";
import type { Deadline } from "./xml.js";

const unsupported = (what: string): DocumentError =>
  new DocumentError(`unsupported legacy format: ${what}`, "UNSUPPORTED");

/** The legacy kind an OLE container holds, from its stream names (null when none). */
export function legacyKindOf(cfb: CfbArchive): Extract<OfficeKind, "doc" | "xls" | "ppt"> | null {
  if (cfb.has("WordDocument")) return "doc";
  if (cfb.has("Workbook") || cfb.has("Book")) return "xls";
  if (cfb.has("PowerPoint Document")) return "ppt";
  return null;
}

/** Throw the right DocumentError for an OLE file that is not a parseable legacy document. */
export function rejectOle(cfb: CfbArchive): never {
  if (cfb.has("EncryptedPackage") || cfb.has("EncryptionInfo")) {
    throw new DocumentError("document is encrypted (password-protected Office file)", "ENCRYPTED");
  }
  throw unsupported(`OLE compound file without a Word, Excel or PowerPoint stream (${cfb.names.slice(0, 5).join(", ") || "no streams"})`);
}

export function parseLegacy(kind: "doc" | "xls" | "ppt", bytes: Uint8Array, deadline: Deadline, lim: SheetLimits & { maxPages: number }): OoxmlResult {
  const cfb = openCfb(bytes);
  const meta = summaryInfo(cfb.read("\u0005SummaryInformation"));
  const r = kind === "doc" ? parseDoc(cfb, deadline) : kind === "xls" ? parseXls(cfb, deadline, lim) : parsePpt(cfb, deadline, lim.maxPages);
  return { ...meta, ...r };
}

// ---------------------------------------------------------------------------
// Word 97-2003
// ---------------------------------------------------------------------------

/** Windows-1252 for 0x80-0x9F (the rest of the byte range is Latin-1). */
const CP1252: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6,
  0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c,
  0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a,
  0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};
const cp1252 = (bytes: Buffer): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(CP1252[b] ?? b);
  return s;
};

/** The main-document text of a Word 97+ file, via the piece table. */
function wordText(wd: Buffer, table: Buffer | null): string {
  const ccpText = wd.readInt32LE(0x4c);
  if (ccpText < 0) throw new Error("negative text length");
  const fcClx = wd.readUInt32LE(0x1a2);
  const lcbClx = wd.readUInt32LE(0x1a6);
  if (!table || lcbClx === 0) {
    // No piece table: one 8-bit run from fcMin.
    const fcMin = wd.readUInt32LE(0x18);
    return cp1252(wd.subarray(fcMin, Math.min(wd.length, fcMin + ccpText)));
  }
  if (fcClx + lcbClx > table.length) throw new Error("piece table is outside the table stream");
  let p = fcClx;
  const end = fcClx + lcbClx;
  // Skip Prc entries (0x01 + cbGrpprl) to reach the Pcdt (0x02).
  while (p < end && table[p] === 0x01) p += 3 + table.readUInt16LE(p + 1);
  if (table[p] !== 0x02) throw new Error("no piece table (Pcdt) in the CLX");
  const lcb = table.readUInt32LE(p + 1);
  const plc = p + 5;
  if (plc + lcb > table.length || lcb < 4) throw new Error("corrupt piece table");
  const n = Math.floor((lcb - 4) / 12);
  const parts: string[] = [];
  let total = 0;
  for (let i = 0; i < n && total < ccpText; i++) {
    const cpStart = table.readUInt32LE(plc + i * 4);
    const cpEnd = table.readUInt32LE(plc + (i + 1) * 4);
    if (cpEnd < cpStart) throw new Error("corrupt piece boundaries");
    const want = Math.min(cpEnd, ccpText) - cpStart;
    if (want <= 0) continue;
    const fcRaw = table.readUInt32LE(plc + (n + 1) * 4 + i * 8 + 2);
    const compressed = (fcRaw & 0x40000000) !== 0;
    if (compressed) {
      const at = (fcRaw & 0x3fffffff) >>> 1;
      parts.push(cp1252(wd.subarray(at, Math.min(wd.length, at + want))));
    } else {
      parts.push(wd.toString("utf16le", fcRaw, Math.min(wd.length, fcRaw + want * 2)));
    }
    total += want;
  }
  return parts.join("");
}

/** Word control characters -> paragraphs and tables. */
export function wordTextToBlocks(raw: string, deadline: Deadline): DocBlock[] {
  const blocks: DocBlock[] = [];
  let para = "";
  let lastWasCellEnd = false;
  let row: string[] = [];
  let rows: string[][] = [];
  const fields: Array<"code" | "result"> = [];
  const flushTable = () => {
    if (row.length) { rows.push(row); row = []; }
    if (rows.length) blocks.push({ type: "table", rows: rows.map((r) => r.map((c) => c.trim())) });
    rows = [];
  };
  const endParagraph = () => {
    flushTable();
    const t = para.replace(/[ \t]+/g, " ").trim();
    if (t) blocks.push({ type: "paragraph", text: t });
    para = "";
  };
  for (let i = 0; i < raw.length; i++) {
    if ((i & 0xffff) === 0 && deadline.passed) break;
    const ch = raw[i]!;
    if (ch === "\u0013") { fields.push("code"); continue; }
    if (ch === "\u0014") { if (fields.length) fields[fields.length - 1] = "result"; continue; }
    if (ch === "\u0015") { fields.pop(); continue; }
    if (fields.includes("code")) continue;
    if (ch === "\u0007") {
      // A cell mark; a second one straight after ends the row.
      if (lastWasCellEnd && para === "") {
        rows.push(row);
        row = [];
        lastWasCellEnd = false;
      } else {
        row.push(para);
        para = "";
        lastWasCellEnd = true;
      }
      continue;
    }
    if (ch === "\r" || ch === "\f" || ch === "\u000e") {
      if (row.length || rows.length) {
        // A paragraph inside a cell (multi-paragraph cell) keeps building the cell;
        // a paragraph after a finished row ends the table.
        if (row.length && !lastWasCellEnd) { para += "\n"; continue; }
      }
      lastWasCellEnd = false;
      endParagraph();
      continue;
    }
    lastWasCellEnd = false;
    if (ch === "\u000b") para += "\n";
    else if (ch === "\u001e") para += "-";
    else if (ch === " ") para += " ";
    else if (ch === "\t") para += "\t";
    else if (ch < " " || ch === "\u001f") continue; // objects, footnote refs, optional hyphens
    else para += ch;
  }
  if (row.length) { rows.push(row); row = []; }
  endParagraph();
  return blocks;
}

function parseDoc(cfb: CfbArchive, deadline: Deadline): Omit<OoxmlResult, "title" | "author"> {
  const wd = cfb.read("WordDocument");
  if (!wd || wd.length < 0x1aa) throw new Error("WordDocument stream is too short");
  if (wd.readUInt16LE(0) !== 0xa5ec) throw unsupported("Word document with an unknown header");
  const nFib = wd.readUInt16LE(2);
  if (nFib < 0x00c1) throw unsupported(`Word 6/95 document (nFib ${nFib})`);
  const flags = wd.readUInt16LE(0x0a);
  if (flags & 0x0100) throw new DocumentError("Word document is encrypted (password required)", "ENCRYPTED");
  const table = cfb.read(flags & 0x0200 ? "1Table" : "0Table");
  const blocks = wordTextToBlocks(wordText(wd, table), deadline);
  return { blocks, truncated: deadline.passed ? ["time"] : [] };
}

// ---------------------------------------------------------------------------
// Excel 97-2003 (BIFF8)
// ---------------------------------------------------------------------------

interface BiffRecord { type: number; data: Buffer }

function* records(stream: Buffer, from: number): Generator<BiffRecord & { at: number }> {
  let p = from;
  while (p + 4 <= stream.length) {
    const type = stream.readUInt16LE(p);
    const len = stream.readUInt16LE(p + 2);
    if (p + 4 + len > stream.length) return;
    yield { type, data: stream.subarray(p + 4, p + 4 + len), at: p };
    p += 4 + len;
  }
}

/** A reader over a record and its CONTINUE records, for strings that span them. */
class ContinuedReader {
  private i = 0;
  private p = 0;
  constructor(private readonly parts: Buffer[]) {}
  private get cur(): Buffer { return this.parts[this.i] ?? Buffer.alloc(0); }
  private ensure(n: number): void {
    while (this.p + n > this.cur.length && this.i < this.parts.length - 1 && this.p >= this.cur.length) { this.i++; this.p = 0; }
    if (this.p + n > this.cur.length) throw new Error("truncated BIFF string");
  }
  u8(): number { this.ensure(1); return this.cur[this.p++]!; }
  u16(): number { this.ensure(2); const v = this.cur.readUInt16LE(this.p); this.p += 2; return v; }
  u32(): number { this.ensure(4); const v = this.cur.readUInt32LE(this.p); this.p += 4; return v; }
  skip(n: number): void {
    while (n > 0) {
      if (this.p >= this.cur.length) { if (this.i >= this.parts.length - 1) throw new Error("truncated BIFF record"); this.i++; this.p = 0; }
      const k = Math.min(n, this.cur.length - this.p);
      this.p += k;
      n -= k;
    }
  }
  /** XLUnicodeRichExtendedString (SST entry); characters may continue in the next part with a new flags byte. */
  sstString(): string {
    const cch = this.u16();
    let flags = this.u8();
    const runs = flags & 0x08 ? this.u16() : 0;
    const ext = flags & 0x04 ? this.u32() : 0;
    let out = "";
    let left = cch;
    while (left > 0) {
      if (this.p >= this.cur.length) {
        if (this.i >= this.parts.length - 1) throw new Error("truncated SST string");
        this.i++;
        this.p = 0;
        flags = (flags & ~0x01) | (this.cur[this.p++]! & 0x01);
      }
      const wide = flags & 0x01;
      const avail = Math.floor((this.cur.length - this.p) / (wide ? 2 : 1));
      const k = Math.min(left, avail);
      if (k === 0) throw new Error("truncated SST string");
      out += wide ? this.cur.toString("utf16le", this.p, this.p + k * 2) : this.cur.toString("latin1", this.p, this.p + k);
      this.p += k * (wide ? 2 : 1);
      left -= k;
    }
    this.skip(runs * 4 + ext);
    return out;
  }
}

/** XLUnicodeString (16-bit count) or ShortXLUnicodeString (8-bit count) at `at`. */
function biffString(d: Buffer, at: number, shortCount = false): { s: string; end: number } {
  const cch = shortCount ? d[at]! : d.readUInt16LE(at);
  let p = at + (shortCount ? 1 : 2);
  const flags = d[p++]!;
  if (flags & 0x08) p += 2;
  if (flags & 0x04) p += 4;
  const wide = flags & 0x01;
  const s = wide ? d.toString("utf16le", p, p + cch * 2) : d.toString("latin1", p, p + cch);
  return { s, end: p + cch * (wide ? 2 : 1) };
}

/** RkNumber -> number. */
function rk(v: number): number {
  let n: number;
  if (v & 0x02) n = v >> 2;
  else {
    const b = Buffer.alloc(8);
    b.writeUInt32LE(0, 0);
    b.writeUInt32LE(v & 0xfffffffc, 4);
    n = b.readDoubleLE(0);
  }
  return v & 0x01 ? n / 100 : n;
}

const numText = (n: number): string => (Number.isInteger(n) ? String(n) : String(Math.round(n * 1e10) / 1e10));

function parseXls(cfb: CfbArchive, deadline: Deadline, lim: SheetLimits): Omit<OoxmlResult, "title" | "author"> {
  const wb = cfb.read("Workbook");
  if (!wb) {
    if (cfb.has("Book")) throw unsupported("Excel 5/95 workbook (BIFF5)");
    throw new Error("no Workbook stream");
  }
  const first = records(wb, 0).next().value;
  if (!first || first.type !== 0x0809 || first.data.length < 4) throw new Error("Workbook stream does not start with BOF");
  const version = first.data.readUInt16LE(0);
  if (version !== 0x0600) throw unsupported(`Excel workbook BIFF version 0x${version.toString(16)} (only BIFF8 / Excel 97-2003 is read)`);

  let date1904 = false;
  const formats = new Map<number, string>();
  const xfFormat: number[] = [];
  const sheets: Array<{ name: string; pos: number; visible: boolean; worksheet: boolean }> = [];
  let sst: string[] = [];
  const all = [...records(wb, 0)];
  for (let i = 0; i < all.length; i++) {
    const r = all[i]!;
    if (r.type === 0x000a) break; // EOF of the globals
    if (r.type === 0x002f) throw new DocumentError("Excel workbook is encrypted (password required)", "ENCRYPTED");
    if (r.type === 0x0022 && r.data.length >= 2) date1904 = r.data.readUInt16LE(0) === 1;
    else if (r.type === 0x041e && r.data.length >= 5) formats.set(r.data.readUInt16LE(0), biffString(r.data, 2).s);
    else if (r.type === 0x00e0 && r.data.length >= 4) xfFormat.push(r.data.readUInt16LE(2));
    else if (r.type === 0x0085 && r.data.length >= 8) {
      sheets.push({
        pos: r.data.readUInt32LE(0),
        visible: (r.data[4]! & 0x03) === 0,
        worksheet: r.data[5] === 0,
        name: biffString(r.data, 6, true).s,
      });
    } else if (r.type === 0x00fc && r.data.length >= 8) {
      const parts = [r.data.subarray(8)];
      while (all[i + 1]?.type === 0x003c) parts.push(all[++i]!.data);
      const total = r.data.readUInt32LE(4);
      const reader = new ContinuedReader(parts);
      sst = [];
      try {
        for (let k = 0; k < total && k < 5_000_000; k++) sst.push(reader.sstString());
      } catch {
        // A truncated table keeps the strings read so far.
      }
    }
  }
  const formatOf = (ixfe: number): string | undefined => {
    const id = xfFormat[ixfe];
    return id === undefined ? undefined : formats.get(id) ?? builtinDateFormat(id);
  };
  const num = (n: number, ixfe: number): string => formatExcelNumber(numText(n), formatOf(ixfe), date1904);

  const blocks: DocBlock[] = [];
  const truncated: OoxmlResult["truncated"] = [];
  const mark = (t: OoxmlResult["truncated"][number]) => { if (!truncated.includes(t)) truncated.push(t); };
  let extracted = 0;
  for (const sh of sheets) {
    if (!sh.visible || !sh.worksheet) continue;
    if (extracted >= lim.maxSheets) { mark("pages"); break; }
    if (deadline.passed) { mark("time"); break; }
    extracted++;
    const cells = new Map<number, Map<number, string>>();
    let maxRow = -1;
    let maxCol = -1;
    let pendingFormula: { rw: number; col: number } | null = null;
    const put = (rw: number, col: number, v: string) => {
      if (col >= lim.maxCols) { mark("cols"); return; }
      if (!v.trim()) return;
      let row = cells.get(rw);
      if (!row) {
        if (cells.size >= lim.maxRows) { mark("rows"); return; }
        row = new Map();
        cells.set(rw, row);
      }
      row.set(col, v.trim());
      if (rw > maxRow) maxRow = rw;
      if (col > maxCol) maxCol = col;
    };
    let n = 0;
    for (const r of records(wb, sh.pos)) {
      if (n++ === 0 && r.type !== 0x0809) break;
      if ((n & 0x3ff) === 0 && deadline.passed) { mark("time"); break; }
      const d = r.data;
      if (r.type === 0x000a) break;
      if (d.length < 6 && r.type !== 0x0207) continue;
      if (r.type === 0x00fd && d.length >= 10) put(d.readUInt16LE(0), d.readUInt16LE(2), sst[d.readUInt32LE(6)] ?? "");
      else if (r.type === 0x0203 && d.length >= 14) put(d.readUInt16LE(0), d.readUInt16LE(2), num(d.readDoubleLE(6), d.readUInt16LE(4)));
      else if (r.type === 0x027e && d.length >= 10) put(d.readUInt16LE(0), d.readUInt16LE(2), num(rk(d.readInt32LE(6)), d.readUInt16LE(4)));
      else if (r.type === 0x00bd && d.length >= 6) {
        const rw = d.readUInt16LE(0);
        const colFirst = d.readUInt16LE(2);
        const count = Math.floor((d.length - 6) / 6);
        for (let k = 0; k < count; k++) put(rw, colFirst + k, num(rk(d.readInt32LE(4 + k * 6 + 2)), d.readUInt16LE(4 + k * 6)));
      } else if (r.type === 0x0204 && d.length >= 9) put(d.readUInt16LE(0), d.readUInt16LE(2), biffString(d, 6).s);
      else if (r.type === 0x0205 && d.length >= 8) {
        if (d[7] === 0) put(d.readUInt16LE(0), d.readUInt16LE(2), d[6] ? "TRUE" : "FALSE");
      } else if (r.type === 0x0006 && d.length >= 20) {
        const rw = d.readUInt16LE(0);
        const col = d.readUInt16LE(2);
        if (d.readUInt16LE(12) === 0xffff) {
          const t = d[6];
          if (t === 0) pendingFormula = { rw, col };
          else if (t === 1) put(rw, col, d[8] ? "TRUE" : "FALSE");
        } else put(rw, col, num(d.readDoubleLE(6), d.readUInt16LE(4)));
      } else if (r.type === 0x0207 && pendingFormula) {
        put(pendingFormula.rw, pendingFormula.col, biffString(d, 0).s);
        pendingFormula = null;
      }
    }
    blocks.push({ type: "heading", level: 2, text: `Sheet: ${sh.name}` });
    if (maxRow < 0) {
      blocks.push({ type: "paragraph", text: "(empty sheet)" });
      continue;
    }
    const grid = [...cells.keys()].sort((a, b) => a - b).map((rw) => {
      const row = cells.get(rw)!;
      const width = Math.max(...row.keys()) + 1;
      return Array.from({ length: width }, (_, c) => row.get(c) ?? "");
    });
    blocks.push({ type: "table", rows: gridToTable(grid, maxCol) });
  }
  return { blocks, pages: sheets.filter((s) => s.worksheet).length, pagesExtracted: extracted, truncated };
}

// ---------------------------------------------------------------------------
// PowerPoint 97-2003
// ---------------------------------------------------------------------------

const RT_DOCUMENT = 0x03e8;
const RT_SLIDE_LIST = 0x0ff0;
const RT_SLIDE_PERSIST = 0x03f3;
const RT_TEXT_HEADER = 0x0f9f;
const RT_TEXT_CHARS = 0x0fa0;
const RT_TEXT_BYTES = 0x0fa8;
const RT_SLIDE = 0x03ee;
const RT_NOTES = 0x03f0;
const RT_MAIN_MASTER = 0x03f8;
const RT_HANDOUT = 0x0fc9;

interface PptText { type: number; text: string }

function parsePpt(cfb: CfbArchive, deadline: Deadline, maxSlides: number): Omit<OoxmlResult, "title" | "author"> {
  const doc = cfb.read("PowerPoint Document");
  if (!doc) throw new Error("no PowerPoint Document stream");
  const slides: PptText[][] = [];
  const notes: PptText[][] = [];
  const slideBoxes: PptText[][] = [];
  const noteBoxes: PptText[][] = [];
  let sawDocument = false;
  let steps = 0;
  /**
   * Walk records in [from, to). Inside the document container, SlideListWithText
   * holds placeholder text per SlidePersistAtom. Slide (0x03EE) and Notes (0x03F0)
   * containers hold the text of free text boxes in their drawings (OfficeArt records
   * share the header layout, so the same walk descends into them). Master slides
   * (0x03F8) and handouts (0x0FC9) are skipped.
   */
  const walk = (from: number, to: number, list: PptText[][] | null, depth: number): void => {
    let p = from;
    let headerType = 4;
    while (p + 8 <= to) {
      if ((++steps & 0x3ff) === 0 && deadline.passed) return;
      if (depth > 32) return;
      const verInst = doc.readUInt16LE(p);
      const type = doc.readUInt16LE(p + 2);
      const len = doc.readUInt32LE(p + 4);
      const body = p + 8;
      const end = body + len;
      if (end > to || end < body) return;
      const container = (verInst & 0x0f) === 0x0f;
      const instance = verInst >> 4;
      if (type === RT_MAIN_MASTER || type === RT_HANDOUT) {
        // master placeholder text ("Click to edit Master title style") is not content
      } else if (depth === 0 && type === RT_DOCUMENT && container) {
        sawDocument = true;
        walk(body, end, null, 1);
      } else if (depth === 0 && (type === RT_SLIDE || type === RT_NOTES) && container) {
        const boxes = type === RT_SLIDE ? slideBoxes : noteBoxes;
        boxes.push([]);
        walk(body, end, boxes, 1);
      } else if (type === RT_SLIDE_LIST && container && list === null && depth >= 1) {
        // instance 0 = slides, 1 = master slides (skipped), 2 = notes.
        if (instance === 0) walk(body, end, slides, depth + 1);
        else if (instance === 2) walk(body, end, notes, depth + 1);
      } else if (list) {
        if (type === RT_SLIDE_PERSIST) list.push([]);
        else if (type === RT_TEXT_HEADER && len >= 4) headerType = doc.readUInt32LE(body);
        else if ((type === RT_TEXT_CHARS || type === RT_TEXT_BYTES) && list.length) {
          const text = type === RT_TEXT_CHARS ? doc.toString("utf16le", body, end) : doc.toString("latin1", body, end);
          list[list.length - 1]!.push({ type: headerType, text: text.replace(/\r/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "") });
          headerType = 4;
        } else if (container) walk(body, end, list, depth + 1);
      }
      p = end;
    }
  };
  walk(0, doc.length, null, 0);
  // Free text boxes join their slide by order (the persist directory is not read).
  slideBoxes.forEach((box, i) => { if (box.length) (slides[i] ??= []).push(...box); });
  noteBoxes.forEach((box, i) => { if (box.length && !(notes[i]?.length)) notes[i] = box; });
  if (!sawDocument) throw unsupported("PowerPoint file without a 97-2003 document container (PowerPoint 95 or older?)");

  const blocks: DocBlock[] = [];
  const truncated: OoxmlResult["truncated"] = [];
  const n = Math.min(slides.length, maxSlides);
  if (slides.length > maxSlides) truncated.push("pages");
  for (let i = 0; i < n; i++) {
    const texts = slides[i]!;
    const title = texts.find((t) => t.type === 0 || t.type === 6)?.text.replace(/\s+/g, " ").trim();
    blocks.push({ type: "heading", level: 2, text: title ? `Slide ${i + 1}: ${title}` : `Slide ${i + 1}` });
    for (const t of texts) {
      if ((t.type === 0 || t.type === 6) && t.text.replace(/\s+/g, " ").trim() === title) continue;
      const lines = t.text.split("\n").map((l) => l.trim()).filter(Boolean);
      if (lines.length > 1) blocks.push({ type: "list", ordered: false, items: lines.map((text) => ({ text, level: 0 })) });
      else if (lines.length === 1) blocks.push({ type: "paragraph", text: lines[0]! });
    }
    for (const t of notes[i] ?? []) {
      const text = t.text.replace(/\s+/g, " ").trim();
      if (text) blocks.push({ type: "note", text: `Notes: ${text}` });
    }
  }
  if (deadline.passed) truncated.push("time");
  return { blocks, pages: slides.length, pagesExtracted: n, truncated };
}
