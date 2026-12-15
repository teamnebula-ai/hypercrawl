import { lookup } from "node:dns/promises";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import type { RequestOptions } from "node:https";
import { isIP } from "node:net";
import { assertAllowedUrlSync, isPublicAddress as isEgressPublicAddress } from "@hypercrawl/core/egress";
import {
  DOCUMENT_ACCEPT,
  DocumentError,
  documentLimitsFromEnv,
  documentToHtml,
  documentsEnabled,
  extractDocument,
  isGenericBinaryType,
  kindFromContentType,
  kindFromUrl,
  sniffDocument,
} from "@hypercrawl/core/documents";
import type { marked as Marked } from "marked";

// marked is loaded with the first markdown response, not at import (start-up cost).
let markedMod: typeof Marked | undefined;
async function loadMarked(): Promise<typeof Marked> {
  markedMod ??= (await import("marked")).marked;
  return markedMod;
}

/**
 * Anonymous research must never dial private, metadata, or special-use addresses.
 * One policy for every egress path: core/src/egress.ts. The private-network escape
 * hatch never applies here.
 */
export function isPublicAddress(address: string): boolean {
  return isEgressPublicAddress(address);
}

export class UnsafePublicUrl extends Error {}

function publicUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new UnsafePublicUrl("public HTTP requires a valid URL"); }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port ||
      (isIP(host) && !isPublicAddress(host))) {
    throw new UnsafePublicUrl("public HTTP requires an anonymous public URL on its default port");
  }
  try { assertAllowedUrlSync(url, { allowPrivate: false }); }
  catch { throw new UnsafePublicUrl("public HTTP requires an anonymous public URL on its default port"); }
  return url;
}

interface TextResponse { status: number; location?: string; text: string }

const TEXT_TYPES = /^(text\/(html|plain|xml|markdown)|application\/(xhtml\+xml|xml))\b/i;
const TEXT_ACCEPT = "text/html,application/xhtml+xml,application/xml,text/xml,text/plain";

/**
 * A PDF / Office response becomes the same document envelope the MCP crawl path
 * returns (htmlToMarkdown gives the extraction's markdown), so research reads a
 * filing or a price list instead of failing on a non-text type. The bytes decide:
 * a document type carrying HTML is not a document.
 */
function documentResponse(url: URL, type: string): boolean {
  if (!documentsEnabled()) return false;
  // A named document type, or a generic binary type (octet-stream, or none at all
  // when the URL's extension names a document): the bytes are sniffed afterwards.
  return kindFromContentType(type) !== null ||
    (isGenericBinaryType(type) && (type.trim() !== "" || kindFromUrl(url.href) !== null));
}

async function documentText(url: URL, bytes: Buffer): Promise<string> {
  if (!sniffDocument(bytes)) throw new Error("public HTTP did not return readable text (document type without a document)");
  try {
    const { extraction, blocks } = await extractDocument(bytes, { limits: documentLimitsFromEnv() });
    return documentToHtml(extraction, blocks, url.href);
  } catch (error) {
    if (error instanceof DocumentError) throw new Error(`public HTTP document could not be read (${error.code}): ${error.message}`);
    throw error;
  }
}

function readText(url: URL, signal: AbortSignal): Promise<TextResponse> {
  return new Promise((resolve, reject) => {
    const get = url.protocol === "https:" ? httpsGet : httpGet;
    const options: RequestOptions & { autoSelectFamily: boolean } = {
      signal,
      autoSelectFamily: false,
      // This is the connection's DNS lookup, not a separate preflight lookup. The
      // socket dials the exact validated address; TLS still verifies the hostname.
      lookup: (hostname, _options, callback) => {
        lookup(hostname, { all: true }).then((addresses) => {
          if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
            callback(new UnsafePublicUrl("public HTTP refused a nonpublic DNS answer"), "", 4);
            return;
          }
          const target = addresses.find(({ family }) => family === 4) ?? addresses[0]!;
          callback(null, target.address, target.family);
        }, (error: Error) => callback(error, "", 4));
      },
      headers: {
        "User-Agent": "HyperCrawl/0.2 public-company-research",
        Accept: documentsEnabled() ? `${TEXT_ACCEPT},${DOCUMENT_ACCEPT.replace(/,\*\/\*;q=0\.5$/, "")};q=0.8` : TEXT_ACCEPT,
        "Accept-Encoding": "identity",
      },
    };
    const req = get(url, options, (response) => {
      const status = response.statusCode ?? 0;
      if ((status >= 300 && status < 400) || status === 404 || status === 410) {
        response.resume();
        resolve({ status, ...(response.headers.location ? { location: response.headers.location } : {}), text: "" });
        return;
      }
      const type = response.headers["content-type"] ?? "";
      const isDocument = status >= 200 && status < 300 && !TEXT_TYPES.test(type) && documentResponse(url, type);
      if (status < 200 || status >= 300 || (!TEXT_TYPES.test(type) && !isDocument) ||
          (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")) {
        response.resume();
        reject(new Error(`public HTTP did not return readable text (HTTP ${status})`));
        return;
      }
      const limit = isDocument ? documentLimitsFromEnv().maxBytes : 2 * 1024 * 1024;
      let bytes = 0;
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > limit) response.destroy(new Error("public HTTP response exceeds size limit"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        if (isDocument) {
          documentText(url, Buffer.concat(chunks)).then((text) => resolve({ status, text }), reject);
          return;
        }
        const text = Buffer.concat(chunks).toString("utf8");
        if (!/^text\/markdown\b/i.test(type)) {
          resolve({ status, text });
          return;
        }
        loadMarked()
          .then((marked) => marked.parse(text, { async: false }))
          .then((html) => resolve({ status, text: html }), reject);
      });
    });
    req.on("error", reject);
  });
}

/** Bounded, credential-free HTTP GET. Redirects stay on the same company host. */
export async function fetchPublicText(raw: string, options: { signal?: AbortSignal } = {}): Promise<string> {
  let url = publicUrl(raw);
  const companyHost = url.hostname.toLowerCase().replace(/^www\./, "");
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(8000)])
    : AbortSignal.timeout(8000);
  for (let hops = 0; hops < 5; hops++) {
    const result = await readText(url, signal);
    if (result.status < 300 || result.status >= 400) return result.text;
    if (!result.location) throw new Error("public HTTP redirect lacks a destination");
    const next = new URL(result.location, url);
    if (next.hostname.toLowerCase().replace(/^www\./, "") !== companyHost ||
        (url.protocol === "https:" && next.protocol !== "https:")) {
      throw new UnsafePublicUrl("public HTTP refused a cross-company or insecure redirect");
    }
    url = publicUrl(next.href);
  }
  throw new Error("public HTTP redirect limit exceeded");
}
