/**
 * Office bytes -> blocks + metadata, synchronously, for every non-PDF kind
 * (DOCX, XLSX, PPTX and the legacy DOC, XLS, PPT).
 *
 * This module is also the worker-thread entry (see office.ts): the worker imports
 * it by file URL and calls `parseOffice`, so it must stay free of side effects and
 * its result must be structured-cloneable. Every failure is a DocumentError.
 */
import { CfbError } from "./cfb.js";
import { parseDocx, type OoxmlResult } from "./docx.js";
import { parseLegacy } from "./legacy.js";
import { parsePptx } from "./pptx.js";
import { DocumentError, type DocumentLimits, type OfficeKind } from "./types.js";
import { parseXlsx } from "./xlsx.js";
import { Deadline } from "./xml.js";
import { ZipError, openZip } from "./zip.js";

export type OfficeLimits = Pick<DocumentLimits, "maxBytes" | "maxPages" | "timeoutMs" | "maxSheetRows" | "maxSheetCols">;

export function parseOffice(kind: OfficeKind, bytes: Uint8Array, lim: OfficeLimits): OoxmlResult {
  const deadline = new Deadline(Date.now() + lim.timeoutMs);
  const sheet = { maxSheets: lim.maxPages, maxRows: lim.maxSheetRows, maxCols: lim.maxSheetCols };
  try {
    if (kind === "doc" || kind === "xls" || kind === "ppt") {
      return parseLegacy(kind, bytes, deadline, { ...sheet, maxPages: lim.maxPages });
    }
    const zip = openZip(bytes, { maxTotalBytes: Math.max(lim.maxBytes * 4, 16 * 1024 * 1024) });
    return kind === "docx"
      ? parseDocx(zip, deadline)
      : kind === "xlsx"
        ? parseXlsx(zip, deadline, sheet)
        : parsePptx(zip, deadline, lim.maxPages);
  } catch (err) {
    if (err instanceof DocumentError) throw err;
    if (err instanceof ZipError && /size cap|entries/.test(err.message)) throw new DocumentError(err.message, "TOO_LARGE");
    if (err instanceof CfbError && /size cap/.test(err.message)) throw new DocumentError(err.message, "TOO_LARGE");
    throw new DocumentError(`${kind.toUpperCase()} could not be parsed: ${(err as Error).message}`, "CORRUPT");
  }
}
