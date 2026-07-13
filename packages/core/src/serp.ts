import * as cheerio from "cheerio";

export interface SerpResult {
  url: string;
  title: string;
  snippet?: string;
}

/**
 * Parse a DuckDuckGo HTML results page (html.duckduckgo.com/html/) into organic results.
 * DDG wraps target URLs in a `//duckduckgo.com/l/?uddg=<encoded>` redirect; we decode that
 * back to the real URL. Pure — no network. Non-http(s) targets and duplicates are dropped.
 */
export function parseDuckDuckGoHtml(html: string): SerpResult[] {
  const $ = cheerio.load(html);
  const out: SerpResult[] = [];
  const seen = new Set<string>();
  $("a.result__a").each((_, el) => {
    const $a = $(el);
    const rawHref = $a.attr("href");
    if (!rawHref) return;
    let target: string;
    try {
      const u = new URL(rawHref, "https://duckduckgo.com");
      target = u.searchParams.get("uddg") ?? u.toString();
    } catch {
      return;
    }
    if (target.startsWith("//")) target = "https:" + target;
    if (!/^https?:\/\//i.test(target)) return; // skip javascript:, mailto:, etc.
    // Organic external results always go through the /l/?uddg= redirect to a non-DDG
    // host. An href that resolves back to a duckduckgo.com host (an ad's y.js tracking
    // link, an internal settings/search link) is not an organic result — drop it
    // (mirrors the internal-host guard in parseBraveHtml).
    try {
      if (/(^|\.)duckduckgo\.com$/i.test(new URL(target).hostname)) return;
    } catch {
      return;
    }
    if (seen.has(target)) return;
    seen.add(target);
    const title = $a.text().trim();
    const snippet = $a.closest(".result, .result__body, .web-result").find(".result__snippet").first().text().trim();
    out.push({ url: target, title, ...(snippet ? { snippet } : {}) });
  });
  return out;
}

/**
 * Parse a Bing HTML results page (www.bing.com/search) into organic results. Organic
 * results are `li.b_algo`; ads (`li.b_ad`) are skipped. Bing hrefs are absolute. Pure.
 */
export function parseBingHtml(html: string): SerpResult[] {
  const $ = cheerio.load(html);
  const out: SerpResult[] = [];
  const seen = new Set<string>();
  $("li.b_algo").each((_, el) => {
    const $li = $(el);
    const $a = $li.find("h2 a[href]").first();
    const href = $a.attr("href");
    if (!href || !/^https?:\/\//i.test(href)) return;
    if (seen.has(href)) return;
    seen.add(href);
    const title = $a.text().trim();
    const snippet = $li.find(".b_caption p").first().text().trim();
    out.push({ url: href, title, ...(snippet ? { snippet } : {}) });
  });
  return out;
}

/**
 * Parse a Brave Search HTML results page (search.brave.com/search) into organic results.
 * Results live in `.snippet` blocks; internal Brave links (same host as the search page)
 * and non-http(s) targets are dropped. `baseUrl` resolves relative hrefs. Pure.
 */
export function parseBraveHtml(baseUrl: string, html: string): SerpResult[] {
  const base = new URL(baseUrl);
  const $ = cheerio.load(html);
  const out: SerpResult[] = [];
  const seen = new Set<string>();
  $(".snippet a[href]").each((_, el) => {
    const $a = $(el);
    const href = $a.attr("href");
    if (!href) return;
    let u: URL;
    try {
      u = new URL(href, base);
    } catch {
      return;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return;
    if (u.host === base.host) return; // internal Brave link, not an organic result
    const url = u.toString();
    if (seen.has(url)) return;
    seen.add(url);
    const title = ($a.find(".title").first().text().trim() || $a.text().trim());
    const snippet = $a.closest(".snippet").find(".snippet-description").first().text().trim();
    out.push({ url, title, ...(snippet ? { snippet } : {}) });
  });
  return out;
}

/** Parse a SearXNG JSON response (`?format=json`) into organic results. Pure. */
export function parseSearxngJson(body: string): SerpResult[] {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return [];
  }
  const results = (data as { results?: unknown[] }).results;
  if (!Array.isArray(results)) return [];
  const out: SerpResult[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    const rec = r as { url?: unknown; title?: unknown; content?: unknown };
    if (typeof rec.url !== "string" || !/^https?:\/\//i.test(rec.url)) continue;
    if (seen.has(rec.url)) continue;
    seen.add(rec.url);
    const title = typeof rec.title === "string" ? rec.title : "";
    const snippet = typeof rec.content === "string" ? rec.content.trim() : "";
    out.push({ url: rec.url, title, ...(snippet ? { snippet } : {}) });
  }
  return out;
}

/** Extra config a provider may need (e.g. a self-hosted SearXNG instance URL). */
export interface SerpProviderOpts {
  searxngBaseUrl?: string;
}

/** A pluggable search provider: builds the query URL and parses the response body. */
export interface SerpProvider {
  id: string;
  /** Whether the response body is JSON (vs HTML) — steers content-type handling by the caller. */
  json?: boolean;
  searchUrl(query: string, opts?: SerpProviderOpts): string;
  parse(body: string, baseUrl: string): SerpResult[];
}

const duckduckgo: SerpProvider = {
  id: "duckduckgo",
  searchUrl: (q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
  parse: (body) => parseDuckDuckGoHtml(body),
};

const bing: SerpProvider = {
  id: "bing",
  searchUrl: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}`,
  parse: (body) => parseBingHtml(body),
};

const brave: SerpProvider = {
  id: "brave",
  searchUrl: (q) => `https://search.brave.com/search?q=${encodeURIComponent(q)}`,
  parse: (body, baseUrl) => parseBraveHtml(baseUrl, body),
};

const searxng: SerpProvider = {
  id: "searxng",
  json: true,
  searchUrl: (q, opts) => {
    const base = opts?.searxngBaseUrl;
    if (!base) throw new Error("searxng provider requires a base URL (searxngBaseUrl / HYPERCRAWL_SEARXNG_URL)");
    return `${base.replace(/\/$/, "")}/search?q=${encodeURIComponent(q)}&format=json`;
  },
  parse: (body) => parseSearxngJson(body),
};

/** All built-in search providers, keyed by id. */
export const SERP_PROVIDERS = { duckduckgo, bing, brave, searxng } satisfies Record<string, SerpProvider>;

/** Look up a provider by id (undefined when unknown). */
export function getSerpProvider(id: string): SerpProvider | undefined {
  return (SERP_PROVIDERS as Record<string, SerpProvider>)[id];
}
