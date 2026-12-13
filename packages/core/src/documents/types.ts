export type DocumentKind = "pdf" | "docx" | "xlsx" | "pptx";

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
  /** Run PDF parsing in a worker thread that can be terminated on timeout. */
  worker: boolean;
}

export const DEFAULT_DOCUMENT_LIMITS: DocumentLimits = {
  maxBytes: 25 * 1024 * 1024,
  maxPages: 200,
  timeoutMs: 20_000,
  maxChars: 400_000,
  maxSheetRows: 500,
  maxSheetCols: 50,
  worker: true,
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
  /** PDF only: the document is (mostly) image-only. Reported, never OCR'd. */
  scanned?: boolean;
  /** PDF only: 1-based numbers of the image-only pages. */
  scannedPages?: number[];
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
