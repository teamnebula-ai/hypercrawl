import { describe, it, expect } from "vitest";
import { parseSitemap } from "./sitemap.js";

describe("parseSitemap", () => {
  it("extracts page locs from a urlset", () => {
    const xml = `<?xml version="1.0"?><urlset><url><loc>https://x.test/a</loc></url><url><loc>https://x.test/b</loc></url></urlset>`;
    expect(parseSitemap(xml)).toEqual({ urls: ["https://x.test/a", "https://x.test/b"], sitemaps: [] });
  });
  it("extracts child sitemaps from a sitemapindex", () => {
    const xml = `<sitemapindex><sitemap><loc>https://x.test/sm1.xml</loc></sitemap></sitemapindex>`;
    expect(parseSitemap(xml)).toEqual({ urls: [], sitemaps: ["https://x.test/sm1.xml"] });
  });
  it("returns empty for malformed input", () => {
    expect(parseSitemap("not xml")).toEqual({ urls: [], sitemaps: [] });
    expect(parseSitemap("")).toEqual({ urls: [], sitemaps: [] });
  });
});
