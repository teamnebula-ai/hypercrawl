/** PPTX (PresentationML) -> per-slide title, body text, tables and speaker notes. */
import type { DocBlock } from "./blocks.js";
import type { OoxmlResult } from "./docx.js";
import type { ZipArchive } from "./zip.js";
import { Deadline, attr, child, coreProps, find, findAll, kids, parseXml, relationships, textOf, type XNode } from "./xml.js";

function paragraphs(n: XNode | undefined): Array<{ text: string; level: number }> {
  return findAll(n, "a:p").map((p) => {
    const lvl = Number(attr(child(p, "a:pPr"), "lvl") ?? "0") || 0;
    let s = "";
    for (const k of kids(p)) {
      if (k.name === "a:r" || k.name === "a:fld") s += textOf(child(k, "a:t"));
      else if (k.name === "a:br") s += "\n";
    }
    return { text: s, level: lvl };
  }).filter((p) => p.text.trim());
}

function placeholderType(sp: XNode): string | undefined {
  const nv = child(sp, "p:nvSpPr") ?? child(sp, "p:nvGraphicFramePr");
  return attr(find(nv, "p:ph"), "type");
}

function tableRows(frame: XNode): string[][] {
  const tbl = find(frame, "a:tbl");
  if (!tbl) return [];
  return kids(tbl).filter((r) => r.name === "a:tr").map((tr) =>
    kids(tr).filter((c) => c.name === "a:tc").map((tc) => paragraphs(tc).map((p) => p.text.trim()).join(" ")),
  );
}

export function parsePptx(zip: ZipArchive, deadline: Deadline, maxSlides: number): OoxmlResult {
  const presXml = zip.text("ppt/presentation.xml");
  if (!presXml) throw new Error("pptx has no ppt/presentation.xml");
  const rels = relationships(zip.text("ppt/_rels/presentation.xml.rels"), "ppt");
  const ids = findAll(find(parseXml(presXml), "p:sldIdLst"), "p:sldId");
  const blocks: DocBlock[] = [];
  const truncated: OoxmlResult["truncated"] = [];
  let n = 0;
  for (const id of ids) {
    if (n >= maxSlides) { truncated.push("pages"); break; }
    if (deadline.passed) { truncated.push("time"); break; }
    const target = rels.get(attr(id, "r:id") ?? "")?.target;
    const xml = target ? zip.text(target) : null;
    if (!target || !xml) continue;
    n++;
    const tree = find(parseXml(xml), "p:spTree");
    let title = "";
    const body: DocBlock[] = [];
    const visit = (nodes: XNode[]): void => {
      for (const s of nodes) {
        if (s.name === "p:grpSp") visit(kids(s));
        else if (s.name === "p:sp") {
          const ph = placeholderType(s);
          const paras = paragraphs(child(s, "p:txBody"));
          if (!paras.length) continue;
          if ((ph === "title" || ph === "ctrTitle") && !title) {
            title = paras.map((p) => p.text.trim()).join(" ");
          } else if (ph === "sldNum" || ph === "dt" || ph === "ftr") {
            continue;
          } else if (paras.length === 1 && ph !== "body") {
            body.push({ type: "paragraph", text: paras[0]!.text });
          } else {
            body.push({ type: "list", ordered: false, items: paras });
          }
        } else if (s.name === "p:graphicFrame") {
          const rows = tableRows(s);
          if (rows.length) body.push({ type: "table", rows });
        }
      }
    };
    visit(kids(tree));
    blocks.push({ type: "heading", level: 2, text: title ? `Slide ${n}: ${title}` : `Slide ${n}` });
    blocks.push(...body);
    // Speaker notes: the slide's notesSlide relationship, body placeholder text.
    const slideDir = target.split("/").slice(0, -1).join("/");
    const slideRels = relationships(zip.text(`${slideDir}/_rels/${target.split("/").pop()}.rels`), slideDir);
    const notesTarget = [...slideRels.values()].find((r) => r.type.endsWith("/notesSlide"))?.target;
    const notesXml = notesTarget ? zip.text(notesTarget) : null;
    if (notesXml) {
      const notes = findAll(parseXml(notesXml), "p:sp")
        .filter((s) => placeholderType(s) === "body")
        .flatMap((s) => paragraphs(child(s, "p:txBody")).map((p) => p.text.trim()))
        .join("\n");
      if (notes.trim()) blocks.push({ type: "note", text: `Notes: ${notes}` });
    }
  }
  const props = coreProps(zip.text("docProps/core.xml"));
  return { blocks, ...props, pages: ids.length, pagesExtracted: n, truncated };
}
