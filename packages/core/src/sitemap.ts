import * as cheerio from "./cheerio.js";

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
  const locs = (sel: string): string[] =>
    $(sel).map((_, el) => $(el).text().trim()).get().filter(Boolean);
  return { urls: locs("url > loc"), sitemaps: locs("sitemap > loc") };
}
