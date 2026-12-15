import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  parseRanked,
  bucketOf,
  registrableDomain,
  makeRng,
  shuffled,
  detectChallenge,
  detectSpa,
  htmlLang,
  classifyUrl,
  parseSitemap,
  probeSite,
  runSampler,
  QUOTAS,
  buildDrawOrder,
  manifestHosts,
  loadExcludeHosts,
  type FetchLike,
} from "./sample.js";
import type { SampledUrl } from "./types.js";

const html = (body: string, lang = "en") => `<!doctype html><html lang="${lang}"><head><title>t</title></head><body>${body}</body></html>`;
const articleText = "<p>" + "Lorem ipsum dolor sit amet consectetur. ".repeat(40) + "</p>";

type Handler = (url: URL) => Response | undefined;
function fakeFetch(handler: Handler, log: string[] = []): FetchLike {
  return async (input) => {
    const u = new URL(String(input));
    log.push(u.href);
    const r = handler(u);
    return r ?? new Response("not found", { status: 404 });
  };
}
const noSleep = async () => {};
const opts = { delayMs: 0, maxRequests: 5, seed: 42 };
const allOpen = () => 100;

describe("ranked list + buckets", () => {
  it("parses rank,domain lines, tolerating header, blanks, quotes and bad rows", () => {
    const r = parseRanked('rank,domain\n1,Google.com\n\n2,"example.org"\nx,bad\n3,\n4,not a domain\n');
    expect(r).toEqual([
      { rank: 1, domain: "google.com" },
      { rank: 2, domain: "example.org" },
    ]);
  });
  it("assigns rank buckets", () => {
    expect(bucketOf(1)).toBe("top-1k");
    expect(bucketOf(1000)).toBe("top-1k");
    expect(bucketOf(1001)).toBe("1k-10k");
    expect(bucketOf(10001)).toBe("10k-100k");
    expect(bucketOf(100001)).toBe("100k-1M");
    expect(bucketOf(2_000_000)).toBe("100k-1M");
  });
});

describe("registrableDomain", () => {
  it("strips www and reduces to registrable domain", () => {
    expect(registrableDomain("www.example.com")).toBe("example.com");
    expect(registrableDomain("blog.shop.example.com")).toBe("example.com");
    expect(registrableDomain("news.example.co.uk")).toBe("example.co.uk");
    expect(registrableDomain("EXAMPLE.com")).toBe("example.com");
  });
});

