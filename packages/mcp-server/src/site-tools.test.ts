import { describe, it, expect, beforeEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerSiteTools } from "./site-tools.js";

const SITE: Record<string, string> = {
  "https://x.test/": `<a href="/a">a</a><a href="/b">b</a>`,
  "https://x.test/a": `<h1>A</h1><a href="/">home</a>`,
  "https://x.test/b": `<h1>B</h1>`,
  "https://x.test/sitemap.xml": `<urlset><url><loc>https://x.test/c</loc></url></urlset>`,
  "https://x.test/c": `<h1>C</h1>`,
};

async function connect() {
  const server = new McpServer({ name: "t", version: "0" });
  registerSiteTools(server, {
    fetchHtml: async (url) => SITE[url] ?? "",
    registry: { recordRequest: async () => undefined },
    tenantId: "t",
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parse(res: any) {
  return JSON.parse(res.content[0].text);
}

describe("site tools", () => {
  let client: Awaited<ReturnType<typeof connect>>;
  beforeEach(async () => {
    client = await connect();
  });

  it("hypercrawl_map returns the same-origin url inventory incl. sitemap seeds", async () => {
    const out = parse(await client.callTool({ name: "hypercrawl_map", arguments: { url: "https://x.test/" } }));
    expect(out.urls.sort()).toEqual(["https://x.test/", "https://x.test/a", "https://x.test/b", "https://x.test/c"]);
    expect(out.count).toBe(4);
  });

  it("hypercrawl_crawl_site returns markdown per discovered page", async () => {
    const out = parse(await client.callTool({ name: "hypercrawl_crawl_site", arguments: { url: "https://x.test/", maxPages: 10 } }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const a = out.pages.find((p: any) => p.url === "https://x.test/a");
    expect(a.ok).toBe(true);
    expect(a.markdown).toContain("A");
  });

  it("hypercrawl_crawl_site fetches each page exactly once (no double-fetch)", async () => {
    const calls: Record<string, number> = {};
    const server = new McpServer({ name: "t", version: "0" });
    registerSiteTools(server, {
      fetchHtml: async (url) => {
        calls[url] = (calls[url] ?? 0) + 1;
        return SITE[url] ?? "";
      },
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    await c.callTool({ name: "hypercrawl_crawl_site", arguments: { url: "https://x.test/", maxPages: 10 } });
    // Each content page fetched once (discovery reuses the HTML for markdown).
    expect(calls["https://x.test/a"]).toBe(1);
    expect(calls["https://x.test/b"]).toBe(1);
    expect(calls["https://x.test/"]).toBe(1);
  });

  it("hypercrawl_map respectRobots filters disallowed paths (opt-in)", async () => {
    const ROB: Record<string, string> = {
      "https://r.test/": `<a href="/public">p</a><a href="/private/x">s</a>`,
      "https://r.test/public": `<h1>ok</h1>`,
      "https://r.test/private/x": `<h1>secret</h1>`,
      "https://r.test/robots.txt": "User-agent: *\nDisallow: /private",
      "https://r.test/sitemap.xml": "",
    };
    const mk = () => {
      const server = new McpServer({ name: "t", version: "0" });
      registerSiteTools(server, {
        fetchHtml: async (url) => ROB[url] ?? "",
        registry: { recordRequest: async () => undefined },
        tenantId: "t",
      });
      return server;
    };
    async function call(args: Record<string, unknown>) {
      const [a, b] = InMemoryTransport.createLinkedPair();
      const c = new Client({ name: "c", version: "0" });
      await Promise.all([mk().connect(a), c.connect(b)]);
      return parse(await c.callTool({ name: "hypercrawl_map", arguments: args }));
    }
    const gated = await call({ url: "https://r.test/", respectRobots: true });
    expect(gated.urls).toContain("https://r.test/public");
    expect(gated.urls).not.toContain("https://r.test/private/x");
    const ungated = await call({ url: "https://r.test/" });
    expect(ungated.urls).toContain("https://r.test/private/x"); // default posture ignores robots
  });

  it("hypercrawl_map honors maxPages with a stopped reason", async () => {
    const out = parse(await client.callTool({ name: "hypercrawl_map", arguments: { url: "https://x.test/", maxPages: 1 } }));
    expect(out.stoppedReason).toBe("max_pages");
  });

  it("hypercrawl_crawl_site tracks changes against previousHashes (new/unchanged/changed/removed)", async () => {
    const out1 = parse(await client.callTool({ name: "hypercrawl_crawl_site", arguments: { url: "https://x.test/", maxPages: 10 } }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(out1.pages.every((p: any) => typeof p.contentHash === "string")).toBe(true);
    expect(out1.removed).toBeUndefined(); // no previousHashes -> no change fields
    // Build a prior map: keep /a's real hash (unchanged), give /b a stale hash (changed),
    // and include a URL not in the site (removed). / and /c are absent -> new.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const hashOf = (u: string) => out1.pages.find((p: any) => p.url === u)?.contentHash as string;
    const previousHashes = {
      "https://x.test/a": hashOf("https://x.test/a"),
      "https://x.test/b": "stale-hash",
      "https://x.test/gone": "old",
    };
    const out2 = parse(await client.callTool({ name: "hypercrawl_crawl_site", arguments: { url: "https://x.test/", maxPages: 10, previousHashes } }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const change = (u: string) => out2.pages.find((p: any) => p.url === u)?.change;
    expect(change("https://x.test/a")).toBe("unchanged");
    expect(change("https://x.test/b")).toBe("changed");
    expect(change("https://x.test/")).toBe("new");
    expect(out2.removed).toEqual(["https://x.test/gone"]);
  });

  it("hypercrawl_crawl_site intent=data runs the acquire ladder per crawled page", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    const acquired: string[] = [];
    registerSiteTools(server, {
      fetchHtml: async (url) => SITE[url] ?? "",
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
      runAcquire: async (url) => {
        acquired.push(url);
        return { data: { u: url }, via: "hydration", blocked: false, costUsd: 0.001, slotSeconds: 0 };
      },
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    const out = parse(await c.callTool({ name: "hypercrawl_crawl_site", arguments: { url: "https://x.test/", intent: "data", maxPages: 10 } }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const a1 = out.pages.find((p: any) => p.url === "https://x.test/a");
    expect(a1.ok).toBe(true);
    expect(a1.data).toEqual({ u: "https://x.test/a" });
    expect(a1.via).toBe("hydration");
    expect(acquired).toContain("https://x.test/a");
  });

  it("hypercrawl_crawl_site intent=data halts on the aggregate USD budget", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    let calls = 0;
    registerSiteTools(server, {
      fetchHtml: async (url) => SITE[url] ?? "",
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
      // Each page costs $0.05; a $0.05 total budget is exhausted after exactly one page.
      runAcquire: async (url) => {
        calls++;
        return { data: { u: url }, via: "agent", blocked: false, costUsd: 0.05, slotSeconds: 0 };
      },
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    const out = parse(await c.callTool({ name: "hypercrawl_crawl_site", arguments: { url: "https://x.test/", intent: "data", maxUsd: 0.05, maxPages: 10 } }));
    expect(out.stoppedReason).toBe("max_usd");
    expect(calls).toBe(1); // one page ran; the aggregate budget stopped the rest
  });

  it("hypercrawl_search returns parsed DDG results and honors maxResults", async () => {
    const DDG = `
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fhit.test%2F1">Hit One</a>
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fhit.test%2F2">Hit Two</a>
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fhit.test%2F3">Hit Three</a>`;
    const server = new McpServer({ name: "t", version: "0" });
    registerSiteTools(server, {
      fetchHtml: async (url) => (url.startsWith("https://html.duckduckgo.com/html/") ? DDG : ""),
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    const all = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "foo bar" } }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(all.results.map((r: any) => r.url)).toEqual(["https://hit.test/1", "https://hit.test/2", "https://hit.test/3"]);
    expect(all.count).toBe(3);
    const capped = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "foo bar", maxResults: 1 } }));
    expect(capped.count).toBe(1);
  });

  it("hypercrawl_search scrape=true renders each result to markdown", async () => {
    const DDG = `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fhit.test%2F1">Hit One</a>`;
    const PAGES: Record<string, string> = { "https://hit.test/1": "<h1>Page One Body</h1>" };
    const server = new McpServer({ name: "t", version: "0" });
    registerSiteTools(server, {
      fetchHtml: async (url) => (url.startsWith("https://html.duckduckgo.com/html/") ? DDG : PAGES[url] ?? ""),
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "foo", scrape: true } }));
    expect(out.results[0].markdown).toContain("Page One Body");
  });

  it("hypercrawl_search provider=bing hits the bing endpoint and parses b_algo results", async () => {
    const BING = `<ol id="b_results"><li class="b_algo"><h2><a href="https://b.test/1">Bing One</a></h2><div class="b_caption"><p>bing snip</p></div></li></ol>`;
    let hitUrl = "";
    const server = new McpServer({ name: "t", version: "0" });
    registerSiteTools(server, {
      fetchHtml: async (url) => {
        if (url.startsWith("https://www.bing.com/search")) { hitUrl = url; return BING; }
        return "";
      },
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "hi there", provider: "bing" } }));
    expect(hitUrl).toBe("https://www.bing.com/search?q=hi%20there");
    expect(out.results).toEqual([{ url: "https://b.test/1", title: "Bing One", snippet: "bing snip" }]);
  });

  it("hypercrawl_search provider=searxng uses httpFetch (JSON) and errors without a base URL", async () => {
    const SX = JSON.stringify({ results: [{ url: "https://sx.test/1", title: "SX One", content: "c1" }] });
    const server = new McpServer({ name: "t", version: "0" });
    registerSiteTools(server, {
      fetchHtml: async () => "",
      httpFetch: async (url) => (url.startsWith("https://sx.example/") ? SX : ""),
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    const ok = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "x", provider: "searxng", searxngBaseUrl: "https://sx.example" } }));
    expect(ok.results).toEqual([{ url: "https://sx.test/1", title: "SX One", snippet: "c1" }]);
    const err = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "x", provider: "searxng" } }));
    expect(err.error).toMatch(/base URL/i);
    expect(err.count).toBe(0);
  });

  it("hypercrawl_map recurses a sitemap index into its child sitemaps", async () => {
    const INDEX_SITE: Record<string, string> = {
      "https://y.test/": ``,
      "https://y.test/sitemap.xml": `<sitemapindex><sitemap><loc>https://y.test/sm-a.xml</loc></sitemap><sitemap><loc>https://y.test/sm-b.xml</loc></sitemap></sitemapindex>`,
      "https://y.test/sm-a.xml": `<urlset><url><loc>https://y.test/from-a</loc></url></urlset>`,
      "https://y.test/sm-b.xml": `<urlset><url><loc>https://y.test/from-b</loc></url></urlset>`,
      "https://y.test/from-a": `<h1>A</h1>`,
      "https://y.test/from-b": `<h1>B</h1>`,
    };
    const server = new McpServer({ name: "t", version: "0" });
    registerSiteTools(server, {
      fetchHtml: async (url) => INDEX_SITE[url] ?? "",
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    const out = parse(await c.callTool({ name: "hypercrawl_map", arguments: { url: "https://y.test/" } }));
    expect(out.urls).toContain("https://y.test/from-a");
    expect(out.urls).toContain("https://y.test/from-b");
  });

  it("intent=data + previousHashes classifies via dataHash; extraction failures are neither removed nor classified", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerSiteTools(server, {
      fetchHtml: async (url) => SITE[url] ?? "",
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
      runAcquire: async (url) =>
        url === "https://x.test/b"
          ? { blocked: true, reason: "no data" }               // extraction fails
          : { data: { page: url }, via: "api" },               // stable payload
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);

    // Baseline: "/" unchanged, "/a" changed, "/gone" removed; "/b" was in the
    // baseline but fails extraction this run -> must NOT be reported removed.
    const first = parse(await c.callTool({
      name: "hypercrawl_crawl_site",
      arguments: { url: "https://x.test/", intent: "data", maxPages: 10 },
    }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const hashOf = (u: string) => first.pages.find((p: any) => p.url === u)?.dataHash;
    expect(hashOf("https://x.test/")).toMatch(/^[0-9a-f]{64}$/);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(first.pages.find((p: any) => p.url === "https://x.test/b").dataHash).toBeUndefined();

    const out = parse(await c.callTool({
      name: "hypercrawl_crawl_site",
      arguments: {
        url: "https://x.test/",
        intent: "data",
        maxPages: 10,
        previousHashes: {
          "https://x.test/": hashOf("https://x.test/"),   // same payload -> unchanged
          "https://x.test/a": "0".repeat(64),             // different -> changed
          "https://x.test/b": "1".repeat(64),             // seen but no data -> not removed, no change
          "https://x.test/gone": "2".repeat(64),          // not seen -> removed
        },
      },
    }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const page = (u: string) => out.pages.find((p: any) => p.url === u);
    expect(page("https://x.test/").change).toBe("unchanged");
    expect(page("https://x.test/a").change).toBe("changed");
    expect(page("https://x.test/b").change).toBeUndefined();
    expect(out.removed).toEqual(["https://x.test/gone"]);
  });
});
