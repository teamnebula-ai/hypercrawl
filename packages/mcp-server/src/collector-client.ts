import { LINKEDIN_PROFILE_REQUIRED } from "@hypercrawl/core";
import { normalizeLinkedInReadUrl } from "@hypercrawl/bridge";

export interface CollectorPage {
  url: string;
  title: string;
  html: string;
  text: string;
  authenticated: true;
  source: "chrome-profile";
}

type Env = Record<string, string | undefined>;

/** The Collector is not set up or not reachable for this tenant, as opposed to answering badly. */
export class CollectorUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CollectorUnavailableError";
  }
}
const MAX_BYTES = 2 * 1024 * 1024;

/** Read-only, tenant-bound bridge. Never forwards cookies or follows HTTP redirects. */
export function buildCollectorReader(
  env: Env,
  tenantId: () => string,
  fetcher: typeof fetch = globalThis.fetch,
): (url: string) => Promise<CollectorPage> {
  return async (input) => {
    const url = normalizeLinkedInReadUrl(input);
    const endpoint = env.HYPERCRAWL_COLLECTOR_URL;
    const token = env.HYPERCRAWL_COLLECTOR_TOKEN;
    const owner = env.HYPERCRAWL_COLLECTOR_TENANT;
    if (!endpoint || !token || !owner) throw new CollectorUnavailableError(`Collector is not connected. ${LINKEDIN_PROFILE_REQUIRED}`);
    if (owner !== tenantId()) throw new CollectorUnavailableError("Collector is not connected for this tenant.");
    let base: URL;
    try { base = new URL(endpoint); } catch { throw new Error("Collector URL must be a loopback HTTP origin."); }
    if (base.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(base.hostname) ||
      base.username || base.password || base.search || base.hash || base.pathname !== "/") {
      throw new Error("Collector URL must be a loopback HTTP origin.");
    }
    let response: Response;
    try {
      response = await fetcher(new URL("/page", base), {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ url }),
      });
    } catch { throw new CollectorUnavailableError(`Collector is unavailable. ${LINKEDIN_PROFILE_REQUIRED}`); }
    if (!response.ok) {
      // Do not echo potentially sensitive or attacker-controlled response bodies.
      await response.body?.cancel();
      // A gateway error means the tunnel to Chrome is down (the Mac is off), not a bad page.
      if ([502, 503, 504].includes(response.status)) {
        throw new CollectorUnavailableError(`Collector is unavailable (${response.status}). ${LINKEDIN_PROFILE_REQUIRED}`);
      }
      throw new Error(`Collector page read failed (${response.status}). ${LINKEDIN_PROFILE_REQUIRED}`);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Collector returned an empty response.");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > MAX_BYTES) throw new Error("Collector page exceeds the response limit.");
        chunks.push(chunk.value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    let page: CollectorPage;
    try { page = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CollectorPage; }
    catch { throw new Error("Collector returned an invalid page."); }
    if (!page || typeof page !== "object" || page.authenticated !== true || page.source !== "chrome-profile" ||
      typeof page.url !== "string" || typeof page.title !== "string" || typeof page.html !== "string" ||
      typeof page.text !== "string" || !page.text.trim() || !page.html.trim() ||
      normalizeLinkedInReadUrl(page.url) !== url) {
      throw new Error(`Collector did not confirm the requested signed-in page. ${LINKEDIN_PROFILE_REQUIRED}`);
    }
    return { url: page.url, title: page.title, html: page.html, text: page.text, authenticated: true, source: "chrome-profile" };
  };
}
