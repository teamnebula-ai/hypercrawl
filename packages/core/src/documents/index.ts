/** Document extraction: PDF, DOCX, XLSX, PPTX, DOC, XLS, PPT -> markdown + metadata, under caps. */
export * from "./types.js";
export { blocksToMarkdown, blocksToText, tableToMarkdown, type DocBlock } from "./blocks.js";
export { kindFromContentType, kindFromUrl, isGenericBinaryType, sniffDocument } from "./detect.js";
export { extractDocument, documentLimitsFromEnv, type ExtractedDocument } from "./extract.js";
export { documentToHtml, documentFromHtml, isDocumentHtml, type DocumentEnvelopeData } from "./html.js";
export {
  fetchDocumentBytes,
  DOCUMENT_ACCEPT,
  type DocumentFetchOptions,
  fetchDocumentHtml,
  withDocumentRouting,
  documentsEnabled,
  isDownloadNavigationError,
  isViewerShell,
  type DocumentFetcher,
  type DocumentRoutingOptions,
  type FetchedBytes,
} from "./fetch.js";
export { openZip, writeZip, ZipError, type ZipArchive } from "./zip.js";
export { openCfb, looksLikeCfb, CfbError, type CfbArchive } from "./cfb.js";
export { parseOfficeIsolated, type OfficeParse, type OfficeIsolation } from "./office.js";
export { ocrAvailable, tesseractEngine, encodePng, type OcrEngine, type OcrImage, type OcrPageText } from "./ocr.js";
export { excelSerialToIso, dateKindOfFormat } from "./xl-dates.js";