describe("seeded PRNG", () => {
  it("is deterministic per seed and differs across seeds", () => {
    const a = shuffled([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], makeRng(42));
    const b = shuffled([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], makeRng(42));
    const c = shuffled([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], makeRng(43));
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    expect([...a].sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});

describe("detectChallenge", () => {
  it("flags 403 with a challenge page body", () => {
    expect(detectChallenge({ status: 403, headers: new Headers(), body: "<title>Just a moment...</title><div id='cf-chl-widget'>" })).toBe(true);
  });
  it("flags vendor mitigation headers on blocking statuses", () => {
    expect(detectChallenge({ status: 403, headers: new Headers({ "cf-mitigated": "challenge" }), body: "" })).toBe(true);
    expect(detectChallenge({ status: 429, headers: new Headers({ "x-datadome": "protected" }), body: "" })).toBe(true);
    expect(detectChallenge({ status: 503, headers: new Headers(), body: "Attention Required! Please enable cookies. Cloudflare Ray ID" })).toBe(true);
  });
  it("does not flag a plain 403 / 404 / healthy 200", () => {
    expect(detectChallenge({ status: 403, headers: new Headers(), body: "Forbidden" })).toBe(false);
    expect(detectChallenge({ status: 404, headers: new Headers({ "cf-mitigated": "challenge" }), body: "" })).toBe(false);
    expect(detectChallenge({ status: 200, headers: new Headers(), body: html(articleText) })).toBe(false);
  });
});

describe("detectSpa", () => {
  it("flags an empty root mount with script bundles", () => {
    const page = `<html><body><div id="root"></div><script src="/a.js"></script><script src="/b.js"></script></body></html>`;
    expect(detectSpa(page)).toBe(true);
    expect(detectSpa(`<html><body><div id="__next"></div><script>${"x".repeat(60_000)}</script></body></html>`)).toBe(true);
  });
  it("does not flag a text-rich server-rendered page, even with a root div", () => {
    expect(detectSpa(html(`<div id="root">${articleText}</div><script src="/a.js"></script>`))).toBe(false);
  });
  it("does not flag a tiny static page with no JS", () => {
    expect(detectSpa("<html><body><p>hi</p></body></html>")).toBe(false);
  });
});

describe("htmlLang", () => {
  it("reads the html lang attribute", () => {
    expect(htmlLang('<html lang="fr-FR">')).toBe("fr-fr");
    expect(htmlLang("<HTML class=x LANG='en'>")).toBe("en");
    expect(htmlLang("<html>")).toBeNull();
  });
});

describe("classifyUrl", () => {
  const c = (u: string) => classifyUrl(u);
  it("classifies by URL pattern", () => {
    expect(c("https://a.com/products/blue-shoe")).toBe("product");
    expect(c("https://a.com/dp/B0123")).toBe("product");
    expect(c("https://a.com/p/12345")).toBe("product");
    expect(c("https://a.com/item/9")).toBe("product");
    expect(c("https://a.com/jobs/senior-engineer")).toBe("job");
    expect(c("https://a.com/careers/open-role-1")).toBe("job");
    expect(c("https://boards.greenhouse.io/acme/jobs/123")).toBe("job");
    expect(c("https://docs.a.com/getting-started")).toBe("docs");
    expect(c("https://a.com/docs/install")).toBe("docs");
    expect(c("https://a.com/reference/foo")).toBe("docs");
    expect(c("https://a.com/blog/hello-world")).toBe("article");
    expect(c("https://a.com/news/story")).toBe("article");
    expect(c("https://a.com/2023/05/some-story")).toBe("article");
    expect(c("https://a.com/collections/summer")).toBe("listing");
    expect(c("https://a.com/category/shoes")).toBe("listing");
    expect(c("https://a.com/tag/news")).toBe("listing");
    expect(c("https://a.com/search?q=x")).toBe("listing");
  });
  it("returns null for unclassifiable, asset and index-only URLs", () => {
    expect(c("https://a.com/about")).toBeNull();
    expect(c("https://a.com/")).toBeNull();
    expect(c("https://a.com/blog/")).toBeNull();
    expect(c("https://a.com/products/photo.jpg")).toBeNull();
  });
});

describe("parseSitemap", () => {
  it("reads urlset locs and entity-decodes", () => {
    const r = parseSitemap("<urlset><url><loc>https://a.com/x?a=1&amp;b=2</loc></url><url><loc> https://a.com/y </loc></url></urlset>");
    expect(r).toEqual({ kind: "urlset", locs: ["https://a.com/x?a=1&b=2", "https://a.com/y"] });
  });
  it("identifies a sitemap index", () => {
    const r = parseSitemap("<sitemapindex><sitemap><loc>https://a.com/s1.xml</loc></sitemap></sitemapindex>");
    expect(r).toEqual({ kind: "index", locs: ["https://a.com/s1.xml"] });
  });
});

function sitemapFor(host: string, paths: string[]) {
  return `<urlset>${paths.map((p) => `<url><loc>https://${host}${p}</loc></url>`).join("")}</urlset>`;
}

describe("probeSite", () => {
  const deps = (handler: Handler, log: string[] = []) => ({ fetch: fakeFetch(handler, log), sleep: noSleep });

  it("refuses when robots.txt disallows the capture UA token", async () => {
    const log: string[] = [];
    const r = await probeSite("blocked.test", deps((u) => {
      if (u.pathname === "/robots.txt") return new Response("User-agent: HyperCrawlBench\nDisallow: /\n");
      return new Response(html(articleText));
    }, log), opts, allOpen);
    expect(r).toMatchObject({ kind: "skip", reason: "robots-disallow", robotsRefused: true });
    expect(log).toEqual(["https://blocked.test/robots.txt"]);
  });

  it("treats an unreachable (5xx) robots.txt as a refusal, like capture", async () => {
    const r = await probeSite("down.test", deps((u) => (u.pathname === "/robots.txt" ? new Response("x", { status: 503 }) : undefined)), opts, allOpen);
    expect(r).toMatchObject({ kind: "skip", reason: "robots-unreachable", robotsRefused: true });
  });

  it("treats a 404 robots.txt as no rules", async () => {
    const r = await probeSite("norobots.test", deps((u) => {
      if (u.pathname === "/") return new Response(html(articleText), { headers: { "content-type": "text/html" } });
      if (u.pathname === "/sitemap.xml") return new Response(sitemapFor("norobots.test", ["/blog/a", "/blog/b"]));
      return undefined;
    }), opts, allOpen);
    expect(r.kind).toBe("sampled");
  });

  it("classifies a challenge homepage as the challenge stratum", async () => {
    const r = await probeSite("guarded.test", deps((u) => {
      if (u.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /\n");
      return new Response("<title>Just a moment...</title>", { status: 403, headers: { "cf-mitigated": "challenge", "content-type": "text/html" } });
    }), opts, allOpen);
    expect(r).toMatchObject({ kind: "sampled", stratum: "challenge", picks: [{ url: "https://guarded.test/", category: "challenge" }] });
  });

  it("classifies an empty-shell homepage as spa", async () => {
    const r = await probeSite("shell.test", deps((u) => {
      if (u.pathname === "/") return new Response(`<html lang="en"><body><div id="root"></div><script src="/a.js"></script><script src="/b.js"></script></body></html>`, { headers: { "content-type": "text/html" } });
      return undefined;
    }), opts, allOpen);
    expect(r).toMatchObject({ kind: "sampled", stratum: "spa", picks: [{ category: "spa" }] });
  });

  it("classifies a non-English site as nonEnglish with the page-type category", async () => {
    const r = await probeSite("fr.test", deps((u) => {
      if (u.pathname === "/") return new Response(html(articleText, "fr"), { headers: { "content-type": "text/html" } });
      if (u.pathname === "/sitemap.xml") return new Response(sitemapFor("fr.test", ["/produits", "/products/chaise", "/about"]));
      return undefined;
    }), opts, allOpen);
    expect(r).toMatchObject({ kind: "sampled", stratum: "nonEnglish", picks: [{ url: "https://fr.test/products/chaise", category: "product" }] });
  });

  it("picks at most 2 URLs from sitemap, same host, by URL pattern, honouring robots", async () => {
    const r = await probeSite("shop.test", deps((u) => {
      if (u.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /blog/secret\nSitemap: https://shop.test/map.xml\n");
      if (u.pathname === "/") return new Response(html(articleText), { headers: { "content-type": "text/html" } });
      if (u.pathname === "/map.xml") {
        return new Response(
          `<urlset>${["/blog/secret", "/blog/a", "/blog/b", "/products/x", "/products/y", "/jobs/j1"].map((p) => `<url><loc>https://shop.test${p}</loc></url>`).join("")}<url><loc>https://other.test/blog/z</loc></url></urlset>`,
        );
      }
      return undefined;
    }), opts, allOpen);
    expect(r.kind).toBe("sampled");
    if (r.kind !== "sampled") return;
    expect(r.picks.length).toBeLessThanOrEqual(2);
    expect(r.picks.length).toBeGreaterThan(0);
    for (const p of r.picks) {
      expect(p.url).toMatch(/^https:\/\/shop\.test\//);
      expect(p.url).not.toContain("secret");
      expect(p.category).toBe(classifyUrl(p.url));
    }
  });

  it("follows one sitemap index level and caps total requests", async () => {
    const log: string[] = [];
    const r = await probeSite("big.test", deps((u) => {
      if (u.pathname === "/") return new Response(html(articleText), { headers: { "content-type": "text/html" } });
      if (u.pathname === "/sitemap.xml") return new Response("<sitemapindex><sitemap><loc>https://big.test/s1.xml</loc></sitemap><sitemap><loc>https://big.test/s2.xml</loc></sitemap></sitemapindex>");
      if (u.pathname === "/s1.xml" || u.pathname === "/s2.xml") return new Response(sitemapFor("big.test", ["/news/one", "/news/two"]));
      return undefined;
    }, log), opts, allOpen);
    expect(r.kind).toBe("sampled");
    expect(log.length).toBeLessThanOrEqual(5);
    expect(log.filter((l) => /\/s[12]\.xml$/.test(l)).length).toBe(1);
  });

  it("skips when the homepage is a plain error, and when no sitemap URL is classifiable", async () => {
    const r1 = await probeSite("gone.test", deps((u) => (u.pathname === "/" ? new Response("nope", { status: 500 }) : undefined)), opts, allOpen);
    expect(r1).toMatchObject({ kind: "skip", reason: "homepage-http-500" });
    const r2 = await probeSite("plain.test", deps((u) => {
      if (u.pathname === "/") return new Response(html(articleText), { headers: { "content-type": "text/html" } });
      if (u.pathname === "/sitemap.xml") return new Response(sitemapFor("plain.test", ["/about", "/contact"]));
      return undefined;
    }), opts, allOpen);
    expect(r2).toMatchObject({ kind: "skip", reason: "no-classifiable-url" });
  });

  it("skips early (no sitemap fetch) when the target stratum is already full", async () => {
    const log: string[] = [];
    const r = await probeSite("guarded2.test", deps((u) => {
      if (u.pathname === "/") return new Response("x", { status: 403, headers: { "cf-mitigated": "challenge", "content-type": "text/html" } });
      return undefined;
    }, log), opts, (s) => (s === "challenge" ? 0 : 10));
    expect(r).toMatchObject({ kind: "skip", reason: "stratum-full:challenge" });
  });

  it("never exceeds 1 request/second per host (fake clock)", async () => {
    let clock = 0;
    const times: number[] = [];
    const fetch: FetchLike = async (input) => {
      const u = new URL(String(input));
      times.push(clock);
      if (u.pathname === "/") return new Response(html(articleText), { headers: { "content-type": "text/html" } });
      if (u.pathname === "/sitemap.xml") return new Response(sitemapFor("slow.test", ["/blog/a", "/blog/b"]));
      return new Response("", { status: 404 });
    };
    await probeSite("slow.test", { fetch, sleep: async (ms) => { clock += ms; }, now: () => clock }, { ...opts, delayMs: 1000 }, allOpen);
    expect(times.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(1000);
  });
});

describe("runSampler", () => {
  function mkSite(i: number) {
    return { rank: i, domain: `site${i}.test` };
  }
  const siteHandler: Handler = (u) => {
    const m = /^site(\d+)\.test$/.exec(u.hostname);
    if (!m) return undefined;
    const i = Number(m[1]);
    if (u.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /\n");
    if (u.pathname === "/") {
      if (i % 5 === 0) return new Response("blocked", { status: 403, headers: { "cf-mitigated": "challenge", "content-type": "text/html" } });
      return new Response(html(articleText), { headers: { "content-type": "text/html" } });
    }
    if (u.pathname === "/sitemap.xml") return new Response(sitemapFor(u.hostname, ["/blog/a", "/blog/b", "/blog/c", "/products/p1"]));
    return undefined;
  };
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "sample-test-"));
  const base = (outDir: string, extra: object = {}) => ({
    ranked: Array.from({ length: 60 }, (_, i) => mkSite(i + 1)),
    excludeHosts: new Set<string>(),
    outDir,
    seed: 42,
    quotas: { ...Object.fromEntries(Object.keys(QUOTAS).map((k) => [k, 0])), article: 6, challenge: 3 } as typeof QUOTAS,
    maxSites: 60,
    maxMinutes: 5,
    concurrency: 4,
    delayMs: 0,
    ...extra,
  });

  it("fills quotas, caps 2 URLs/host, writes sampled.json, lists and stats", async () => {
    const out = tmp();
    const stats = await runSampler(base(out), { fetch: fakeFetch(siteHandler), sleep: noSleep });
    const sampled: SampledUrl[] = JSON.parse(fs.readFileSync(path.join(out, "sampled.json"), "utf8"));
    const by = (s: string) => sampled.filter((x) => x.stratum === s);
    expect(by("article").length).toBe(6);
    expect(by("challenge").length).toBe(3);
    expect(sampled.every((x) => x.split === "holdout" && /^ranked-list:(top-1k|1k-10k|10k-100k|100k-1M)$/.test(x.frame) && x.seed === 42)).toBe(true);
    const perHost = new Map<string, number>();
    for (const s of sampled) perHost.set(s.host, (perHost.get(s.host) ?? 0) + 1);
    expect(Math.max(...perHost.values())).toBeLessThanOrEqual(2);
    // lists
    const art = fs.readFileSync(path.join(out, "lists", "article.txt"), "utf8");
    const lines = art.split("\n").filter((l) => l && !l.startsWith("#"));
    expect(lines.length).toBe(6);
    for (const l of lines) expect(l).toMatch(/^https:\/\/\S+ article$/);
    expect(fs.existsSync(path.join(out, "lists", "challenge.txt"))).toBe(true);
    // stats
    const st = JSON.parse(fs.readFileSync(path.join(out, "sample-stats.json"), "utf8"));
    expect(st.perStratum.article).toMatchObject({ quota: 6, got: 6, shortfall: 0 });
    expect(st.sitesProbed).toBe(stats.sitesProbed);
    expect(st.sitesProbed).toBeLessThan(60); // stopped once quotas were full
    expect(st).toHaveProperty("skips");
    expect(st).toHaveProperty("robotsRefusals");
  });

  it("is host-disjoint from the exclude set (host and www/registrable)", async () => {
    const out = tmp();
    const excludeHosts = new Set(["site1.test", "site2.test", "site3.test"]);
    await runSampler(base(out, { excludeHosts }), { fetch: fakeFetch(siteHandler), sleep: noSleep });
    const sampled: SampledUrl[] = JSON.parse(fs.readFileSync(path.join(out, "sampled.json"), "utf8"));
    for (const s of sampled) expect(excludeHosts.has(s.host)).toBe(false);
    const st = JSON.parse(fs.readFileSync(path.join(out, "sample-stats.json"), "utf8"));
    expect(st.excludedSites).toBe(3);
  });

  it("reports shortfalls honestly when the site cap runs out", async () => {
    const out = tmp();
    const st = await runSampler(base(out, { maxSites: 2 }), { fetch: fakeFetch(siteHandler), sleep: noSleep });
    expect(st.sitesProbed).toBeLessThanOrEqual(2);
    expect(st.perStratum.article!.shortfall).toBeGreaterThan(0);
    expect(st.stopReason).toBe("max-sites");
  });

  it("is resumable: a re-run with the same seed and out dir continues, never re-probing", async () => {
    const out = tmp();
    const log1: string[] = [];
    await runSampler(base(out, { maxSites: 4 }), { fetch: fakeFetch(siteHandler, log1), sleep: noSleep });
    const first: SampledUrl[] = JSON.parse(fs.readFileSync(path.join(out, "sampled.json"), "utf8"));
    const log2: string[] = [];
    await runSampler(base(out), { fetch: fakeFetch(siteHandler, log2), sleep: noSleep });
    const second: SampledUrl[] = JSON.parse(fs.readFileSync(path.join(out, "sampled.json"), "utf8"));
    const hosts1 = new Set(log1.map((l) => new URL(l).host));
    const hosts2 = new Set(log2.map((l) => new URL(l).host));
    for (const h of hosts1) expect(hosts2.has(h)).toBe(false);
    for (const f of first) expect(second.some((s) => s.url === f.url)).toBe(true);
    expect(second.filter((x) => x.stratum === "article").length).toBe(6);
  });

  it("refuses to resume with a different seed", async () => {
    const out = tmp();
    await runSampler(base(out, { maxSites: 2 }), { fetch: fakeFetch(siteHandler), sleep: noSleep });
    await expect(runSampler(base(out, { seed: 7 }), { fetch: fakeFetch(siteHandler), sleep: noSleep })).rejects.toThrow(/seed/);
  });

  it("makes no real network calls: only the injected fetch is used", async () => {
    const out = tmp();
    const real = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error("network touched"); }) as typeof fetch;
    try {
      await runSampler(base(out, { maxSites: 3 }), { fetch: fakeFetch(siteHandler), sleep: noSleep });
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("host exclusion from several files", () => {
  it("reads hosts from a capture manifest (url and finalUrl), a gold array and a sampled array", () => {
    const manifest = JSON.stringify({ entries: [{ url: "https://a.example/x", finalUrl: "https://www.b.example/y" }] });
    expect([...manifestHosts(manifest)].sort()).toEqual(["a.example", "www.b.example"]);
    const gold = JSON.stringify([{ pageId: "p", url: "https://c.example/z", split: "dev" }]);
    expect([...manifestHosts(gold)]).toEqual(["c.example"]);
    const sampled = JSON.stringify([{ url: "https://d.example/", host: "d.example" }, { host: "e.example" }]);
    expect([...manifestHosts(sampled)].sort()).toEqual(["d.example", "e.example"]);
  });

  it("unions hosts across files and the draw order drops them all", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sample-excl-"));
    const f1 = path.join(dir, "gold.json");
    const f2 = path.join(dir, "manifest.json");
    fs.writeFileSync(f1, JSON.stringify([{ url: "https://www.one.example/a" }]));
    fs.writeFileSync(f2, JSON.stringify({ entries: [{ url: "https://two.example/b" }] }));
    const hosts = loadExcludeHosts([f1, f2]);
    expect([...hosts].sort()).toEqual(["two.example", "www.one.example"]);
    const ranked = parseRanked("1,one.example\n2,two.example\n3,three.example\n");
    const { order, excluded } = buildDrawOrder({ ranked, excludeHosts: hosts, seed: 7 });
    expect(excluded).toBe(2);
    expect(order.map((s) => s.domain)).toEqual(["three.example"]);
  });

  it("throws on a missing exclude file rather than silently excluding nothing", () => {
    expect(() => loadExcludeHosts(["/nonexistent/exclude.json"])).toThrow();
  });
});
