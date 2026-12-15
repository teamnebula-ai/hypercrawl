/**
 * Deterministic generators for small PDF / DOCX / XLSX / PPTX fixtures, with their
 * gold text and tables. All content is original (written for these tests). Used by
 * the documents unit tests and the `documents` bench suite.
 *
 * Three small binary inputs live in ./files, because no generator here can stand in
 * for a real producer (all text in them was written for these tests):
 * - library-hours.doc: Word 97 binary written by macOS `textutil -convert doc`;
 * - deliveries.xls: BIFF8 workbook written by xlwt 1.3.0 (BSD) with date formats;
 * - harbour-scan-1200x388.gray.z: zlib-deflated 8-bit grey pixels of six lines of
 *   Times text rendered by CoreText, the "scan" in the OCR fixture.
 */
import { readFileSync } from "node:fs";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { openZip, writeZip } from "../zip.js";
import type { DocumentKind } from "../types.js";

export interface DocFixture {
  name: string;
  kind: DocumentKind;
  bytes: Buffer;
  /** Text spans that must appear (whitespace-normalised) in the extracted text. */
  goldText: string[];
  /** Tables that must be recovered (rows of cells, header first). */
  goldTables: string[][][];
  /** Spans whose relative order must be preserved (reading order). */
  goldOrder?: string[];
  scanned?: boolean;
  title?: string;
  author?: string;
  pages?: number;
  /** A needle a data intent should find. */
  needle?: string;
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

export interface PdfRun { x: number; y: number; size: number; text: string }
export interface PdfPageSpec {
  runs: PdfRun[];
  image?: boolean;
  /** A full-width 8-bit grey "scan" placed at the top of the page (OCR fixtures). */
  scan?: { width: number; height: number; gray: Uint8Array };
}

const pdfEsc = (s: string) => s.replace(/•/g, "\x95").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

/** A minimal PDF 1.4 with Helvetica text runs and optional image-only pages. */
export function makePdf(pages: PdfPageSpec[], info: { title?: string; author?: string } = {}): Buffer {
  const objects: Buffer[] = [];
  const add = (body: string | Buffer): number => {
    objects.push(typeof body === "string" ? Buffer.from(body, "latin1") : body);
    return objects.length;
  };
  const stream = (dict: string, data: Buffer): Buffer =>
    Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream", "latin1")]);

  const catalog = add("PLACEHOLDER");
  const pagesObj = add("PLACEHOLDER");
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  // 4x4 grey checkerboard, the "scan".
  const img = add(stream("/Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode",
    deflateSync(Buffer.from([0, 255, 0, 255, 255, 0, 255, 0, 0, 255, 0, 255, 255, 0, 255, 0]))));
  const kids: number[] = [];
  for (const p of pages) {
    let content = "";
    let scanRef = "";
    if (p.image) content += "q 500 0 0 700 50 50 cm /Im1 Do Q\n";
    if (p.scan) {
      const s = add(stream(`/Type /XObject /Subtype /Image /Width ${p.scan.width} /Height ${p.scan.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`,
        deflateSync(Buffer.from(p.scan.gray))));
      scanRef = ` /Scan ${s} 0 R`;
      const h = Math.round((540 * p.scan.height) / p.scan.width);
      content += `q 540 0 0 ${h} 36 ${756 - h} cm /Scan Do Q\n`;
    }
    for (const r of p.runs) content += `BT /F1 ${r.size} Tf ${r.x} ${r.y} Td (${pdfEsc(r.text)}) Tj ET\n`;
    const c = add(stream("", Buffer.from(content, "latin1")));
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${img} 0 R${scanRef} >> >> /Contents ${c} 0 R >>`));
  }
  objects[catalog - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesObj} 0 R >>`, "latin1");
  objects[pagesObj - 1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`, "latin1");
  const infoParts = [info.title ? `/Title (${pdfEsc(info.title)})` : "", info.author ? `/Author (${pdfEsc(info.author)})` : ""].filter(Boolean);
  const infoObj = infoParts.length ? add(`<< ${infoParts.join(" ")} >>`) : 0;

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  let offset = chunks[0]!.length;
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(offset);
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, "latin1"), o, Buffer.from("\nendobj\n", "latin1")]);
    chunks.push(b);
    offset += b.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`)].join("");
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R${infoObj ? ` /Info ${infoObj} 0 R` : ""} >>\nstartxref\n${offset}\n%%EOF\n`, "latin1"));
  return Buffer.concat(chunks);
}

/** Lay out paragraphs as wrapped lines from the top of a page; returns runs and next y. */
function flow(text: string, x: number, y: number, size: number, width: number): { runs: PdfRun[]; y: number } {
  const maxChars = Math.floor(width / (size * 0.5));
  const words = text.split(" ");
  const runs: PdfRun[] = [];
  let line = "";
  for (const w of words) {
    if ((line + " " + w).trim().length > maxChars && line) {
      runs.push({ x, y, size, text: line });
      y -= size * 1.3;
      line = w;
    } else line = (line + " " + w).trim();
  }
  if (line) { runs.push({ x, y, size, text: line }); y -= size * 1.3; }
  return { runs, y };
}

function tableRuns(rows: string[][], xs: number[], y: number, size: number): { runs: PdfRun[]; y: number } {
  const runs: PdfRun[] = [];
  for (const r of rows) {
    r.forEach((c, i) => runs.push({ x: xs[i]!, y, size, text: c }));
    y -= size * 1.6;
  }
  return { runs, y };
}

const REPORT_P1 = "The spring survey covered four growing regions and recorded soil moisture, canopy height and pest counts at every monitoring station along the river valley.";
const REPORT_P2 = "Stations in the northern terraces reported the earliest bloom, roughly nine days ahead of the ten year median, while the delta plots lagged behind after a cold April.";
const REPORT_P3 = "Orchard sensor batch 7731 exceeded its humidity tolerance twice during the second week and has been scheduled for recalibration before the summer harvest window opens.";
const REPORT_P4 = "Irrigation demand is expected to rise sharply in July, so the cooperative will stagger watering slots and publish a revised rota to members by the end of the month.";
const REPORT_TABLE = [
  ["Region", "Stations", "Yield (t)"],
  ["Northern Terraces", "14", "312.5"],
  ["River Delta", "9", "198.0"],
  ["Eastern Ridge", "11", "254.25"],
];

function reportPdf(): DocFixture {
  const p1: PdfRun[] = [{ x: 72, y: 720, size: 22, text: "Quarterly Field Report" }];
  let y = 684;
  for (const para of [REPORT_P1, REPORT_P2]) {
    const f = flow(para, 72, y, 11, 460);
    p1.push(...f.runs);
    y = f.y - 10;
  }
  p1.push({ x: 72, y, size: 15, text: "Station Summary" });
  y -= 26;
  const t = tableRuns(REPORT_TABLE, [72, 260, 400], y, 11);
  p1.push(...t.runs);
  y = t.y - 12;
  for (const b of ["Soil moisture held steady across all terraces", "Pest counts fell after the March release of predatory mites"]) {
    p1.push({ x: 72, y, size: 11, text: `• ${b}` });
    y -= 16;
  }
  const p2: PdfRun[] = [{ x: 72, y: 720, size: 15, text: "Observations" }];
  y = 690;
  for (const para of [REPORT_P3, REPORT_P4]) {
    const f = flow(para, 72, y, 11, 460);
    p2.push(...f.runs);
    y = f.y - 10;
  }
  return {
    name: "report.pdf",
    kind: "pdf",
    bytes: makePdf([{ runs: p1 }, { runs: p2 }], { title: "Quarterly Field Report", author: "Valley Growers Cooperative" }),
    goldText: ["Quarterly Field Report", REPORT_P1, REPORT_P2, "Station Summary",
      "Soil moisture held steady across all terraces", "Pest counts fell after the March release of predatory mites",
      "Observations", REPORT_P3, REPORT_P4, ...REPORT_TABLE.flat()],
    goldTables: [REPORT_TABLE],
    goldOrder: [REPORT_P1.slice(0, 40), REPORT_P2.slice(0, 40), "Station Summary", REPORT_P3.slice(0, 40), REPORT_P4.slice(0, 40)],
    title: "Quarterly Field Report",
    author: "Valley Growers Cooperative",
    pages: 2,
    needle: "batch 7731",
  };
}

const LEFT_COL = [
  "Tidal mills once lined the estuary, using the twice daily rise of the sea to turn heavy grinding stones for grain.",
  "Each mill impounded water behind a gate at high tide and released it through a wheel race as the tide fell away.",
];
const RIGHT_COL = [
  "Restoration volunteers rebuilt the last surviving wheel in 2019 from oak beams salvaged during a harbour dredge.",
  "Visitors can now watch the stones turn on open days, which are timed to coincide with the largest spring tides.",
];

function twoColumnPdf(): DocFixture {
  const runs: PdfRun[] = [{ x: 72, y: 730, size: 20, text: "Mills of the Estuary" }];
  let yl = 690;
  for (const p of LEFT_COL) { const f = flow(p, 72, yl, 10, 220); runs.push(...f.runs); yl = f.y - 8; }
  let yr = 690;
  for (const p of RIGHT_COL) { const f = flow(p, 330, yr, 10, 220); runs.push(...f.runs); yr = f.y - 8; }
  return {
    name: "two-column.pdf",
    kind: "pdf",
    bytes: makePdf([{ runs }]),
    goldText: ["Mills of the Estuary", ...LEFT_COL, ...RIGHT_COL],
    goldTables: [],
    goldOrder: [LEFT_COL[0]!.slice(0, 30), LEFT_COL[1]!.slice(0, 30), RIGHT_COL[0]!.slice(0, 30), RIGHT_COL[1]!.slice(0, 30)],
    pages: 1,
  };
}

function scannedPdf(): DocFixture {
  return {
    name: "scanned.pdf",
    kind: "pdf",
    bytes: makePdf([{ runs: [], image: true }, { runs: [], image: true }]),
    goldText: [],
    goldTables: [],
    scanned: true,
    pages: 2,
  };
}

// Helvetica advance widths (per 1000 em) for the characters the fixtures use.
const HELV: Record<string, number> = Object.fromEntries([
  ..."abdeghnopqu".split("").map((c) => [c, 556]), ["c", 500], ["f", 278], ["i", 222], ["j", 222], ["k", 500],
  ["l", 222], ["m", 833], ["r", 333], ["s", 500], ["t", 278], ["v", 500], ["w", 722], ["x", 500], ["y", 500], ["z", 500],
  ..."0123456789".split("").map((c) => [c, 556]), [",", 278], [".", 278], [" ", 278],
  ["M", 833], ["T", 611], ["R", 722], ["C", 722], ["N", 722],
]);
const helvWidth = (t: string, size: number): number => [...t].reduce((a, c) => a + (HELV[c] ?? 600), 0) * size / 1000;

/** One Tj per word at measured positions, as many PDF producers write text. */
function wordRuns(text: string, x: number, y: number, size: number): PdfRun[] {
  const runs: PdfRun[] = [];
  let at = x;
  for (const w of text.split(" ")) {
    runs.push({ x: Math.round(at * 100) / 100, y, size, text: w });
    at += helvWidth(w + " ", size);
  }
  return runs;
}

const LEDGER_INTRO = "Membership dues were collected from forty two households this season, and the boat shed repairs came in under the agreed estimate.";
const LEDGER_TABLE = [
  ["Item", "Budget", "Actual"],
  ["Boat shed roof", "1,200.00", "1,085.40"],
  ["Slipway winch", "650.00", ""],
  ["Safety boat fuel", "300.00", "312.75"],
];

/** Word-by-word text, right-aligned numbers, an empty cell, and a running footer. */
function ledgerPdf(): DocFixture {
  const runs: PdfRun[] = [{ x: 72, y: 740, size: 18, text: "Rowing Club Treasurer Notes" }];
  runs.push(...wordRuns("Membership dues were collected from forty two households this season,", 72, 705, 11));
  runs.push(...wordRuns("and the boat shed repairs came in under the agreed estimate.", 72, 690, 11));
  let y = 650;
  for (const row of LEDGER_TABLE) {
    runs.push({ x: 72, y, size: 11, text: row[0]! });
    // Right-align the numeric columns on x = 330 and x = 450.
    if (row[1]) runs.push({ x: 330 - helvWidth(row[1], 11), y, size: 11, text: row[1] });
    if (row[2]) runs.push({ x: 450 - helvWidth(row[2], 11), y, size: 11, text: row[2] });
    y -= 18;
  }
  runs.push(...wordRuns("The winch invoice is still outstanding and will be settled at the spring meeting.", 72, y - 14, 11));
  runs.push({ x: 72, y: 40, size: 8, text: "Treasurer notes, page 1" });
  return {
    name: "ledger.pdf",
    kind: "pdf",
    bytes: makePdf([{ runs }]),
    goldText: ["Rowing Club Treasurer Notes", LEDGER_INTRO, "The winch invoice is still outstanding and will be settled at the spring meeting.", ...LEDGER_TABLE.flat().filter(Boolean)],
    goldTables: [LEDGER_TABLE],
    goldOrder: ["Membership dues", "Boat shed roof", "The winch invoice"],
    pages: 1,
    needle: "1,085.40",
  };
}

export function manyPagesPdf(n = 30): Buffer {
  return makePdf(Array.from({ length: n }, (_, i) => ({ runs: [{ x: 72, y: 700, size: 12, text: `Ledger page ${i + 1} of ${n}: entries reconciled.` }] })));
}

// ---------------------------------------------------------------------------
// OOXML
// ---------------------------------------------------------------------------

const xmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS_W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const NS_R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

function coreXml(title: string, author: string): string {
  return `${XML}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${xmlEsc(title)}</dc:title><dc:creator>${xmlEsc(author)}</dc:creator></cp:coreProperties>`;
}

function contentTypes(overrides: Array<[string, string]>): string {
  return `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.map(([p, t]) => `<Override PartName="/${p}" ContentType="${t}"/>`).join("")}</Types>`;
}

function rels(list: Array<[string, string, string]>): string {
  return `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`).join("")}</Relationships>`;
}

