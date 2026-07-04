import * as cheerio from "cheerio";

/**
 * Parse a sitemap.xml document. Returns page `<url><loc>` entries and, for a
 * sitemap-index, the child `<sitemap><loc>` entries the caller then fetches.
 * Pure: given XML text, no network. Malformed input yields empty arrays.
 */
export function parseSitemap(xml: string): { urls: string[]; sitemaps: string[] } {
  if (!xml || !xml.trim()) return { urls: [], sitemaps: [] };
  let $: cheerio.CheerioAPI;
  try {
    $ = cheerio.load(xml, { xmlMode: true });
  } catch {
    return { urls: [], sitemaps: [] };
  }
  const text = (el: cheerio.Element): string => $(el).text().trim();
  const sitemaps = $("sitemap > loc").map((_, el) => text(el)).get().filter(Boolean);
  const urls = $("url > loc").map((_, el) => text(el)).get().filter(Boolean);
  return { urls, sitemaps };
}
