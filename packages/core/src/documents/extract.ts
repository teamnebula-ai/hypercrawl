/** Bytes -> DocumentExtraction, for PDF, DOCX, XLSX and PPTX, under hard caps. */
import { blocksToMarkdown, blocksToText, tablesOf, type DocBlock } from "./blocks.js";
import { looksLikeCfb, openCfb } from "./cfb.js";
import { sniffDocument } from "./detect.js";
import { rejectOle } from "./legacy.js";
import { parseOfficeIsolated } from "./office.js";
import { tesseractEngine, type OcrEngine } from "./ocr.js";
import { layoutPdf } from "./pdf.js";
import { extractRawPdf } from "./pdf-raw.js";
import {
  DEFAULT_DOCUMENT_LIMITS,
  DocumentError,
  type DocumentExtraction,
  type DocumentLimits,
  type TruncationReason,
} from "./types.js";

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
  const ocr = env.HYPERCRAWL_DOC_OCR?.trim().toLowerCase();
  const lang = env.HYPERCRAWL_DOC_OCR_LANG?.trim();
  const langPath = env.HYPERCRAWL_DOC_OCR_LANG_PATH?.trim();
  return {
    ...DEFAULT_DOCUMENT_LIMITS,
    maxBytes: envInt(env, "HYPERCRAWL_DOC_MAX_BYTES", DEFAULT_DOCUMENT_LIMITS.maxBytes),
    maxPages: envInt(env, "HYPERCRAWL_DOC_MAX_PAGES", DEFAULT_DOCUMENT_LIMITS.maxPages),
    timeoutMs: envInt(env, "HYPERCRAWL_DOC_TIMEOUT_MS", DEFAULT_DOCUMENT_LIMITS.timeoutMs),
    worker: !(worker === "0" || worker === "false" || worker === "no" || worker === "off"),
    ocr: ocr === "1" || ocr === "true" || ocr === "yes" || ocr === "on",
    ocrMaxPages: envInt(env, "HYPERCRAWL_DOC_OCR_MAX_PAGES", DEFAULT_DOCUMENT_LIMITS.ocrMaxPages),
    ocrLang: lang && /^[A-Za-z0-9_+-]{2,64}$/.test(lang) ? lang : DEFAULT_DOCUMENT_LIMITS.ocrLang,
    ...(langPath ? { ocrLangPath: langPath } : {}),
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
  opts: { limits?: Partial<DocumentLimits>; ocrEngine?: OcrEngine } = {},
): Promise<ExtractedDocument> {
  const lim: DocumentLimits = { ...DEFAULT_DOCUMENT_LIMITS, ...opts.limits };
  if (bytes.byteLength > lim.maxBytes) {
    throw new DocumentError(`document is ${bytes.byteLength} bytes (cap ${lim.maxBytes})`, "TOO_LARGE");
  }
  const kind = sniffDocument(bytes);
  if (!kind) {
    if (looksLikeCfb(bytes)) {
      let cfb;
      try { cfb = openCfb(bytes); } catch (err) {
        throw new DocumentError(`unsupported legacy format: unreadable OLE compound file (${(err as Error).message})`, "UNSUPPORTED");
      }
      rejectOle(cfb);
    }
    throw new DocumentError("not a supported document (PDF, DOCX, XLSX, PPTX, DOC, XLS, PPT)", "UNSUPPORTED");
  }
  const reasons = new Set<TruncationReason>();
  const warnings: string[] = [];
  let blocks: DocBlock[];
  let meta: { title?: string; author?: string; pages?: number; pagesExtracted?: number } = {};
  let scannedPages: number[] | undefined;
  let ocrPages: number[] | undefined;

  if (kind === "pdf") {
    const raw = await extractRawPdf(new Uint8Array(bytes), {
      maxPages: lim.maxPages,
      timeoutMs: lim.timeoutMs,
      worker: lim.worker,
      ...(lim.ocr ? { ocrPages: lim.ocrMaxPages } : {}),
    });
    if (raw.timedOut) reasons.add("time");
    if (raw.numPages > raw.pages.length && !raw.timedOut) reasons.add("pages");
    const ocrText = new Map<number, string>();
    if (lim.ocr && raw.images?.length) {
      // OCR gets its own budget: recognition is far slower than text extraction.
      const engine = opts.ocrEngine ?? tesseractEngine;
      try {
        const got = await engine.recognize(raw.images, {
          lang: lim.ocrLang,
          ...(lim.ocrLangPath ? { langPath: lim.ocrLangPath } : {}),
          deadline: Date.now() + lim.timeoutMs,
        });
        for (const g of got) if (g.text.trim()) ocrText.set(g.page, g.text);
        const missed = raw.images.length - got.length;
        if (missed > 0) { reasons.add("time"); warnings.push(`OCR stopped at the time budget; ${missed} page(s) not recognised`); }
      } catch (err) {
        warnings.push(`OCR failed: ${(err as Error).message}`);
      }
      ocrPages = [...ocrText.keys()].sort((a, b) => a - b);
    }
    if (lim.ocr && raw.imagesSkipped) warnings.push(`OCR capped at ${lim.ocrMaxPages} page(s); ${raw.imagesSkipped} page(s) left without text`);
    const layout = layoutPdf(raw, ocrText);
    blocks = layout.blocks;
    scannedPages = layout.scannedPages;
    meta = { title: raw.title, author: raw.author, pages: raw.numPages, pagesExtracted: raw.pages.length };
  } else {
    const { result: r } = await parseOfficeIsolated(kind, bytes, lim);
    for (const t of r.truncated) reasons.add(t);
    blocks = r.blocks;
    meta = { title: r.title, author: r.author, pages: r.pages, pagesExtracted: r.pagesExtracted };
  }

  const text = blocksToText(blocks.filter((b) => !(b.type === "paragraph" && b.text.startsWith("(image-only page")) &&
    !(b.type === "note" && b.text.startsWith("Text recovered by OCR"))));
  const capped = capMarkdown(blocksToMarkdown(blocks), lim.maxChars);
  if (capped.cut) reasons.add("chars");
  const pagesTotal = meta.pages ?? 0;
  const scanned = kind === "pdf" && scannedPages !== undefined && scannedPages.length > 0 &&
    scannedPages.length >= Math.ceil((meta.pagesExtracted ?? pagesTotal) / 2);
  const ocrCount = ocrPages?.length ?? 0;
  const unread = (scannedPages?.length ?? 0) - ocrCount;
  if (kind === "pdf" && scannedPages?.length && !scanned && unread > 0) {
    warnings.push(`${unread} image-only page(s) have no extractable text (OCR not performed)`);
  }
  if (scanned) {
    warnings.push(ocrCount
      ? `document appears to be scanned (image-only); text of ${ocrCount} page(s) recovered by OCR`
      : "document appears to be scanned (image-only); OCR not performed");
  }
  const firstHeading = blocks.find((b): b is Extract<DocBlock, { type: "heading" }> => b.type === "heading")?.text;
  const title = meta.title || (kind === "docx" || kind === "pdf" ? firstHeading : undefined);
  const header = [
    `${kind.toUpperCase()} document`,
    meta.pages !== undefined ? `${meta.pages} ${kind === "pptx" || kind === "ppt" ? "slides" : kind === "xlsx" || kind === "xls" ? "sheets" : "pages"}` : "",
    title ? `title: ${title.replace(/\s+/g, " ").slice(0, 200)}` : "",
    meta.author ? `author: ${meta.author.replace(/\s+/g, " ").slice(0, 120)}` : "",
    scanned ? (ocrCount ? `scanned (image-only; OCR text for ${ocrCount} page(s))` : "scanned (image-only; OCR not performed)") : "",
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
    ...(ocrPages ? { ocrPages } : {}),
    tables: tablesOf(blocks),
    truncated: reasons.size > 0,
    truncatedReasons: [...reasons],
    warnings,
  };
  return { extraction, blocks };
}