const wRun = (t: string) => `<w:r><w:t xml:space="preserve">${xmlEsc(t)}</w:t></w:r>`;
const wPara = (t: string, style?: string, num?: { id: number; lvl: number }) =>
  `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ""}${num ? `<w:numPr><w:ilvl w:val="${num.lvl}"/><w:numId w:val="${num.id}"/></w:numPr>` : ""}</w:pPr>${
    // Split runs mid-sentence, as Word does, to exercise run joining.
    t.length > 20 ? wRun(t.slice(0, 12)) + wRun(t.slice(12)) : wRun(t)}</w:p>`;
const wTable = (rows: string[][]) =>
  `<w:tbl><w:tblPr/>${rows.map((r) => `<w:tr>${r.map((c) => `<w:tc><w:tcPr/>${wPara(c)}</w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`;

const MEMO_P1 = "This memo sets out the plan for moving the community library catalogue to the new lending system over the autumn term.";
const MEMO_P2 = "Volunteers will be trained in two evening sessions, and the old card index will stay available until every record has been checked.";
const MEMO_TABLE = [["Task", "Owner", "Due"], ["Export records", "Priya", "3 October"], ["Label returns shelf", "Tomasz", "10 October"], ["Pilot self checkout", "Amara", "24 October"]];

function memoDocx(): DocFixture {
  const styles = `${XML}<w:styles ${NS_W}><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style></w:styles>`;
  const numbering = `${XML}<w:numbering ${NS_W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`;
  const body = [
    wPara("Catalogue Migration Plan", "Title"),
    wPara("Background", "Heading1"),
    wPara(MEMO_P1),
    wPara(MEMO_P2),
    wPara("Priorities", "Heading2"),
    wPara("Keep the reading room open throughout", undefined, { id: 1, lvl: 0 }),
    wPara("Protect borrower privacy during export", undefined, { id: 1, lvl: 0 }),
    wPara("Freeze new acquisitions for one week", undefined, { id: 2, lvl: 0 }),
    wPara("Run the import in a single weekend", undefined, { id: 2, lvl: 0 }),
    wPara("Schedule", "Heading1"),
    wTable(MEMO_TABLE),
    wPara("Questions go to the steering group mailbox reference LIB-4410."),
  ].join("");
  const doc = `${XML}<w:document ${NS_W} ${NS_R}><w:body>${body}<w:sectPr/></w:body></w:document>`;
  const bytes = writeZip([
    { name: "[Content_Types].xml", data: contentTypes([["word/document.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"]]) },
    { name: "_rels/.rels", data: rels([["rId1", "officeDocument", "word/document.xml"]]) },
    { name: "word/document.xml", data: doc },
    { name: "word/styles.xml", data: styles },
    { name: "word/numbering.xml", data: numbering },
    { name: "docProps/core.xml", data: coreXml("Catalogue Migration Plan", "Library Steering Group") },
    { name: "docProps/app.xml", data: `${XML}<Properties><Pages>2</Pages></Properties>` },
  ]);
  return {
    name: "memo.docx",
    kind: "docx",
    bytes,
    goldText: ["Catalogue Migration Plan", "Background", MEMO_P1, MEMO_P2, "Priorities",
      "Keep the reading room open throughout", "Protect borrower privacy during export",
      "Freeze new acquisitions for one week", "Run the import in a single weekend", "Schedule",
      "Questions go to the steering group mailbox reference LIB-4410.", ...MEMO_TABLE.flat()],
    goldTables: [MEMO_TABLE],
    goldOrder: ["Background", MEMO_P1.slice(0, 30), "Priorities", "Schedule"],
    title: "Catalogue Migration Plan",
    author: "Library Steering Group",
    pages: 2,
    needle: "LIB-4410",
  };
}

const colName = (i: number): string => (i >= 26 ? colName(Math.floor(i / 26) - 1) : "") + String.fromCharCode(65 + (i % 26));

function sheetXml(rows: Array<Array<string | number>>, strings: string[], inline = false): string {
  const index = (s: string) => {
    let i = strings.indexOf(s);
    if (i < 0) { strings.push(s); i = strings.length - 1; }
    return i;
  };
  const rowXml = rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => {
    const ref = `${colName(ci)}${ri + 1}`;
    if (typeof v === "number") return `<c r="${ref}"><v>${v}</v></c>`;
    if (v === "") return "";
    return inline ? `<c r="${ref}" t="inlineStr"><is><t>${xmlEsc(v)}</t></is></c>` : `<c r="${ref}" t="s"><v>${index(v)}</v></c>`;
  }).join("")}</row>`).join("");
  return `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`;
}

export function makeXlsx(sheets: Array<{ name: string; rows: Array<Array<string | number>>; inline?: boolean }>, props = { title: "Workbook", author: "Bench" }): Buffer {
  const strings: string[] = [];
  const sheetFiles = sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s.rows, strings, s.inline) }));
  const sst = `${XML}<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">${strings.map((s) => `<si><t>${xmlEsc(s)}</t></si>`).join("")}</sst>`;
  const wb = `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ${NS_R}><sheets>${sheets.map((s, i) => `<sheet name="${xmlEsc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`;
  return writeZip([
    { name: "[Content_Types].xml", data: contentTypes([["xl/workbook.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"]]) },
    { name: "_rels/.rels", data: rels([["rId1", "officeDocument", "xl/workbook.xml"]]) },
    { name: "xl/workbook.xml", data: wb },
    { name: "xl/_rels/workbook.xml.rels", data: rels([...sheets.map((_, i): [string, string, string] => [`rId${i + 1}`, "worksheet", `worksheets/sheet${i + 1}.xml`]), [`rId${sheets.length + 1}`, "sharedStrings", "sharedStrings.xml"]]) },
    { name: "xl/sharedStrings.xml", data: sst },
    ...sheetFiles,
    { name: "docProps/core.xml", data: coreXml(props.title, props.author) },
  ]);
}

