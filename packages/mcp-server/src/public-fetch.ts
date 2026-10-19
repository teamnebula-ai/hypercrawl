import { lookup } from "node:dns/promises";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import type { RequestOptions } from "node:https";
import { BlockList, isIP } from "node:net";
import { marked } from "marked";

const reserved = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) reserved.addSubnet(address, prefix, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  reserved.addSubnet(address, prefix, "ipv6");
}

/** Anonymous research must never dial private, metadata, or special-use addresses. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !reserved.check(address, "ipv4");
  return family === 6 && globalV6.check(address, "ipv6") && !reserved.check(address, "ipv6");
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
  return url;
}

interface TextResponse { status: number; location?: string; text: string }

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
        Accept: "text/html,application/xhtml+xml,application/xml,text/xml,text/plain",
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
      if (status < 200 || status >= 300 || !/^(text\/(html|plain|xml|markdown)|application\/(xhtml\+xml|xml))\b/i.test(type) ||
          (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")) {
        response.resume();
        reject(new Error(`public HTTP did not return readable text (HTTP ${status})`));
        return;
      }
      let bytes = 0;
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) response.destroy(new Error("public HTTP response exceeds size limit"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status, text: /^text\/markdown\b/i.test(type) ? marked.parse(text, { async: false }) : text });
        } catch (error) { reject(error); }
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
