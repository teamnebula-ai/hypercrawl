import { LINKEDIN_PROFILE_REQUIRED } from "@hypercrawl/core";
import { LinkedInSearchResultSchema, normalizeLinkedInReadUrl, type LinkedInReadPage, type LinkedInSearchKind, type LinkedInSearchResult } from "@hypercrawl/bridge";

/** `source` says which browser on the Mac answered: Chrome, or its own LinkedIn browser when Chrome could not. */
export type CollectorPage = LinkedInReadPage;

type Env = Record<string, string | undefined>;

/** The Collector is not set up or not reachable for this tenant, as opposed to answering badly. */
export class CollectorUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CollectorUnavailableError";
  }
}
const MAX_BYTES = 2 * 1024 * 1024;
/** Chrome's own limit plus a cold start of the Mac's LinkedIn browser. A Mac that is off refuses at once. */
const COLLECTOR_TIMEOUT_MS = 105_000;

/** Read-only, tenant-bound bridge. Never forwards cookies or follows HTTP redirects. */
function buildCollectorPost(env: Env, tenantId: () => string, fetcher: typeof fetch) {
  return async (path: "/page" | "/linkedin-search", body: Record<string, string>, timeoutMs: number): Promise<unknown> => {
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
      response = await fetcher(new URL(path, base), {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch { throw new CollectorUnavailableError(`Collector is unavailable. ${LINKEDIN_PROFILE_REQUIRED}`); }
    if (!response.ok) {
      // Do not echo potentially sensitive or attacker-controlled response bodies.
      await response.body?.cancel();
      // A gateway error means the tunnel to Chrome is down (the Mac is off), not a bad page.
      if ([502, 503, 504].includes(response.status)) {
        throw new CollectorUnavailableError(`Collector is unavailable (${response.status}). ${LINKEDIN_PROFILE_REQUIRED}`);
      }
      if (response.status === 404) throw new Error("LinkedIn has no page at this address, or the Mac's Collector does not support this request.");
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
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new Error("Collector returned an invalid page."); }
  };
}

export function buildCollectorReader(env: Env, tenantId: () => string, fetcher: typeof fetch = globalThis.fetch): (url: string) => Promise<CollectorPage> {
  const post = buildCollectorPost(env, tenantId, fetcher);
  return async (input) => {
    const url = normalizeLinkedInReadUrl(input);
    const page = await post("/page", { url }, COLLECTOR_TIMEOUT_MS) as CollectorPage;
    if (!page || typeof page !== "object" || page.authenticated !== true || !["chrome-profile", "local-browser"].includes(page.source) ||
      typeof page.url !== "string" || typeof page.title !== "string" || typeof page.html !== "string" ||
      typeof page.text !== "string" || !page.text.trim() || !page.html.trim() ||
      normalizeLinkedInReadUrl(page.url) !== url) {
      throw new Error(`Collector did not confirm the requested signed-in page. ${LINKEDIN_PROFILE_REQUIRED}`);
    }
    return { url: page.url, title: page.title, html: page.html, text: page.text, authenticated: true, source: page.source };
  };
}

/** LinkedIn's own people and company search, in the Mac's LinkedIn browser. Same tenant binding as page reads. */
export type LinkedInSearcher = (kind: LinkedInSearchKind, keywords: string, timeoutMs: number) => Promise<LinkedInSearchResult>;
export function buildLinkedInSearcher(env: Env, tenantId: () => string, fetcher: typeof fetch = globalThis.fetch): LinkedInSearcher {
  const post = buildCollectorPost(env, tenantId, fetcher);
  return async (kind, keywords, timeoutMs) => LinkedInSearchResultSchema.parse(await post("/linkedin-search", { kind, keywords }, timeoutMs));
}

/**
 * The LinkedIn search a web query is really asking for: one `site:linkedin.com/in` or
 * `/company` filter plus plain words. Anything with another operator keeps the web engines,
 * because LinkedIn would read the operator as words.
 */
export function linkedInSiteQuery(query: string): { kind: LinkedInSearchKind; keywords: string } | undefined {
  const site = /(?:^|\s)site:(?:https?:\/\/)?(?:www\.)?linkedin\.com\/(in|company)\/?(?=\s|$)/i.exec(query);
  if (!site) return undefined;
  const keywords = query.replace(site[0], " ").replace(/\s+/g, " ").trim();
  if (!keywords || keywords.length > 200 || /(?:^|\s)(?:-\S|OR(?=\s)|\||[a-z]+:\S)/.test(keywords)) return undefined;
  return { kind: site[1]!.toLowerCase() === "in" ? "people" : "companies", keywords };
}