const STOCK = [["SKU", "Item", "On hand", "Unit price"], ["HX-100", "Brass hinge", 240, 1.85], ["HX-215", "Oak dowel 8mm", 1200, 0.12], ["HX-330", "Cabinet latch", 96, 4.5], ["HX-412", "Felt pad pack", 410, 2.25]];
const SUPPLIERS = [["Supplier", "Country", "Lead time (days)"], ["Northgate Fittings", "Norway", 21], ["Calder Timber", "Scotland", 14]];

function inventoryXlsx(): DocFixture {
  return {
    name: "inventory.xlsx",
    kind: "xlsx",
    bytes: makeXlsx([{ name: "Stock", rows: STOCK }, { name: "Suppliers", rows: SUPPLIERS, inline: true }], { title: "Workshop Inventory", author: "Stores Desk" }),
    goldText: ["Sheet: Stock", "Sheet: Suppliers", ...STOCK.flat().map(String), ...SUPPLIERS.flat().map(String)],
    goldTables: [STOCK.map((r) => r.map(String)), SUPPLIERS.map((r) => r.map(String))],
    title: "Workshop Inventory",
    author: "Stores Desk",
    pages: 2,
    needle: "HX-330",
  };
}

export function bigXlsx(rows = 1200, cols = 70): Buffer {
  return makeXlsx([{ name: "Readings", rows: Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => (r === 0 ? `col${c + 1}` : r * 1000 + c))) }]);
}

