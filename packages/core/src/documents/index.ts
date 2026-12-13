/** Document extraction: PDF, DOCX, XLSX, PPTX -> markdown + metadata, under caps. */
export * from "./types.js";
export { blocksToMarkdown, blocksToText, tableToMarkdown, type DocBlock } from "./blocks.js";
export { kindFromContentType, kindFromUrl, isGenericBinaryType, sniffDocument } from "./detect.js";
export { extractDocument, documentLimitsFromEnv, type ExtractedDocument } from "./extract.js";
export { documentToHtml, documentFromHtml, isDocumentHtml, type DocumentEnvelopeData } from "./html.js";
export {
  fetchDocumentBytes,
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
