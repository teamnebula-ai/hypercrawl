/**
 * Document detection. Magic bytes decide; the content type and URL extension only
 * decide whether a response is worth inspecting. A server that labels HTML as
 * application/pdf (or a PDF as octet-stream) is judged by its bytes.
 */
import { looksLikeCfb, openCfb } from "./cfb.js";
import { legacyKindOf } from "./legacy.js";
import type { DocumentKind } from "./types.js";
import { looksLikeZip, openZip } from "./zip.js";

const TYPE_HINTS: Array<[RegExp, DocumentKind]> = [
  [/^application\/(x-)?pdf\b/i, "pdf"],
  [/^application\/vnd\.openxmlformats-officedocument\.wordprocessingml\./i, "docx"],
  [/^application\/vnd\.openxmlformats-officedocument\.spreadsheetml\./i, "xlsx"],
  [/^application\/vnd\.openxmlformats-officedocument\.presentationml\./i, "pptx"],
  [/^application\/vnd\.ms-word\.document\.macroenabled/i, "docx"],
  [/^application\/vnd\.ms-excel\.sheet\.macroenabled/i, "xlsx"],
  [/^application\/vnd\.ms-powerpoint\.presentation\.macroenabled/i, "pptx"],
  [/^application\/(msword|vnd\.ms-word)\b(?!\.)/i, "doc"],
  [/^application\/(vnd\.ms-excel|msexcel|x-msexcel|x-excel)\b(?!\.)/i, "xls"],
  [/^application\/(vnd\.ms-powerpoint|mspowerpoint|x-mspowerpoint)\b(?!\.)/i, "ppt"],
];

const EXT_HINTS: Record<string, DocumentKind> = {
  pdf: "pdf", docx: "docx", docm: "docx", xlsx: "xlsx", xlsm: "xlsx", pptx: "pptx", pptm: "pptx",
  doc: "doc", dot: "doc", xls: "xls", xlt: "xls", ppt: "ppt", pps: "ppt", pot: "ppt",
};

/** The document kind a Content-Type names, if any. */
export function kindFromContentType(contentType: string | null | undefined): DocumentKind | null {
  const ct = (contentType ?? "").trim();
  for (const [re, kind] of TYPE_HINTS) if (re.test(ct)) return kind;
  return null;
}

/** The document kind a URL's path extension suggests (a hint only). */
export function kindFromUrl(url: string): DocumentKind | null {
  try {
    const ext = /\.([a-z0-9]{3,4})$/i.exec(new URL(url).pathname)?.[1]?.toLowerCase();
    return ext ? EXT_HINTS[ext] ?? null : null;
  } catch {
    return null;
  }
}

/** Content types that may carry a document of unknown kind (inspect the bytes). */
export function isGenericBinaryType(contentType: string | null | undefined): boolean {
  const ct = (contentType ?? "").trim().toLowerCase();
  return ct === "" || /^(application|binary)\/(octet-stream|download|force-download|x-download|zip|x-zip-compressed)\b/.test(ct);
}

/** The document kind of these bytes, from magic numbers and the OOXML part layout. */
export function sniffDocument(bytes: Uint8Array): DocumentKind | null {
  // %PDF- may follow a little junk (some servers prepend a BOM or whitespace).
  const head = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
  if (/^[\s\ufeff\u00ef\u00bb\u00bf]{0,16}%PDF-/.test(head) || (head.indexOf("%PDF-") >= 0 && head.indexOf("%PDF-") < 1024 && !/<html/i.test(head))) {
    return "pdf";
  }
  if (looksLikeCfb(bytes)) {
    try {
      return legacyKindOf(openCfb(bytes));
    } catch {
      return null;
    }
  }
  if (!looksLikeZip(bytes)) return null;
  try {
    const zip = openZip(bytes);
    if (zip.has("word/document.xml")) return "docx";
    if (zip.has("xl/workbook.xml")) return "xlsx";
    if (zip.has("ppt/presentation.xml")) return "pptx";
  } catch {
    return null;
  }
  return null;
}