const NS_P = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' + NS_R;
const aParas = (lines: string[]) => lines.map((l) => `<a:p><a:r><a:rPr lang="en-GB"/><a:t>${xmlEsc(l)}</a:t></a:r></a:p>`).join("");
const pShape = (ph: string | null, lines: string[]) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="2" name="s"/><p:cNvSpPr/><p:nvPr>${ph ? `<p:ph type="${ph}"/>` : ""}</p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>${aParas(lines)}</p:txBody></p:sp>`;
const pTable = (rows: string[][]) =>
  `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="t"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><a:graphic><a:graphicData><a:tbl>${rows.map((r) => `<a:tr h="1">${r.map((c) => `<a:tc><a:txBody><a:bodyPr/>${aParas([c])}</a:txBody></a:tc>`).join("")}</a:tr>`).join("")}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
const slideXml = (shapes: string) => `${XML}<p:sld ${NS_P}><p:cSld><p:spTree>${shapes}</p:spTree></p:cSld></p:sld>`;
const notesXml = (text: string) => `${XML}<p:notes ${NS_P}><p:cSld><p:spTree>${pShape("body", [text])}</p:spTree></p:cSld></p:notes>`;

const DECK_TABLE = [["Route", "Riders per day", "Change"], ["Harbour Loop", "1840", "+6%"], ["Hill Express", "920", "-2%"]];

