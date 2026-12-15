export type DocumentKind = "pdf" | "docx" | "xlsx" | "pptx" | "doc" | "xls" | "ppt";

/** Office formats parsed by the (worker-isolated) Office parser, i.e. everything but PDF. */
export type OfficeKind = Exclude<DocumentKind, "pdf">;

export type TruncationReason = "bytes" | "pages" | "time" | "chars" | "rows" | "cols";

export interface DocumentLimits {
  /** Most input bytes accepted (download and parse). */
  maxBytes: number;
  /** Most pages (PDF), slides (PPTX) or sheets (XLSX) extracted. */
  maxPages: number;
  /** Wall-clock parse budget. */
  timeoutMs: number;
  /** Most characters of markdown returned. */
  maxChars: number;
  /** Most rows per spreadsheet sheet. */
  maxSheetRows: number;
  /** Most columns per spreadsheet sheet. */
  maxSheetCols: number;
  /** Parse in a worker thread (memory cap, hard-kill timeout); in-process when false. */
  worker: boolean;
  /** OCR image-only PDF pages (off by default; needs the optional tesseract.js package). */
  ocr: boolean;
  /** Most pages OCR'd per document. */
  ocrMaxPages: number;
  /** Tesseract language(s), e.g. "eng" or "eng+deu". */
  ocrLang: string;
  /** Directory holding `<lang>.traineddata[.gz]`; defaults to the installed @tesseract.js-data package. */
  ocrLangPath?: string;
}

export const DEFAULT_DOCUMENT_LIMITS: DocumentLimits = {
  maxBytes: 25 * 1024 * 1024,
  maxPages: 200,
  timeoutMs: 20_000,
  maxChars: 400_000,
  maxSheetRows: 500,
  maxSheetCols: 50,
  worker: true,
  ocr: false,
  ocrMaxPages: 20,
  ocrLang: "eng",
};

export interface DocumentExtraction {
  kind: DocumentKind;
  /** LLM-ready markdown (headings, lists, GFM tables, page markers). */
  markdown: string;
  /** Plain text, for search and scoring. */
  text: string;
  title?: string;
  author?: string;
  /** Total pages / slides / sheets in the source. */
  pages?: number;
  /** How many of them were extracted (< pages when a cap hit). */
  pagesExtracted?: number;
  /** PDF only: the document is (mostly) image-only (true even when OCR recovered text). */
  scanned?: boolean;
  /** PDF only: 1-based numbers of the image-only pages. */
  scannedPages?: number[];
  /** PDF only: pages whose text came from OCR. */
  ocrPages?: number[];
  /** Recovered tables, rows of cells (first row = header). */
  tables: string[][][];
  truncated: boolean;
  truncatedReasons: TruncationReason[];
  warnings: string[];
}

export class DocumentError extends Error {
  constructor(message: string, readonly code: "TOO_LARGE" | "TIMEOUT" | "CORRUPT" | "UNSUPPORTED" | "ENCRYPTED") {
    super(message);
  }
}
