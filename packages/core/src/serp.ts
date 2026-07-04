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
    if (seen.has(target)) return;
    seen.add(target);
    const title = $a.text().trim();
    const snippet = $a.closest(".result, .result__body, .web-result").find(".result__snippet").first().text().trim();
    out.push({ url: target, title, ...(snippet ? { snippet } : {}) });
  });
  return out;
}