export function makePptx(slides: Array<{ title: string; body: string[]; table?: string[][]; notes?: string }>, props = { title: "Deck", author: "Bench" }): Buffer {
  const files: Array<{ name: string; data: string }> = [];
  slides.forEach((s, i) => {
    const n = i + 1;
    files.push({ name: `ppt/slides/slide${n}.xml`, data: slideXml(pShape("title", [s.title]) + (s.body.length ? pShape("body", s.body) : "") + (s.table ? pTable(s.table) : "")) });
    if (s.notes) {
      files.push({ name: `ppt/notesSlides/notesSlide${n}.xml`, data: notesXml(s.notes) });
      files.push({ name: `ppt/slides/_rels/slide${n}.xml.rels`, data: rels([["rId1", "notesSlide", `../notesSlides/notesSlide${n}.xml`]]) });
    }
  });
  const pres = `${XML}<p:presentation ${NS_P}><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join("")}</p:sldIdLst></p:presentation>`;
  return writeZip([
    { name: "[Content_Types].xml", data: contentTypes([["ppt/presentation.xml", "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"]]) },
    { name: "_rels/.rels", data: rels([["rId1", "officeDocument", "ppt/presentation.xml"]]) },
    { name: "ppt/presentation.xml", data: pres },
    { name: "ppt/_rels/presentation.xml.rels", data: rels(slides.map((_, i): [string, string, string] => [`rId${i + 1}`, "slide", `slides/slide${i + 1}.xml`])) },
    ...files,
    { name: "docProps/core.xml", data: coreXml(props.title, props.author) },
  ]);
}

function transitPptx(): DocFixture {
  const slides = [
    { title: "Ferry and Bus Ridership Review", body: ["Prepared for the transit board, winter session"], notes: "Open by thanking the depot staff for the data pull." },
    { title: "What Changed", body: ["Harbour Loop gained riders after the timetable change", "Hill Express lost riders during roadworks", "Night service pilot code NS-58 starts in March"], notes: "Mention that roadworks end in February." },
    { title: "Route Figures", body: [], table: DECK_TABLE },
  ];
  return {
    name: "transit.pptx",
    kind: "pptx",
    bytes: makePptx(slides, { title: "Ridership Review", author: "Transit Planning" }),
    goldText: [...slides.flatMap((s) => [s.title, ...s.body, ...(s.notes ? [s.notes] : [])]), ...DECK_TABLE.flat()],
    goldTables: [DECK_TABLE],
    goldOrder: ["Ferry and Bus Ridership Review", "What Changed", "Route Figures"],
    title: "Ridership Review",
    author: "Transit Planning",
    pages: 3,
    needle: "NS-58",
  };
}

/** The scored fixture set (one or more per format). */
export function documentFixtures(): DocFixture[] {
  return [reportPdf(), twoColumnPdf(), ledgerPdf(), scannedPdf(), memoDocx(), inventoryXlsx(), transitPptx(), ...legacyFixtures()];
}

// ---------------------------------------------------------------------------
// Phase 4 R7: OCR, Excel dates, zip64, legacy (OLE2) formats
// ---------------------------------------------------------------------------

const FILES = new URL("./files/", import.meta.url);
const fileBytes = (name: string): Buffer => readFileSync(new URL(name, FILES));

/** The six lines rendered into harbour-scan-1200x388.gray.z. */
export const HARBOUR_SCAN_LINES = [
  "Harbour Survey Notes",
  "The eastern breakwater was inspected on",
  "the morning of the ninth. Three cracked",
  "blocks were found near the lighthouse and",
  "marked for repair before the winter storms.",
  "Tide gauges read normal at every station.",
];

