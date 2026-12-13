/** Bytes -> DocumentExtraction, for PDF, DOCX, XLSX and PPTX, under hard caps. */
import { blocksToMarkdown, blocksToText, tablesOf, type DocBlock } from "./blocks.js";
import { sniffDocument } from "./detect.js";
import { parseDocx, type OoxmlResult } from "./docx.js";
import { layoutPdf } from "./pdf.js";
import { extractRawPdf } from "./pdf-raw.js";
import { parsePptx } from "./pptx.js";
import {
  DEFAULT_DOCUMENT_LIMITS,
  DocumentError,
  type DocumentExtraction,
  type DocumentLimits,
  type TruncationReason,
} from "./types.js";
import { parseXlsx } from "./xlsx.js";
import { Deadline } from "./xml.js";
import { ZipError, openZip } from "./zip.js";

type Env = Record<string, string | undefined>;

function envInt(env: Env, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Limits from HYPERCRAWL_DOC_* (declared in shared/src/config.ts), else the defaults. */
export function documentLimitsFromEnv(env: Env = process.env): DocumentLimits {
  const worker = env.HYPERCRAWL_DOC_WORKER?.trim().toLowerCase();
  return {
    ...DEFAULT_DOCUMENT_LIMITS,
    maxBytes: envInt(env, "HYPERCRAWL_DOC_MAX_BYTES", DEFAULT_DOCUMENT_LIMITS.maxBytes),
    maxPages: envInt(env, "HYPERCRAWL_DOC_MAX_PAGES", DEFAULT_DOCUMENT_LIMITS.maxPages),
    timeoutMs: envInt(env, "HYPERCRAWL_DOC_TIMEOUT_MS", DEFAULT_DOCUMENT_LIMITS.timeoutMs),
    worker: !(worker === "0" || worker === "false" || worker === "no" || worker === "off"),
  };
}

export interface ExtractedDocument {
  extraction: DocumentExtraction;
  blocks: DocBlock[];
}

/** Cut markdown at a block boundary at or before `max` characters. */
function capMarkdown(md: string, max: number): { markdown: string; cut: boolean } {
  if (md.length <= max) return { markdown: md, cut: false };
  const at = md.lastIndexOf("\n\n", max);
  return { markdown: `${md.slice(0, at > max * 0.5 ? at : max)}\n\n[document truncated at ${max} characters]`, cut: true };
}

/**
 * Extract a document. The kind comes from the bytes, never from a label.
 * Throws DocumentError (TOO_LARGE / TIMEOUT / CORRUPT / ENCRYPTED / UNSUPPORTED).
 */
export async function extractDocument(
  bytes: Uint8Array,
  opts: { limits?: Partial<DocumentLimits> } = {},
): Promise<ExtractedDocument> {
  const lim: DocumentLimits = { ...DEFAULT_DOCUMENT_LIMITS, ...opts.limits };
  if (bytes.byteLength > lim.maxBytes) {
    throw new DocumentError(`document is ${bytes.byteLength} bytes (cap ${lim.maxBytes})`, "TOO_LARGE");
  }
  const kind = sniffDocument(bytes);
  if (!kind) throw new DocumentError("not a supported document (PDF, DOCX, XLSX, PPTX)", "UNSUPPORTED");
  const reasons = new Set<TruncationReason>();
  const warnings: string[] = [];
  let blocks: DocBlock[];
  let meta: { title?: string; author?: string; pages?: number; pagesExtracted?: number } = {};
  let scannedPages: number[] | undefined;

  if (kind === "pdf") {
    const raw = await extractRawPdf(new Uint8Array(bytes), {
      maxPages: lim.maxPages,
      timeoutMs: lim.timeoutMs,
      worker: lim.worker,
    });
    if (raw.timedOut) reasons.add("time");
    if (raw.numPages > raw.pages.length && !raw.timedOut) reasons.add("pages");
    const layout = layoutPdf(raw);
    blocks = layout.blocks;
    scannedPages = layout.scannedPages;
    meta = { title: raw.title, author: raw.author, pages: raw.numPages, pagesExtracted: raw.pages.length };
  } else {
    const deadline = new Deadline(Date.now() + lim.timeoutMs);
    let r: OoxmlResult;
    try {
      const zip = openZip(bytes, { maxTotalBytes: Math.max(lim.maxBytes * 4, 16 * 1024 * 1024) });
      r = kind === "docx"
        ? parseDocx(zip, deadline)
        : kind === "xlsx"
          ? parseXlsx(zip, deadline, { maxSheets: lim.maxPages, maxRows: lim.maxSheetRows, maxCols: lim.maxSheetCols })
          : parsePptx(zip, deadline, lim.maxPages);
    } catch (err) {
      if (err instanceof DocumentError) throw err;
      if (err instanceof ZipError && /size cap|entries/.test(err.message)) throw new DocumentError(err.message, "TOO_LARGE");
      throw new DocumentError(`${kind.toUpperCase()} could not be parsed: ${(err as Error).message}`, "CORRUPT");
    }
    for (const t of r.truncated) reasons.add(t);
    blocks = r.blocks;
    meta = { title: r.title, author: r.author, pages: r.pages, pagesExtracted: r.pagesExtracted };
  }

  const text = blocksToText(blocks.filter((b) => !(b.type === "paragraph" && b.text.startsWith("(image-only page"))));
  const capped = capMarkdown(blocksToMarkdown(blocks), lim.maxChars);
  if (capped.cut) reasons.add("chars");
  const pagesTotal = meta.pages ?? 0;
  const scanned = kind === "pdf" && scannedPages !== undefined && scannedPages.length > 0 &&
    scannedPages.length >= Math.ceil((meta.pagesExtracted ?? pagesTotal) / 2);
  if (kind === "pdf" && scannedPages?.length && !scanned) {
    warnings.push(`${scannedPages.length} image-only page(s) have no extractable text (OCR not performed)`);
  }
  if (scanned) warnings.push("document appears to be scanned (image-only); OCR not performed");
  const firstHeading = blocks.find((b): b is Extract<DocBlock, { type: "heading" }> => b.type === "heading")?.text;
  const title = meta.title || (kind === "docx" || kind === "pdf" ? firstHeading : undefined);
  const header = [
    `${kind.toUpperCase()} document`,
    meta.pages !== undefined ? `${meta.pages} ${kind === "pptx" ? "slides" : kind === "xlsx" ? "sheets" : "pages"}` : "",
    title ? `title: ${title.replace(/\s+/g, " ").slice(0, 200)}` : "",
    meta.author ? `author: ${meta.author.replace(/\s+/g, " ").slice(0, 120)}` : "",
    scanned ? "scanned (image-only; OCR not performed)" : "",
    reasons.size ? `truncated (${[...reasons].join(", ")})` : "",
  ].filter(Boolean).join(" · ");
  const markdown = `> ${header}\n\n${capped.markdown}`.trim();
  const extraction: DocumentExtraction = {
    kind,
    markdown,
    text,
    ...(title ? { title } : {}),
    ...(meta.author ? { author: meta.author } : {}),
    ...(meta.pages !== undefined ? { pages: meta.pages } : {}),
    ...(meta.pagesExtracted !== undefined ? { pagesExtracted: meta.pagesExtracted } : {}),
    ...(kind === "pdf" ? { scanned, scannedPages: scannedPages ?? [] } : {}),
    tables: tablesOf(blocks),
    truncated: reasons.size > 0,
    truncatedReasons: [...reasons],
    warnings,
  };
  return { extraction, blocks };
}
