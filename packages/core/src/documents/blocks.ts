/**
 * The structural model every document parser emits, and its markdown rendering.
 * Parsers produce blocks; one renderer turns them into markdown, so PDF, DOCX,
 * XLSX and PPTX output share table and heading conventions.
 */

export type DocBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  | { type: "list"; ordered: boolean; items: Array<{ text: string; level: number }> }
  | { type: "table"; rows: string[][] }
  | { type: "page"; label: string }
  | { type: "note"; text: string };

/** Collapse runs of whitespace; documents carry tabs, NBSPs and soft line breaks. */
export function cleanText(s: string): string {
  return s.replace(/[   ]/g, " ").replace(/[ \t\f\v\r]+/g, " ").replace(/ *\n */g, "\n").trim();
}

function cell(s: string): string {
  return cleanText(s).replace(/\n+/g, " ").replace(/\|/g, "\\|");
}

/** A GFM table. The first row is the header; ragged rows are padded. */
export function tableToMarkdown(rows: string[][]): string {
  if (rows.length === 0) return "";
  const width = Math.max(1, ...rows.map((r) => r.length));
  const pad = (r: string[]) => Array.from({ length: width }, (_, i) => cell(r[i] ?? ""));
  const [head, ...body] = rows;
  const lines = [
    `| ${pad(head!).join(" | ")} |`,
    `| ${Array.from({ length: width }, () => "---").join(" | ")} |`,
    ...body.map((r) => `| ${pad(r).join(" | ")} |`),
  ];
  return lines.join("\n");
}

export function blocksToMarkdown(blocks: DocBlock[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    switch (b.type) {
      case "heading": {
        const t = cleanText(b.text).replace(/\n+/g, " ");
        if (t) out.push(`${"#".repeat(Math.min(6, Math.max(1, b.level)))} ${t}`);
        break;
      }
      case "paragraph": {
        const t = cleanText(b.text);
        if (t) out.push(t);
        break;
      }
      case "list": {
        let n = 0;
        const lines = b.items
          .map((it) => ({ ...it, text: cleanText(it.text).replace(/\n+/g, " ") }))
          .filter((it) => it.text)
          .map((it) => `${"  ".repeat(Math.max(0, Math.min(8, it.level)))}${b.ordered ? `${++n}.` : "-"} ${it.text}`);
        if (lines.length) out.push(lines.join("\n"));
        break;
      }
      case "table": {
        const rows = b.rows.filter((r) => r.some((c) => cleanText(c)));
        if (rows.length) out.push(tableToMarkdown(rows));
        break;
      }
      case "page":
        out.push(`[${b.label}]`);
        break;
      case "note": {
        const t = cleanText(b.text);
        if (t) out.push(t.split("\n").map((l) => `> ${l}`).join("\n"));
        break;
      }
    }
  }
  return out.join("\n\n").trim();
}

/** Plain text of the blocks (no markdown syntax), for recall scoring and search. */
export function blocksToText(blocks: DocBlock[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.type === "list") out.push(...b.items.map((i) => i.text));
    else if (b.type === "table") out.push(...b.rows.map((r) => r.join(" ")));
    else if (b.type !== "page") out.push(b.text);
  }
  return out.map(cleanText).filter(Boolean).join("\n");
}

export function tablesOf(blocks: DocBlock[]): string[][][] {
  return blocks.filter((b): b is Extract<DocBlock, { type: "table" }> => b.type === "table").map((b) => b.rows);
}
