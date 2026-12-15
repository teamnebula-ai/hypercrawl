import { describe, expect, it } from "vitest";
import { discoverSiblings, pickSiblings } from "./revisit-discover.js";

describe("pickSiblings", () => {
  const urls = [
    "https://shop.example.test/products/item-a", "https://shop.example.test/products/item-b", "https://shop.example.test/about",
    "https://other.example.test/products/item-c", "https://shop.example.test/products/item-d/extra", "https://www.shop.example.test/products/item-e",
    "https://shop.example.test/products/item-known",
  ];
  it("keeps only same host + same path template, drops known URLs, is deterministic", () => {
    const got = pickSiblings(urls, "shop.example.test", "/products/:slug", ["https://shop.example.test/products/item-known"], 3);
    expect(got).toEqual(["https://shop.example.test/products/item-a", "https://shop.example.test/products/item-b", "https://www.shop.example.test/products/item-e"]);
    expect(pickSiblings(urls, "shop.example.test", "/products/:slug", [], 1)).toHaveLength(1);
  });
});

describe("discoverSiblings", () => {
  const sm = (urls: string[]) => `<urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`;
  const mk = (files: Record<string, string>) => {
    const seen: string[] = [];
    const fetchText = async (u: string) => { seen.push(u); return u in files ? files[u]! : null; };
    return { fetchText, seen };
  };
  it("reads robots.txt, honours Disallow, follows a Sitemap line and a sitemap index", async () => {
    const { fetchText, seen } = mk({
      "https://shop.example.test/robots.txt": "User-agent: *\nDisallow: /products/item-secret\nSitemap: https://shop.example.test/sm-index.xml\n",
      "https://shop.example.test/sm-index.xml": "<sitemapindex><sitemap><loc>https://shop.example.test/sm-1.xml</loc></sitemap></sitemapindex>",
      "https://shop.example.test/sm-1.xml": sm(["https://shop.example.test/products/item-secret", "https://shop.example.test/products/item-x", "https://shop.example.test/products/item-y", "https://shop.example.test/blog"]),
    });
    const got = await discoverSiblings({ host: "shop.example.test", template: "/products/:slug", known: [], want: 2 }, { fetchText });
    expect(got).toEqual(["https://shop.example.test/products/item-x", "https://shop.example.test/products/item-y"]);
    expect(seen[0]).toBe("https://shop.example.test/robots.txt");
  });
  it("falls back to /sitemap.xml, and returns [] when robots.txt disallows everything", async () => {
    const a = mk({ "https://s.example.test/sitemap.xml": sm(["https://s.example.test/p/1", "https://s.example.test/p/2"]) });
    expect(await discoverSiblings({ host: "s.example.test", template: "/p/:id", known: [], want: 5 }, a)).toHaveLength(2);
    const b = mk({ "https://s.example.test/robots.txt": "User-agent: *\nDisallow: /\n", "https://s.example.test/sitemap.xml": sm(["https://s.example.test/p/1"]) });
    expect(await discoverSiblings({ host: "s.example.test", template: "/p/:id", known: [], want: 5 }, b)).toEqual([]);
  });
  it("makes at most a small, fixed number of requests", async () => {
    const files: Record<string, string> = { "https://s.example.test/robots.txt": "Sitemap: https://s.example.test/i.xml" };
    files["https://s.example.test/i.xml"] = `<sitemapindex>${Array.from({ length: 30 }, (_, i) => `<sitemap><loc>https://s.example.test/c${i}.xml</loc></sitemap>`).join("")}</sitemapindex>`;
    for (let i = 0; i < 30; i++) files[`https://s.example.test/c${i}.xml`] = sm([]);
    const { fetchText, seen } = mk(files);
    await discoverSiblings({ host: "s.example.test", template: "/p/:id", known: [], want: 3 }, { fetchText });
    expect(seen.length).toBeLessThanOrEqual(8);
  });
});