export function harbourScan(): { width: number; height: number; gray: Buffer } {
  return { width: 1200, height: 388, gray: inflateSync(fileBytes("harbour-scan-1200x388.gray.z")) };
}

/** A one-page scanned PDF whose only content is an image of text (OCR fixture). */
export function scannedTextPdf(): DocFixture {
  return {
    name: "harbour-scan.pdf",
    kind: "pdf",
    bytes: makePdf([{ runs: [], scan: harbourScan() }]),
    goldText: HARBOUR_SCAN_LINES,
    goldTables: [],
    scanned: true,
    pages: 1,
  };
}

/**
 * An XLSX whose sheet has one row per case: A = label (inline string), B = the value
 * cell styled with `fmt` (a built-in numFmtId or a custom format code). `date1904`
 * sets the workbook's 1904 date system. A case with `iso` writes a `t="d"` cell.
 */
export function datesXlsx(
  cases: Array<{ label: string; v?: number; fmt?: number | string; iso?: string }>,
  opts: { date1904?: boolean } = {},
): Buffer {
  const custom = new Map<string, number>();
  const xfs: number[] = [0];
  const styleOf = (fmt: number | string | undefined): number => {
    if (fmt === undefined) return 0;
    let id: number;
    if (typeof fmt === "number") id = fmt;
    else {
      if (!custom.has(fmt)) custom.set(fmt, 164 + custom.size);
      id = custom.get(fmt)!;
    }
    xfs.push(id);
    return xfs.length - 1;
  };
  const rows = cases.map((c, i) => {
    const r = i + 1;
    const label = `<c r="A${r}" t="inlineStr"><is><t>${xmlEsc(c.label)}</t></is></c>`;
    const value = c.iso !== undefined
      ? `<c r="B${r}" t="d"><v>${c.iso}</v></c>`
      : `<c r="B${r}" s="${styleOf(c.fmt)}"><v>${c.v}</v></c>`;
    return `<row r="${r}">${label}${value}</row>`;
  }).join("");
  const sheet = `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
  const styles = `${XML}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<numFmts count="${custom.size}">${[...custom].map(([code, id]) => `<numFmt numFmtId="${id}" formatCode="${xmlEsc(code).replace(/"/g, "&quot;")}"/>`).join("")}</numFmts>` +
    `<cellXfs count="${xfs.length}">${xfs.map((id) => `<xf numFmtId="${id}" fontId="0" fillId="0" borderId="0"${id ? ' applyNumberFormat="1"' : ""}/>`).join("")}</cellXfs></styleSheet>`;
  const wb = `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ${NS_R}>${opts.date1904 ? '<workbookPr date1904="1"/>' : "<workbookPr/>"}<sheets><sheet name="Dates" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  return writeZip([
    { name: "[Content_Types].xml", data: contentTypes([["xl/workbook.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"]]) },
    { name: "_rels/.rels", data: rels([["rId1", "officeDocument", "xl/workbook.xml"]]) },
    { name: "xl/workbook.xml", data: wb },
    { name: "xl/_rels/workbook.xml.rels", data: rels([["rId1", "worksheet", "worksheets/sheet1.xml"], ["rId2", "styles", "styles.xml"]]) },
    { name: "xl/styles.xml", data: styles },
    { name: "xl/worksheets/sheet1.xml", data: sheet },
  ]);
}

/**
 * Re-pack a zip as zip64: every size and offset in the headers is 0xFFFFFFFF with
 * the real value in a zip64 extra field, and the end of central directory points at
 * a zip64 end record through a zip64 locator (as large-file writers do).
 */
export function toZip64(zipBytes: Uint8Array): Buffer {
  const src = openZip(zipBytes);
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const name of src.names) {
    const data = src.read(name)!;
    const body = deflateSync(data, { level: 6 }).subarray(2, -4); // raw deflate
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const localExtra = Buffer.alloc(20);
    localExtra.writeUInt16LE(0x0001, 0);
    localExtra.writeUInt16LE(16, 2);
    localExtra.writeBigUInt64LE(BigInt(data.length), 4);
    localExtra.writeBigUInt64LE(BigInt(body.length), 12);
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0);
    loc.writeUInt16LE(45, 4);
    loc.writeUInt16LE(0x0800, 6);
    loc.writeUInt16LE(8, 8);
    loc.writeUInt32LE(crc, 14);
    loc.writeUInt32LE(0xffffffff, 18);
    loc.writeUInt32LE(0xffffffff, 22);
    loc.writeUInt16LE(nameBuf.length, 26);
    loc.writeUInt16LE(localExtra.length, 28);
    locals.push(loc, nameBuf, localExtra, body);
    const cenExtra = Buffer.alloc(28);
    cenExtra.writeUInt16LE(0x0001, 0);
    cenExtra.writeUInt16LE(24, 2);
    cenExtra.writeBigUInt64LE(BigInt(data.length), 4);
    cenExtra.writeBigUInt64LE(BigInt(body.length), 12);
    cenExtra.writeBigUInt64LE(BigInt(offset), 20);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(45, 4);
    cen.writeUInt16LE(45, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(0xffffffff, 20);
    cen.writeUInt32LE(0xffffffff, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt16LE(cenExtra.length, 30);
    cen.writeUInt32LE(0xffffffff, 42);
    central.push(cen, nameBuf, cenExtra);
    offset += 30 + nameBuf.length + localExtra.length + body.length;
  }
  const cd = Buffer.concat(central);
  const cdOffset = offset;
  const z64 = Buffer.alloc(56);
  z64.writeUInt32LE(0x06064b50, 0);
  z64.writeBigUInt64LE(44n, 4);
  z64.writeUInt16LE(45, 12);
  z64.writeUInt16LE(45, 14);
  z64.writeBigUInt64LE(BigInt(src.names.length), 24);
  z64.writeBigUInt64LE(BigInt(src.names.length), 32);
  z64.writeBigUInt64LE(BigInt(cd.length), 40);
  z64.writeBigUInt64LE(BigInt(cdOffset), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUInt64LE(BigInt(cdOffset + cd.length), 8);
  locator.writeUInt32LE(1, 16);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0xffff, 8);
  eocd.writeUInt16LE(0xffff, 10);
  eocd.writeUInt32LE(0xffffffff, 12);
  eocd.writeUInt32LE(0xffffffff, 16);
  return Buffer.concat([...locals, cd, z64, locator, eocd]);
}

