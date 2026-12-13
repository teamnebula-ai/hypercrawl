/**
 * Fetching documents, and routing document URLs around the HTML renderer.
 *
 * A headless browser cannot render a PDF or Office file: navigation aborts as a
 * download (or shows a viewer shell with no text). `withDocumentRouting` wraps any
 * `(url, opts) => Promise<html>` renderer so that, for document URLs, the bytes are
 * fetched under the egress policy, extracted, and returned as a document envelope
 * (see html.ts) that the crawl and acquire pipelines already understand.
 */
import { egressFetch } from "../egress.js";
import { kindFromUrl, sniffDocument } from "./detect.js";
import { documentLimitsFromEnv, extractDocument } from "./extract.js";
import { documentToHtml } from "./html.js";
import { DocumentError, type DocumentLimits } from "./types.js";

type Env = Record<string, string | undefined>;

export interface FetchedBytes {
  url: string;
  status: number;
  contentType: string;
  bytes: Uint8Array;
}

export type DocumentFetcher = (url: string, opts: { maxBytes: number; timeoutMs: number; signal?: AbortSignal }) => Promise<FetchedBytes>;

const ACCEPT = "application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document," +
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet," +
  "application/vnd.openxmlformats-officedocument.presentationml.presentation,*/*;q=0.5";

/** GET a URL under the egress policy, streaming at most `maxBytes` (TOO_LARGE past it). */
export const fetchDocumentBytes: DocumentFetcher = async (url, opts) => {
  const signal = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs)]) : AbortSignal.timeout(opts.timeoutMs);
  const res = await egressFetch(url, { headers: { accept: ACCEPT, "user-agent": "Mozilla/5.0 (compatible; HyperCrawl)" }, signal });
  const contentType = res.headers.get("content-type") ?? "";
  const declared = Number(res.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > opts.maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new DocumentError(`document is ${declared} bytes (cap ${opts.maxBytes})`, "TOO_LARGE");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > opts.maxBytes) {
        await reader.cancel().catch(() => {});
        throw new DocumentError(`document exceeds ${opts.maxBytes} bytes`, "TOO_LARGE");
      }
      chunks.push(value);
    }
  }
  return { url: res.url || url, status: res.status, contentType, bytes: Buffer.concat(chunks) };
};

/** HYPERCRAWL_DOCUMENTS=0 turns document routing off. */
export function documentsEnabled(env: Env = process.env): boolean {
  const v = env.HYPERCRAWL_DOCUMENTS?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "no" || v === "off");
}

/** Browser errors that mean "this navigation was a file download, not a page". */
export function isDownloadNavigationError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /download is starting|net::ERR_ABORTED|ERR_INVALID_RESPONSE|navigation.*(aborted|interrupted).*download/i.test(msg);
}

/** A browser PDF-viewer shell: an embed of the PDF and no real text. */
export function isViewerShell(html: string): boolean {
  if (html.length > 20_000) return false;
  return /<embed[^>]+type=["']application\/(x-)?pdf/i.test(html) ||
    /<embed[^>]+(name|id)=["']plugin["'][^>]*>/i.test(html) && /pdf/i.test(html);
}

export interface DocumentRoutingOptions {
  env?: Env;
  limits?: Partial<DocumentLimits>;
  fetchBytes?: DocumentFetcher;
  /** Called with each routed document (metrics/logging). */
  onDocument?: (info: { url: string; kind: string; pages?: number; scanned?: boolean; truncated: boolean }) => void;
}

/**
 * Fetch `url` and, when the bytes are a supported document, return its envelope
 * HTML. Returns null when the response is not a document (the caller renders it as
 * a page) or the fetch itself failed. Throws DocumentError when it IS a document
 * that cannot be extracted (too large, encrypted, corrupt, parse timeout).
 */
export async function fetchDocumentHtml(url: string, opts: DocumentRoutingOptions & { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<string | null> {
  const lim = { ...documentLimitsFromEnv(opts.env), ...opts.limits };
  const fetchBytes = opts.fetchBytes ?? fetchDocumentBytes;
  let got: FetchedBytes;
  try {
    got = await fetchBytes(url, {
      maxBytes: lim.maxBytes,
      timeoutMs: Math.min(opts.timeoutMs ?? lim.timeoutMs, lim.timeoutMs),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (err) {
    if (err instanceof DocumentError) throw err;
    return null;
  }
  if (got.status < 200 || got.status >= 300) return null;
  // The bytes decide. A response labelled as a document whose bytes are not one
  // (often an HTML error page) renders as a page instead.
  if (!sniffDocument(got.bytes)) return null;
  const { extraction, blocks } = await extractDocument(got.bytes, { limits: lim });
  opts.onDocument?.({
    url: got.url,
    kind: extraction.kind,
    ...(extraction.pages !== undefined ? { pages: extraction.pages } : {}),
    ...(extraction.scanned !== undefined ? { scanned: extraction.scanned } : {}),
    truncated: extraction.truncated,
  });
  return documentToHtml(extraction, blocks, got.url);
}

type RenderOpts = { timeoutMs?: number; signal?: AbortSignal } | undefined;

/**
 * Wrap an HTML renderer with document routing:
 *  1. a URL whose extension names a document is fetched directly first;
 *  2. a render that aborts as a download, or yields a PDF viewer shell, is retried
 *     as a document fetch;
 *  3. anything that is not a document renders exactly as before.
 */
export function withDocumentRouting<O extends RenderOpts>(
  render: (url: string, opts?: O) => Promise<string>,
  opts: DocumentRoutingOptions = {},
): (url: string, opts?: O) => Promise<string> {
  return async (url: string, ropts?: O): Promise<string> => {
    if (!documentsEnabled(opts.env)) return render(url, ropts);
    const docOpts = {
      ...opts,
      ...(ropts?.timeoutMs !== undefined ? { timeoutMs: ropts.timeoutMs } : {}),
      ...(ropts?.signal ? { signal: ropts.signal } : {}),
    };
    if (kindFromUrl(url)) {
      const doc = await fetchDocumentHtml(url, docOpts);
      if (doc) return doc;
    }
    let html: string;
    try {
      html = await render(url, ropts);
    } catch (err) {
      if (isDownloadNavigationError(err)) {
        const doc = await fetchDocumentHtml(url, docOpts);
        if (doc) return doc;
      }
      throw err;
    }
    if (isViewerShell(html)) {
      const doc = await fetchDocumentHtml(url, docOpts);
      if (doc) return doc;
    }
    return html;
  };
}
