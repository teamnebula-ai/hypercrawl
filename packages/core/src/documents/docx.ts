/** DOCX (WordprocessingML) -> blocks: headings, paragraphs, lists, tables. */
import type { DocBlock } from "./blocks.js";
import type { ZipArchive } from "./zip.js";
import { Deadline, attr, child, coreProps, find, findAll, kids, parseXml, textOf, type XNode } from "./xml.js";

export interface OoxmlResult {
  blocks: DocBlock[];
  title?: string;
  author?: string;
  pages?: number;
  pagesExtracted?: number;
  truncated: Array<"pages" | "time" | "rows" | "cols">;
}

/** styleId -> heading level (0 = title), from styles.xml names and outline levels. */
function headingStyles(stylesXml: string | null): Map<string, number> {
  const out = new Map<string, number>();
  if (!stylesXml) return out;
  for (const s of findAll(parseXml(stylesXml), "w:style")) {
    const id = attr(s, "w:styleId");
    if (!id) continue;
    const name = (attr(child(s, "w:name"), "w:val") ?? "").toLowerCase();
    const outline = attr(find(s, "w:outlineLvl"), "w:val");
    const m = /^heading\s*(\d)$/.exec(name);
    if (name === "title") out.set(id, 0);
    else if (m) out.set(id, Number(m[1]));
    else if (outline !== undefined && /^\d$/.test(outline)) out.set(id, Number(outline) + 1);
  }
  return out;
}

/** numId -> (ilvl -> ordered?) from numbering.xml. */
function numberingFormats(numberingXml: string | null): Map<string, Map<string, boolean>> {
  const out = new Map<string, Map<string, boolean>>();
  if (!numberingXml) return out;
  const root = parseXml(numberingXml);
  const abstract = new Map<string, Map<string, boolean>>();
  for (const a of findAll(root, "w:abstractNum")) {
    const levels = new Map<string, boolean>();
    for (const l of findAll(a, "w:lvl")) {
      const fmt = attr(child(l, "w:numFmt"), "w:val") ?? "bullet";
      levels.set(attr(l, "w:ilvl") ?? "0", fmt !== "bullet" && fmt !== "none");
    }
    const id = attr(a, "w:abstractNumId");
    if (id !== undefined) abstract.set(id, levels);
  }
  for (const n of findAll(root, "w:num")) {
    const id = attr(n, "w:numId");
    const abs = attr(child(n, "w:abstractNumId"), "w:val");
    if (id !== undefined && abs !== undefined) out.set(id, abstract.get(abs) ?? new Map());
  }
  return out;
}

/** Text of a paragraph's runs, honoring tabs and breaks; deleted text is skipped. */
function paragraphText(p: XNode): string {
  let s = "";
  const walk = (n: XNode): void => {
    for (const c of kids(n)) {
      switch (c.name) {
        case "w:t":
          s += textOf(c);
          break;
        case "w:tab":
          s += "\t";
          break;
        case "w:br":
        case "w:cr":
          s += "\n";
          break;
        case "w:del":
        case "w:delText":
        case "w:instrText":
        case "w:pPr":
        case "w:rPr":
          break;
        default:
          walk(c);
      }
    }
  };
  walk(p);
  return s;
}

function cellText(tc: XNode): string {
  return findAll(tc, "w:p").map(paragraphText).map((t) => t.trim()).filter(Boolean).join(" ");
}

export function parseDocx(zip: ZipArchive, deadline: Deadline): OoxmlResult {
  const docXml = zip.text("word/document.xml");
  if (!docXml) throw new Error("docx has no word/document.xml");
  const styles = headingStyles(zip.text("word/styles.xml"));
  const numbering = numberingFormats(zip.text("word/numbering.xml"));
  const body = find(parseXml(docXml), "w:body");
  const blocks: DocBlock[] = [];
  const truncated: OoxmlResult["truncated"] = [];
  let list: Extract<DocBlock, { type: "list" }> | null = null;

  const flushList = () => {
    if (list && list.items.length) blocks.push(list);
    list = null;
  };

  const visit = (nodes: XNode[]): void => {
    for (const n of nodes) {
      if (deadline.passed) {
        if (!truncated.includes("time")) truncated.push("time");
        return;
      }
      if (n.name === "w:p") {
        const pPr = child(n, "w:pPr");
        const styleId = attr(child(pPr, "w:pStyle"), "w:val");
        const outline = attr(child(pPr, "w:outlineLvl"), "w:val");
        const text = paragraphText(n);
        if (!text.trim()) continue;
        const level = styleId !== undefined && styles.has(styleId)
          ? styles.get(styleId)!
          : outline !== undefined && /^\d$/.test(outline) ? Number(outline) + 1 : undefined;
        const numPr = child(pPr, "w:numPr");
        if (level !== undefined) {
          flushList();
          blocks.push({ type: "heading", level: Math.max(1, level), text });
        } else if (numPr) {
          const numId = attr(child(numPr, "w:numId"), "w:val") ?? "";
          const ilvl = attr(child(numPr, "w:ilvl"), "w:val") ?? "0";
          const ordered = numbering.get(numId)?.get(ilvl) ?? false;
          if (list && list.ordered !== ordered && Number(ilvl) === 0) flushList();
          list ??= { type: "list", ordered, items: [] };
          list.items.push({ text, level: Number(ilvl) || 0 });
        } else {
          flushList();
          blocks.push({ type: "paragraph", text });
        }
      } else if (n.name === "w:tbl") {
        flushList();
        const rows = kids(n).filter((r) => r.name === "w:tr").map((tr) => kids(tr).filter((c) => c.name === "w:tc").map(cellText));
        if (rows.length) blocks.push({ type: "table", rows });
      } else if (n.name === "w:sdt") {
        visit(kids(child(n, "w:sdtContent")));
      } else if (n.name === "w:customXml" || n.name === "w:ins" || n.name === "w:smartTag") {
        visit(kids(n));
      }
    }
  };
  visit(kids(body));
  flushList();

  const props = coreProps(zip.text("docProps/core.xml"));
  const pagesTxt = zip.text("docProps/app.xml");
  const pages = pagesTxt ? Number(/<Pages>(\d+)<\/Pages>/.exec(pagesTxt)?.[1] ?? NaN) : NaN;
  return { blocks, ...props, ...(Number.isFinite(pages) ? { pages } : {}), truncated };
}