/**
 * A minimal OLE2 compound file (version 3, 512-byte sectors) holding the given root
 * streams. Every stream must be at least 4096 bytes so it lives in regular sectors
 * (this writer has no mini stream; real files exercise that path).
 */
export function writeCfb(streams: Array<{ name: string; data: Uint8Array }>): Buffer {
  const SS = 512;
  const END = 0xfffffffe;
  const FREE = 0xffffffff;
  const FATSECT = 0xfffffffd;
  const NOSTREAM = 0xffffffff;
  for (const s of streams) if (s.data.length < 4096) throw new Error(`writeCfb: ${s.name} is under 4096 bytes`);
  const dirEntries = 1 + streams.length;
  const dirSectors = Math.ceil(dirEntries / 4);
  const streamSectors = streams.map((s) => Math.ceil(s.data.length / SS));
  const dataSectors = dirSectors + streamSectors.reduce((a, b) => a + b, 0);
  let fatSectors = 1;
  while (fatSectors * (SS / 4) < fatSectors + dataSectors) fatSectors++;
  if (fatSectors > 109) throw new Error("writeCfb: too large");
  const total = fatSectors + dataSectors;
  const fat = new Array<number>(fatSectors * (SS / 4)).fill(FREE);
  for (let i = 0; i < fatSectors; i++) fat[i] = FATSECT;
  const chain = (start: number, n: number) => { for (let i = 0; i < n; i++) fat[start + i] = i === n - 1 ? END : start + i + 1; };
  const dirStart = fatSectors;
  chain(dirStart, dirSectors);
  const starts: number[] = [];
  let at = dirStart + dirSectors;
  for (const n of streamSectors) { starts.push(at); chain(at, n); at += n; }

  const header = Buffer.alloc(SS);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0);
  header.writeUInt16LE(0x003e, 0x18);
  header.writeUInt16LE(3, 0x1a);
  header.writeUInt16LE(0xfffe, 0x1c);
  header.writeUInt16LE(9, 0x1e);
  header.writeUInt16LE(6, 0x20);
  header.writeUInt32LE(fatSectors, 0x2c);
  header.writeUInt32LE(dirStart, 0x30);
  header.writeUInt32LE(4096, 0x38);
  header.writeUInt32LE(END, 0x3c);
  header.writeUInt32LE(0, 0x40);
  header.writeUInt32LE(END, 0x44);
  header.writeUInt32LE(0, 0x48);
  for (let i = 0; i < 109; i++) header.writeUInt32LE(i < fatSectors ? i : FREE, 0x4c + i * 4);

  const fatBuf = Buffer.alloc(fatSectors * SS);
  fat.forEach((v, i) => fatBuf.writeUInt32LE(v >>> 0, i * 4));
  const dir = Buffer.alloc(dirSectors * SS);
  const entry = (i: number, name: string, type: number, child: number, right: number, start: number, size: number) => {
    const o = i * 128;
    const n = Buffer.from(`${name}\0`, "utf16le");
    n.copy(dir, o, 0, Math.min(64, n.length));
    dir.writeUInt16LE(Math.min(64, n.length), o + 64);
    dir[o + 66] = type;
    dir[o + 67] = 1; // black
    dir.writeUInt32LE(NOSTREAM, o + 68);
    dir.writeUInt32LE(right, o + 72);
    dir.writeUInt32LE(child, o + 76);
    dir.writeUInt32LE(start >>> 0, o + 116);
    dir.writeUInt32LE(size, o + 120);
  };
  entry(0, "Root Entry", 5, streams.length ? 1 : NOSTREAM, NOSTREAM, END, 0);
  streams.forEach((s, i) => entry(i + 1, s.name, 2, NOSTREAM, i + 1 < streams.length ? i + 2 : NOSTREAM, starts[i]!, s.data.length));
  for (let i = dirEntries; i < dirSectors * 4; i++) {
    dir.writeUInt32LE(NOSTREAM, i * 128 + 68);
    dir.writeUInt32LE(NOSTREAM, i * 128 + 72);
    dir.writeUInt32LE(NOSTREAM, i * 128 + 76);
  }
  const bodies = streams.map((s, i) => {
    const b = Buffer.alloc(streamSectors[i]! * SS);
    Buffer.from(s.data).copy(b);
    return b;
  });
  const out = Buffer.concat([header, fatBuf, dir, ...bodies]);
  if (out.length !== SS * (1 + total)) throw new Error("writeCfb: layout error");
  return out;
}

/** One PowerPoint binary record: header (ver/instance, type, length) + body. */
function pptRecord(type: number, body: Buffer, opts: { container?: boolean; instance?: number } = {}): Buffer {
  const h = Buffer.alloc(8);
  h.writeUInt16LE(((opts.instance ?? 0) << 4) | (opts.container ? 0xf : 0), 0);
  h.writeUInt16LE(type, 2);
  h.writeUInt32LE(body.length, 4);
  return Buffer.concat([h, body]);
}

/**
 * A PowerPoint 97-2003 binary deck: a "PowerPoint Document" stream with a document
 * container whose SlideListWithText holds, per slide, a SlidePersistAtom and a
 * TextHeaderAtom + TextCharsAtom (UTF-16) or TextBytesAtom (8-bit) per text box,
 * plus a notes list (instance 2). Padded with an unknown atom to 4096 bytes.
 */
export function makePpt(slides: Array<{ title: string; body: string[]; notes?: string }>): Buffer {
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const persist = (id: number) => pptRecord(0x03f3, Buffer.concat([u32(id), u32(0), u32(0), u32(id), u32(0)]));
  const text = (type: number, s: string, bytes = false) => Buffer.concat([
    pptRecord(0x0f9f, u32(type)),
    bytes ? pptRecord(0x0fa8, Buffer.from(s.replace(/\n/g, "\r"), "latin1")) : pptRecord(0x0fa0, Buffer.from(s.replace(/\n/g, "\r"), "utf16le")),
  ]);
  const slideList = pptRecord(0x0ff0, Buffer.concat(slides.flatMap((s, i) => [
    persist(256 + i),
    text(0, s.title),
    ...(s.body.length ? [text(1, s.body.join("\n"), i % 2 === 1)] : []),
  ])), { container: true, instance: 0 });
  const notesList = pptRecord(0x0ff0, Buffer.concat(slides.flatMap((s, i) => s.notes ? [persist(512 + i), text(2, s.notes)] : [])), { container: true, instance: 2 });
  // A master slide with placeholder text that must not leak into the output.
  const master = pptRecord(0x03f8, pptRecord(0x0fa0, Buffer.from("Click to edit Master title style", "utf16le")), { container: true });
  let doc = pptRecord(0x03e8, Buffer.concat([pptRecord(0x03e9, Buffer.alloc(40)), slideList, notesList]), { container: true });
  const parts = [doc, master];
  const used = parts.reduce((a, b) => a + b.length, 0);
  if (used < 4096) parts.push(pptRecord(0x7777, Buffer.alloc(4096 - used - 8)));
  doc = Buffer.concat(parts);
  return writeCfb([{ name: "PowerPoint Document", data: doc }, { name: "Current User", data: Buffer.alloc(4096) }]);
}

const SURVEY_SLIDES = [
  { title: "Allotment Water Survey", body: ["Results from the spring walkround"], notes: "Thank the plot holders who reported leaks." },
  { title: "Findings", body: ["Six troughs leak at the joints", "Valve WS-19 sticks when cold"], notes: "Valve parts are on order." },
  { title: "Next Steps", body: ["Replace joints before June"] },
];

/** The legacy-format fixtures (real .doc / .xls producers, generated .ppt). */
export function legacyFixtures(): DocFixture[] {
  return [
    {
      name: "library-hours.doc",
      kind: "doc" as DocumentKind,
      bytes: fileBytes("library-hours.doc"),
      goldText: ["Branch Library Opening Hours", "The reading room opens at nine every weekday.", "Saturday hours run from ten until four, code LIB-204."],
      goldTables: [],
      goldOrder: ["Branch Library Opening Hours", "The reading room opens", "Saturday hours"],
      needle: "LIB-204",
    },
    {
      name: "deliveries.xls",
      kind: "xls" as DocumentKind,
      bytes: fileBytes("deliveries.xls"),
      goldText: ["Sheet: Deliveries", "Sheet: Notes", "DV-7781", "Quayside", "Fragile goods use the north gate"],
      goldTables: [
        [["Order", "Depot", "Crates", "Delivered", "Logged"],
          ["DV-7781", "Quayside", "42", "2024-03-15", "2024-03-15T14:30:00"],
          ["DV-7782", "Moorfield", "7.5", "1999-12-31", "2000-01-01T08:05:00"]],
        [["Remark"], ["Fragile goods use the north gate"]],
      ],
      pages: 2,
      needle: "DV-7782",
    },
    {
      name: "survey.ppt",
      kind: "ppt" as DocumentKind,
      bytes: makePpt(SURVEY_SLIDES),
      goldText: SURVEY_SLIDES.flatMap((s) => [s.title, ...s.body, ...(s.notes ? [s.notes] : [])]),
      goldTables: [],
      goldOrder: ["Allotment Water Survey", "Findings", "Next Steps"],
      pages: 3,
      needle: "WS-19",
    },
  ];
}
