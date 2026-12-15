import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
// Keep anonymous transport deterministic; individual tests supply its response.
vi.mock("./public-fetch.js", async original => ({
  ...await original<typeof import("./public-fetch.js")>(),
  fetchPublicText: vi.fn(async () => { throw new Error("anonymous transport unavailable"); }),
}));
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerSiteTools, classifyCrawlBody, classifyCrawlError, fetchCrawlHtml } from "./site-tools.js";
import { buildServerDeps } from "./deps.js";
import { fetchPublicText, UnsafePublicUrl } from "./public-fetch.js";
afterEach(() => { vi.mocked(fetchPublicText).mockReset().mockRejectedValue(new Error("anonymous transport unavailable")); });

const SITE: Record<string, string> = {
  "https://x.test/": `<a href="/a">a</a><a href="/b">b</a><p>Seed page for crawl traversal tests.</p>`,
  "https://x.test/a": `<h1>A</h1><p>Page A body copy for extractable markdown.</p><a href="/">home</a>`,
  "https://x.test/b": `<h1>B</h1><p>Page B body copy for extractable markdown.</p>`,
  "https://x.test/sitemap.xml": `<urlset><url><loc>https://x.test/c</loc></url></urlset>`,
  "https://x.test/c": `<h1>C</h1><p>Page C body copy for extractable markdown.</p>`,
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

interface FakeSnapshotOpts {
  baseline?: import("./site-tools.js").CrawlSnapshotLike | null;
  loadError?: string;
  saveError?: string;
}
function fakeSnapshots(opts: FakeSnapshotOpts = {}) {
  const savedCalls: import("./site-tools.js").CrawlSnapshotLike[] = [];
  const loads: string[] = [];
  return {
    savedCalls,
    loads,
    seam: {
      load: async (_t: string, stream: string) => {
        loads.push(stream);
        if (opts.loadError) throw new Error(opts.loadError);
        return opts.baseline ?? null;
      },
      save: async (_t: string, snap: import("./site-tools.js").CrawlSnapshotLike) => {
        if (opts.saveError) throw new Error(opts.saveError);
        savedCalls.push(snap);
      },
    },
  };
}

async function connectTracked(snapshots?: ReturnType<typeof fakeSnapshots>["seam"]) {
  const server = new McpServer({ name: "t", version: "0" });
  registerSiteTools(server, {
    fetchHtml: async (url) => SITE[url] ?? "",
    registry: { recordRequest: async () => undefined },
    tenantId: "t",
    ...(snapshots ? { snapshots } : {}),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe("site tools", () => {
  it("recovers a missing publisher topic before the MCP cap without replacing the user's query", async () => {
    const query = "Internet Assigned Numbers Authority example domains";
    const server = new McpServer({ name: "topic-recovery", version: "0" });
    const upstream = vi.fn<(url: string, init?: RequestInit) => Promise<string>>();
    upstream.mockImplementationOnce(async () => JSON.stringify({ results: [
      { title: "Root Zone Database - Internet Assigned Numbers Authority", url: "https://www.iana.org/domains/root/db" },
      { title: "IANA-managed Reserved Domains", url: "https://www.iana.org/domains/reserved", content: "Example domains maintained for documentation." },
    ] })).mockResolvedValueOnce(JSON.stringify({ results: [
      { title: "Example Domains", url: "https://www.iana.org/help/example-domains" },
    ] }));
    const browser = vi.fn(async () => { throw new Error("browser must not run"); });
    registerSiteTools(server, { fetchHtml: browser, httpFetch: upstream, registry: { recordRequest: async () => undefined }, tenantId: "t" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const result = parse(await client.callTool({ name: "hypercrawl_search", arguments: { query, provider: "searxng", searxngBaseUrl: "https://sx.test", maxResults: 1 } }));
      expect(result.results[0].url).toBe("https://www.iana.org/help/example-domains");
      expect(new URL(upstream.mock.calls[0]![0]).searchParams.get("q")).toBe(query);
      expect(upstream).toHaveBeenCalledTimes(2);
      expect(fetchPublicText).not.toHaveBeenCalled();
      expect(new URL(upstream.mock.calls[1]![0]).searchParams.get("q")).toBe("site:iana.org example domains");
      expect(result.topicRecovery).toEqual({ provider: "searxng", addedCount: 1 });
      expect(browser).not.toHaveBeenCalled();
    } finally { await client.close(); await server.close(); }
  });
  it.each([1, 5])("ranks the IANA source before MCP cap %s without changing the query", async maxResults => {
    const server = new McpServer({ name: "iana-ranking", version: "0" });
    let querySent = "";
    registerSiteTools(server, {
      fetchHtml: async () => "",
      httpFetch: async url => {
        querySent = new URL(url).searchParams.get("q")!;
        return JSON.stringify({ results: [
          { title: "IANA Time Zones Database", url: "https://datetime.app/iana-timezones", content: "Browse IANA time zones." },
          { title: "IANA.Network - Home", url: "https://www.iana.network/", content: "Innovation Across Nucleic Acids (IANA) network." },
          { title: "Internet Assigned Numbers Authority", url: "https://www.iana.org/", content: "IANA coordinates Internet protocol resources." },
        ] });
      },
      registry: { recordRequest: async () => undefined }, tenantId: "t",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const result = parse(await client.callTool({ name: "hypercrawl_search", arguments: {
        query: "IANA", provider: "searxng", searxngBaseUrl: "https://sx.test", maxResults,
      } }));
      expect(result.results[0].url).toBe("https://www.iana.org/");
      expect(result.count).toBe(Math.min(3, maxResults));
      expect(querySent).toBe("IANA");
    } finally { await client.close(); await server.close(); }
  });
  it.each([undefined, "public-http-first"])("keeps the browser default and fails closed on unsafe public fetches: %s", async (fetchMode) => {
    const server = new McpServer({ name: "mode-test", version: "0" });
    const calls: string[] = [];
    registerSiteTools(server, {
      fetchHtml: async (url) => {
        calls.push(url);
        return "<h1>Authenticated company page</h1><p>Signed-in firmographic body copy.</p>";
      },
      publicHttpFetch: async () => { throw new UnsafePublicUrl("public destination refused"); },
      registry: { recordRequest: async () => undefined }, tenantId: "t",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    try {
      const out = parse(await c.callTool({ name: "hypercrawl_crawl_site", arguments: {
        url: "https://x.test/", maxPages: 1, ...(fetchMode ? { fetchMode } : {}),
      } }));
      if (fetchMode) {
        expect(out.pages[0]).toMatchObject({ ok: false, error: "public destination refused" });
        expect(calls).toEqual([]);
      } else {
        expect(out.pages[0].markdown).toContain("Authenticated company page");
      }
    } finally { await c.close(); await server.close(); }
  });

  it("public HTTP-first crawl uses raw metadata and content before the browser", async () => {
    const server = new McpServer({ name: "public-test", version: "0" });
    const browserCalls: string[] = [];
    registerSiteTools(server, {
      fetchHtml: async (url) => { browserCalls.push(url); throw new Error("browser timed out"); },
      publicHttpFetch: async (url: string) => ({
        "https://x.test/robots.txt": "User-agent: *\nDisallow: /private",
        "https://x.test/sitemap.xml": "",
        "https://x.test/": "<main><h1>Industrial Group</h1><p>Our team has 1,200 employees supporting manufacturing operations worldwide.</p><a href='/private'>private</a></main>",
      })[url] ?? "",
      registry: { recordRequest: async () => undefined }, tenantId: "t",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    try {
      const out = parse(await c.callTool({ name: "hypercrawl_crawl_site", arguments: {
        url: "https://x.test/", fetchMode: "public-http-first", respectRobots: true, maxPages: 2,
      } }));
      expect(out.pages).toHaveLength(1);
      expect(out.pages[0]).toMatchObject({ ok: true, url: "https://x.test/" });
      expect(out.pages[0].markdown).toContain("1,200 employees");
      expect(browserCalls).toEqual([]);
    } finally { await c.close(); await server.close(); }
  });

  it.each(["<div id='root'></div>", "<h1>Access denied</h1>"])("public HTTP-first falls back for unusable HTML: %s", async (raw) => {
    const server = new McpServer({ name: "fallback-test", version: "0" });
    registerSiteTools(server, {
      fetchHtml: async () => "<main><h1>Company</h1>Browser-rendered company information: 1,200 employees.</main>",
      publicHttpFetch: async (url: string) => url.endsWith("sitemap.xml") ? "" : raw,
      registry: { recordRequest: async () => undefined }, tenantId: "t",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    try {
      const out = parse(await c.callTool({ name: "hypercrawl_crawl_site", arguments: {
        url: "https://x.test/", fetchMode: "public-http-first", maxPages: 1,
      } }));
      expect(out.pages[0].markdown).toContain("Browser-rendered");
    } finally { await c.close(); await server.close(); }
  });

  let client: Awaited<ReturnType<typeof connect>>;
  beforeEach(async () => {
    client = await connect();
  });

  it("hypercrawl_map returns the same-origin url inventory incl. sitemap seeds", async () => {
    const out = parse(await client.callTool({ name: "hypercrawl_map", arguments: { url: "https://x.test/" } }));
    expect(out.urls.sort()).toEqual(["https://x.test/", "https://x.test/a", "https://x.test/b", "https://x.test/c"]);
    expect(out.count).toBe(4);
  });

  it("sends robots, root sitemap, child sitemaps, and traversed pages through the server throttle once each", async () => {
    const events: string[] = [];
    const docs: Record<string, string> = {
      "https://paced.test/robots.txt": "User-agent: *\nAllow: /",
      "https://paced.test/sitemap.xml":
        "<sitemapindex><sitemap><loc>https://paced.test/child.xml</loc></sitemap></sitemapindex>",
      "https://paced.test/child.xml":
        "<urlset><url><loc>https://paced.test/page</loc></url></urlset>",
      "https://paced.test/": "<h1>Home</h1>",
      "https://paced.test/page": "<h1>Page</h1>",
    };
    // The server's fetch pipeline paces every request; the site tools do not wait
    // again. A second wait per fetch would halve the crawl rate for nothing.
    const deps = buildServerDeps(
      {},
      {
        version: "t",
        robotsFetch: async () => null,
        fetchHtml: async (url) => {
          events.push(`fetch:${url}`);
          return docs[url] ?? "";
        },
      },
    );
    vi.spyOn(deps.crawlThrottle!, "wait").mockImplementation(async (url) => {
      events.push(`wait:${url}`);
    });
    const server = new McpServer({ name: "t", version: "0" });
    registerSiteTools(server, {
      fetchHtml: deps.fetchHtml,
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);

    await c.callTool({
      name: "hypercrawl_map",
      arguments: { url: "https://paced.test/", respectRobots: true, maxPages: 2 },
    });

    const fetched = events.filter((event) => event.startsWith("fetch:"));
    const waited = events.filter((event) => event.startsWith("wait:"));
    for (const event of fetched) {
      expect(waited).toContain(event.replace("fetch:", "wait:"));
    }
    expect(waited).toHaveLength(fetched.length);
    expect(events).toContain("wait:https://paced.test/child.xml");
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

  it("hypercrawl_map respectRobots matches the URL path INCLUDING its query string", async () => {
    // Per the robots spec (and parseRobots's own contract, robots.test.ts), matching is
    // against the path AND query: a `$`-anchored extension rule must NOT match a URL that
    // carries a query, and a query-targeting Disallow must match one that does. Stripping
    // the query before matching both over-blocks (`/x.pdf?v=1`) and under-blocks (`/a?b=1`).
    const ROB: Record<string, string> = {
      "https://q.test/": `<a href="/report.pdf?v=1">a</a><a href="/report.pdf">b</a>` +
        `<a href="/admin?ref=1">c</a><a href="/keep">d</a>`,
      "https://q.test/robots.txt": "User-agent: *\nDisallow: /*.pdf$\nDisallow: /admin?",
      "https://q.test/sitemap.xml": "",
    };
    const server = new McpServer({ name: "t", version: "0" });
    registerSiteTools(server, {
      fetchHtml: async (url) => ROB[url] ?? "",
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    const out = parse(await c.callTool({ name: "hypercrawl_map", arguments: { url: "https://q.test/", respectRobots: true } }));
    // `/*.pdf$` anchors the end → a `.pdf?v=1` URL does NOT match, so it is kept.
    expect(out.urls).toContain("https://q.test/report.pdf?v=1");
    expect(out.urls).toContain("https://q.test/keep");
    // The bare `.pdf` (no query) is genuinely disallowed.
    expect(out.urls).not.toContain("https://q.test/report.pdf");
    // `/admin?` only matches when a query is present → the query URL must be dropped.
    expect(out.urls).not.toContain("https://q.test/admin?ref=1");
  });

  it("hypercrawl_map honors maxPages with a stopped reason", async () => {
    const out = parse(await client.callTool({ name: "hypercrawl_map", arguments: { url: "https://x.test/", maxPages: 1 } }));
    expect(out.stoppedReason).toBe("max_pages");
    // The inventory itself is bounded: sitemap + on-page links must not overflow maxPages.
    expect(out.urls).toEqual(["https://x.test/"]);
    expect(out.count).toBe(1);
  });

  it("hypercrawl_map includePaths without a wildcard keeps pages under that path", async () => {
    const DOCS: Record<string, string> = {
      "https://d.test/3/tutorial/": `<a href="appetite.html">a</a><a href="interpreter.html">i</a><a href="../library/">lib</a>`,
      "https://d.test/3/tutorial/appetite.html": `<h1>A</h1>`,
      "https://d.test/3/tutorial/interpreter.html": `<h1>I</h1>`,
      "https://d.test/3/library/": `<h1>L</h1>`,
    };
    const server = new McpServer({ name: "t", version: "0" });
    registerSiteTools(server, {
      fetchHtml: async (url) => DOCS[url] ?? "",
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    const out = parse(
      await c.callTool({
        name: "hypercrawl_map",
        arguments: { url: "https://d.test/3/tutorial/", maxPages: 15, maxDepth: 1, includePaths: ["/3/tutorial/"] },
      }),
    );
    expect(out.urls).toEqual([
      "https://d.test/3/tutorial/",
      "https://d.test/3/tutorial/appetite.html",
      "https://d.test/3/tutorial/interpreter.html",
    ]);
  });

  it("publishes previousHashes as a string-valued map in the MCP tool schema", async () => {
    const { tools } = await client.listTools();
    const crawl = tools.find(({ name }) => name === "hypercrawl_crawl_site");
    expect(crawl?.inputSchema.properties?.previousHashes).toMatchObject({
      type: "object",
      additionalProperties: { type: "string" },
    });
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

  it("intent=data acquires unbudgeted pages one at a time and preserves crawl order", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    const started: string[] = [];
    let active = 0;
    let peak = 0;
    registerSiteTools(server, {
      fetchHtml: async (url) => SITE[url] ?? "",
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
      runAcquire: async (url) => {
        started.push(url);
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => setTimeout(resolve, url === "https://x.test/" ? 20 : 2));
        active--;
        return { data: { u: url }, via: "hydration", blocked: false };
      },
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    try {
      const out = parse(await c.callTool({
        name: "hypercrawl_crawl_site",
        arguments: { url: "https://x.test/", intent: "data", concurrency: 2, maxPages: 3 },
      }));
      // main's data crawl runs sequentially; the concurrency argument is not used here.
      expect(peak).toBe(1);
      expect(out.pages.map((page: { url: string }) => page.url)).toEqual(started);
    } finally {
      await c.close();
      await server.close();
    }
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

  it("intent=data: pages the aggregate budget stopped us from extracting are NOT reported removed", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerSiteTools(server, {
      fetchHtml: async (url) => SITE[url] ?? "",
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
      // Each page costs $0.05; a $0.05 total budget extracts exactly ONE page, then halts.
      runAcquire: async (url) => ({ data: { u: url }, via: "agent", blocked: false, costUsd: 0.05, slotSeconds: 0 }),
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    const out = parse(await c.callTool({
      name: "hypercrawl_crawl_site",
      arguments: {
        url: "https://x.test/",
        intent: "data",
        maxUsd: 0.05,
        maxPages: 10,
        // All four discovered site URLs were in the prior crawl, plus one that's truly gone.
        previousHashes: {
          "https://x.test/": "0".repeat(64),
          "https://x.test/a": "0".repeat(64),
          "https://x.test/b": "0".repeat(64),
          "https://x.test/c": "0".repeat(64),
          "https://x.test/gone": "0".repeat(64),
        },
      },
    }));
    expect(out.stoppedReason).toBe("max_usd");
    // Traversal reached all four site pages; the budget only stopped us from EXTRACTING
    // three of them. A discovered page still exists — only the genuinely-absent /gone
    // is removed. (Regression: seen was derived from the budget-truncated pages array,
    // so budget-skipped-but-discovered URLs were falsely reported removed.)
    expect(out.removed.sort()).toEqual(["https://x.test/gone"]);
  });

  it("hypercrawl_search returns parsed DDG results and honors maxResults", async () => {
    const DDG = `
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fhit.test%2F1">Foo Bar Hit One</a>
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fhit.test%2F2">Foo Bar Hit Two</a>
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fhit.test%2F3">Foo Bar Hit Three</a>`;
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
    expect(all.timings).toEqual(expect.objectContaining({
      totalMs: expect.any(Number),
      providerMs: expect.any(Number),
      filterMs: expect.any(Number),
      captureMs: 0,
      recordMs: expect.any(Number),
    }));
    expect(all.providerAttempts).toEqual([
      expect.objectContaining({
        provider: "duckduckgo",
        outcome: "results",
        rawCount: 3,
        acceptedCount: 3,
      }),
    ]);
    const capped = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "foo bar", maxResults: 1 } }));
    expect(capped.count).toBe(1);
  });

  it("hypercrawl_search scrape=true renders each result to markdown", async () => {
    const DDG = `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fhit.test%2F1">Foo Bar Hit One</a>`;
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
    expect(out.timings.captureMs).toEqual(expect.any(Number));
    expect(out.timings.recordMs).toEqual(expect.any(Number));
  });

  it("hypercrawl_search provider=bing hits the bing endpoint and parses b_algo results", async () => {
    const BING = `<ol id="b_results"><li class="b_algo"><h2><a href="https://b.test/1">Bing One hi there</a></h2><div class="b_caption"><p>bing snip</p></div></li></ol>`;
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
    expect(out.results).toEqual([{ url: "https://b.test/1", title: "Bing One hi there", snippet: "bing snip" }]);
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
    expect(err.providerAttempts).toEqual([
      expect.objectContaining({ provider: "searxng", outcome: "unconfigured", durationMs: 0 }),
    ]);
  });

  it("hypercrawl_search preserves contextual fallback while recording provider diagnostics", async () => {
    let searchUrl = "";
    const server = new McpServer({ name: "t", version: "0" });
    registerSiteTools(server, {
      fetchHtml: async () => "",
      httpFetch: async (url) => {
        searchUrl = url;
        return JSON.stringify({ results: [
          { title: "loveholidays", url: "https://loveholidays.com/holidays" },
          {
            title: "Running local models on a flight",
            content: "A loveholidays engineer used a laptop for the trip",
            url: "https://deploy.live/article",
          },
        ] });
      },
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: {
      query: "loveholidays M5 Max flight",
      context: "local models offline loveholidays engineer laptop",
      provider: "searxng",
      searxngBaseUrl: "https://sx.test",
    } }));
    expect(out.results).toEqual([{ title: "Running local models on a flight", snippet: "A loveholidays engineer used a laptop for the trip", url: "https://deploy.live/article" }]);
    expect(new URL(searchUrl).searchParams.get("q")).toContain("local models offline");
    expect(out.providerAttempts).toEqual([
      expect.objectContaining({ provider: "searxng", outcome: "results", rawCount: 2, acceptedCount: 1 }),
    ]);
  });

  it("hypercrawl_map recurses a sitemap index into its child sitemaps", async () => {
    const INDEX_SITE: Record<string, string> = {
      "https://y.test/": ``,
      "https://y.test/sitemap.xml": `<sitemapindex><sitemap><loc>https://y.test/sm-a.xml</loc></sitemap><sitemap><loc>https://y.test/sm-b.xml</loc></sitemap></sitemapindex>`,
      "https://y.test/sm-a.xml": `<urlset><url><loc>https://y.test/from-a</loc></url></urlset>`,
      "https://y.test/sm-b.xml": `<urlset><url><loc>https://y.test/from-b</loc></url></urlset>`,
      "https://y.test/from-a": `<h1>A</h1><p>From sitemap A.</p>`,
      "https://y.test/from-b": `<h1>B</h1><p>From sitemap B.</p>`,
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

  describe("stateful change tracking (track/trackAs)", () => {
    it("first run: all pages new, empty removed, snapshot saved under the default stream key", async () => {
      const fake = fakeSnapshots();
      const c = await connectTracked(fake.seam);
      const out = parse(await c.callTool({
        name: "hypercrawl_crawl_site",
        arguments: { url: "https://x.test/", maxPages: 10, track: true },
      }));
      expect(out.tracking.stream).toBe("https://x.test/#markdown");
      expect(out.tracking.firstRun).toBe(true);
      expect(out.tracking.baselineAt).toBeUndefined();
      expect(out.tracking.removed).toEqual([]);
      expect(out.tracking.saved).toBe(true);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(out.pages.every((p: any) => !p.ok || p.change === "new")).toBe(true);
      expect(out.tracking.changes.new).toBeGreaterThan(0);
      expect(fake.savedCalls).toHaveLength(1);
      expect(fake.savedCalls[0]!.streamKey).toBe("https://x.test/#markdown");
      expect(fake.savedCalls[0]!.intent).toBe("markdown");
      expect(fake.savedCalls[0]!.seedUrl).toBe("https://x.test/");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(Object.keys(fake.savedCalls[0]!.hashes).length).toBe(out.pages.filter((p: any) => p.ok).length);
    });

    it("second run: classifies against the stored baseline and reports removed + baselineAt", async () => {
      // Build real hashes with an untracked first crawl.
      const probe = parse(await (await connectTracked()).callTool({
        name: "hypercrawl_crawl_site", arguments: { url: "https://x.test/", maxPages: 10 },
      }));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const hashOf = (u: string) => probe.pages.find((p: any) => p.url === u).contentHash;
      const when = new Date("2026-07-05T09:12:00Z");
      const fake = fakeSnapshots({
        baseline: {
          streamKey: "https://x.test/#markdown", intent: "markdown", seedUrl: "https://x.test/",
          updatedAt: when,
          hashes: {
            "https://x.test/": hashOf("https://x.test/"),   // unchanged
            "https://x.test/a": "0".repeat(64),             // changed
            "https://x.test/gone": "2".repeat(64),          // removed
          },
        },
      });
      const c = await connectTracked(fake.seam);
      const out = parse(await c.callTool({
        name: "hypercrawl_crawl_site",
        arguments: { url: "https://x.test/", maxPages: 10, track: true },
      }));
      expect(out.tracking.firstRun).toBe(false);
      expect(out.tracking.baselineAt).toBe(when.toISOString());
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const page = (u: string) => out.pages.find((p: any) => p.url === u);
      expect(page("https://x.test/").change).toBe("unchanged");
      expect(page("https://x.test/a").change).toBe("changed");
      expect(page("https://x.test/b").change).toBe("new");
      expect(out.tracking.removed).toEqual(["https://x.test/gone"]);
      expect(out.tracking.changes).toEqual({ new: 2, changed: 1, unchanged: 1 }); // b + c new
      expect(out.removed).toBeUndefined(); // stateless top-level removed only without track
      expect(out.tracking.saved).toBe(true);
    });

    it("trackAs overrides the default stream key", async () => {
      const fake = fakeSnapshots();
      const c = await connectTracked(fake.seam);
      const out = parse(await c.callTool({
        name: "hypercrawl_crawl_site",
        arguments: { url: "https://x.test/", maxPages: 10, track: true, trackAs: "docs-watch" },
      }));
      expect(out.tracking.stream).toBe("docs-watch");
      expect(fake.loads).toEqual(["docs-watch"]);
      expect(fake.savedCalls[0]!.streamKey).toBe("docs-watch");
    });

    it("track overrides previousHashes, loudly", async () => {
      const fake = fakeSnapshots(); // empty store -> firstRun, everything new
      const c = await connectTracked(fake.seam);
      const out = parse(await c.callTool({
        name: "hypercrawl_crawl_site",
        arguments: {
          url: "https://x.test/", maxPages: 10, track: true,
          previousHashes: { "https://x.test/elsewhere": "f".repeat(64) },
        },
      }));
      expect(out.tracking.note).toContain("previousHashes ignored");
      expect(out.tracking.firstRun).toBe(true);       // store baseline (none) won, not previousHashes
      expect(out.tracking.removed).toEqual([]);        // 'elsewhere' NOT reported removed
      expect(out.removed).toBeUndefined();
    });

    it("load failure: no classification, loud error, save still attempted", async () => {
      const fake = fakeSnapshots({ loadError: "db down" });
      const c = await connectTracked(fake.seam);
      const out = parse(await c.callTool({
        name: "hypercrawl_crawl_site",
        arguments: { url: "https://x.test/", maxPages: 10, track: true },
      }));
      expect(out.tracking.error).toContain("snapshot load failed");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(out.pages.every((p: any) => p.change === undefined)).toBe(true);
      expect(out.tracking.changes).toBeUndefined();
      expect(out.tracking.removed).toBeUndefined();
      expect(out.tracking.saved).toBe(true);           // save still attempted (and here succeeded)
      expect(fake.savedCalls).toHaveLength(1);
    });

    it("save failure: crawl + classification returned, saved:false, loud error", async () => {
      const fake = fakeSnapshots({ saveError: "disk full" });
      const c = await connectTracked(fake.seam);
      const out = parse(await c.callTool({
        name: "hypercrawl_crawl_site",
        arguments: { url: "https://x.test/", maxPages: 10, track: true },
      }));
      expect(out.tracking.saved).toBe(false);
      expect(out.tracking.error).toContain("snapshot save failed");
      expect(out.tracking.firstRun).toBe(true);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(out.pages.some((p: any) => p.change === "new")).toBe(true);
    });

    it("track without a snapshot store (no DB): loud error, crawl unaffected", async () => {
      const c = await connectTracked(undefined);
      const out = parse(await c.callTool({
        name: "hypercrawl_crawl_site",
        arguments: { url: "https://x.test/", maxPages: 10, track: true },
      }));
      expect(out.tracking.error).toMatch(/database/i);
      expect(out.tracking.saved).toBe(false);
      expect(out.pages.length).toBeGreaterThan(0);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(out.pages.every((p: any) => p.change === undefined)).toBe(true);
    });

    it("baseline intent mismatch resets the stream (firstRun + note)", async () => {
      const fake = fakeSnapshots({
        baseline: {
          streamKey: "https://x.test/#markdown", intent: "data", seedUrl: "https://x.test/",
          hashes: { "https://x.test/": "d".repeat(64) },
        },
      });
      const c = await connectTracked(fake.seam);
      const out = parse(await c.callTool({
        name: "hypercrawl_crawl_site",
        arguments: { url: "https://x.test/", maxPages: 10, track: true },
      }));
      expect(out.tracking.firstRun).toBe(true);
      expect(out.tracking.note).toContain("baseline reset");
      expect(out.tracking.removed).toEqual([]);        // data baseline NOT diffed against markdown crawl
      expect(out.tracking.saved).toBe(true);
      expect(fake.savedCalls[0]!.intent).toBe("markdown");
    });

    it("intent=data + track: only extracted pages enter the snapshot", async () => {
      const fake = fakeSnapshots();
      const server = new McpServer({ name: "t", version: "0" });
      registerSiteTools(server, {
        fetchHtml: async (url) => SITE[url] ?? "",
        registry: { recordRequest: async () => undefined },
        tenantId: "t",
        snapshots: fake.seam,
        runAcquire: async (url) =>
          url === "https://x.test/b" ? { blocked: true, reason: "no data" } : { data: { page: url }, via: "api" },
      });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const c = new Client({ name: "c", version: "0" });
      await Promise.all([server.connect(a), c.connect(b)]);
      const out = parse(await c.callTool({
        name: "hypercrawl_crawl_site",
        arguments: { url: "https://x.test/", intent: "data", maxPages: 10, track: true },
      }));
      expect(out.tracking.stream).toBe("https://x.test/#data");
      expect(fake.savedCalls[0]!.intent).toBe("data");
      expect(fake.savedCalls[0]!.hashes["https://x.test/b"]).toBeUndefined();
      expect(fake.savedCalls[0]!.hashes["https://x.test/a"]).toMatch(/^[0-9a-f]{64}$/);
    });
  });
});

// TMN-1813 AC 4/5: distinguishable failure envelopes on the MCP crawl surface.
// Each case here matches one row of docs/error-codes.md — a callable regression
// that would have caught the 2026-09-29 audit's silent failures.
describe("crawl envelope (TMN-1813)", () => {
  it("does not classify pages that discuss Cloudflare or CAPTCHA as challenges", () => {
    expect(classifyCrawlBody("<h1>Cloudflare setup</h1><p>We use a CAPTCHA on our login form.</p>")).toBeUndefined();
    expect(classifyCrawlError(new Error("browser process exited")).code).toBe("UNKNOWN");
  });

  it("maps Playwright DNS failures to UNREACHABLE (#230 pioneerservice)", () => {
    expect(
      classifyCrawlError(new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at https://gone.test/")).code,
    ).toBe("UNREACHABLE");
  });

  it("classifies a short 'something went wrong on our end' server-error page as retryable UNREACHABLE, not content (Phase 7 live dev)", () => {
    // Hand-written minimal shape of a retailer's 503 page: the message lives only in image alt text.
    const err = `<html><head><title>Sorry! Something went wrong!</title></head><body>
      <a href="/ref=cs_503_logo"><img src="/error/logo.png" alt="Shop"></a>
      <a href="/ref=cs_503_link"><img src="/error/500_503.png" alt="Sorry! Something went wrong on our end. Please go back and try again or go to the home page."></a>
      <a href="/dogs"><img src="/error/dog.jpg" alt="Dogs of the shop"></a></body></html>`;
    const env = classifyCrawlBody(err);
    expect(env?.code).toBe("UNREACHABLE");
    expect(env?.retryable).toBe(true);
    // A 5xx status on a short page reads the same way.
    expect(classifyCrawlBody("<html><body><p>Temporarily unavailable.</p></body></html>", { status: 503 })?.code).toBe("UNREACHABLE");
  });

  it("keeps a short 200-status article about a 5xx error as content (review: '502 Bad Gateway' how-to)", () => {
    const article = `<html><head><title>Fixing 502 Bad Gateway in nginx</title></head><body><article><h1>Fixing 502 Bad Gateway in nginx</h1><p>${"If nginx returns 502 bad gateway, check the upstream. ".repeat(18)}</p></article></body></html>`;
    expect(classifyCrawlBody(article, { status: 200 })?.code).not.toBe("UNREACHABLE");
    expect(classifyCrawlBody(article)?.code).not.toBe("UNREACHABLE");
  });

  it("keeps a prose-rich 200 page whose whole h1 is a bare 404 heading as content (review: soft-404 h1 false positive)", () => {
    const prose = "<p>" + "The 404 status code means the server cannot find the requested resource for this request. ".repeat(4) + "</p>";
    for (const h1 of ["404 Not Found", "404", "Error 404", "Not Found"]) {
      const page = `<html><head><title>Reference docs</title></head><body><main><h1>${h1}</h1>${prose.repeat(6)}</main></body></html>`;
      expect(classifyCrawlBody(page, { status: 200 })).toBeUndefined();
    }
  });

  it("does not let an h1 inside an HTML comment or template decide a soft-404", () => {
    const page = `<html><head><title>Shop</title></head><body><!-- <h1>Page not found</h1> --><template><h1>Page not found</h1></template><main><h1>Blue mug</h1><p>Stoneware mug, 350 ml.</p></main></body></html>`;
    expect(classifyCrawlBody(page, { status: 200 })).toBeUndefined();
  });

  it("does not read a server-error marker that only sits in a script", () => {
    const page = `<html><head><title>Docs</title><script>window.__I18N__={"err":"Something went wrong on our end. Please try again."}</script></head><body><h1>Docs</h1><p>Welcome to the docs. Read the getting started guide to set up your first project.</p></body></html>`;
    expect(classifyCrawlBody(page, { status: 200 })?.code).not.toBe("UNREACHABLE");
  });

  it("still reads a bare proxy error page (no status) as UNREACHABLE", () => {
    const page = `<html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center><hr><center>nginx</center></body></html>`;
    expect(classifyCrawlBody(page)?.code).toBe("UNREACHABLE");
  });

  it("reads an app's rendered error screen as UNREACHABLE, not content (Phase 9 D2: a shell that rendered its error view)", () => {
    // Minimal shapes of client-rendered error views: heavy head markup, a few words of error text.
    const head = `<head><title>Example App</title><style>${".c{color:#123}".repeat(800)}</style></head>`;
    const crashed = `<html>${head}<body><div id="root"><h2>Something went wrong</h2><p>Sorry about that! Please try again later.</p><button>Refresh</button></div></body></html>`;
    const oops = `<html>${head}<body><div id="root"><div>Error</div><h1>Oops!</h1><p>Unable to resolve handle</p><button>Try again</button></div></body></html>`;
    expect(classifyCrawlBody(crashed, { status: 200 })?.code).toBe("UNREACHABLE");
    expect(classifyCrawlBody(oops, { status: 200 })?.code).toBe("UNREACHABLE");
  });

  it("reads an error view in <main> beside a sidebar as UNREACHABLE (the served markdown is only the error)", () => {
    const head = `<head><title>Example Social</title><style>${".c{color:#123}".repeat(800)}</style></head>`;
    const side = `<aside><h3>Trending</h3><ol>${Array.from({ length: 10 }, (_, i) => `<li>Trending topic number ${i + 1} about something else entirely</li>`).join("")}</ol></aside><nav><a href="/">Home</a><a href="/explore">Explore</a><a href="/login">Sign in</a></nav>`;
    const oops = `<html>${head}<body>${side}<main><div>Error</div><h1>Oops!</h1><p>Unable to resolve handle</p><button>Try again</button></main></body></html>`;
    const crashed = `<html>${head}<body>${side}<main><h2>Something went wrong</h2><p>Sorry about that! Please try again later.</p><button>Refresh</button></main></body></html>`;
    expect(classifyCrawlBody(oops, { status: 200 })?.code).toBe("UNREACHABLE");
    expect(classifyCrawlBody(crashed, { status: 200 })?.code).toBe("UNREACHABLE");
  });

  it("keeps a help page that mentions 'something went wrong' among real text as content", () => {
    const help = `<html><head><title>Order help</title></head><body><main><h1>Order help</h1><p>If something went wrong with your order, you can request a refund or a replacement from the orders page within thirty days of delivery. Choose the item, pick a reason, and tell us what happened. We reply to most requests within one business day, and refunds go back to the original payment method once the item is on its way back to us.</p></main></body></html>`;
    expect(classifyCrawlBody(help, { status: 200 })).toBeUndefined();
  });

  it("keeps a long article that mentions server errors as content", () => {
    const para = "<p>" + "Engineers traced the internal server error to a bad deploy and something went wrong on our end, the postmortem says. ".repeat(6) + "</p>";
    expect(classifyCrawlBody(`<html><body><h1>Outage postmortem</h1>${para}${para}${para}${para}</body></html>`)).toBeUndefined();
  });

  it("classifies Akamai access-denied bodies as BLOCKED_403, not usable markdown (#230)", () => {
    const akamai = `# Access Denied

You don't have permission to access "http://www.lincolnelectric.com/en-us/company" on this server.

Reference #18.753d117.1793694842.357da2ff

https://errors.edgesuite.net/18.753d117.1793694842.357da2ff`;
    const denied = classifyCrawlBody(akamai);
    expect(denied?.code).toBe("BLOCKED_403");
    expect(denied?.retryable).toBe(false);
  });

  it("classifies Sitecore/IIS soft-404 bodies as EMPTY, not success markdown (#230 lincoln)", () => {
    const soft404 = `<!DOCTYPE html><html><head><title>Document Not Found</title></head>
<body><h3>Most likely causes:</h3>
<p>The resource you are looking for (or one of its dependencies) has been removed.</p>
<p>Requested URL:</p><p>/en-us/company</p>
<p>User Name:</p><p>extranet\\Anonymous</p></body></html>`;
    const empty = classifyCrawlBody(soft404);
    expect(empty?.code).toBe("EMPTY");
    expect(empty?.error).toMatch(/soft-404|document-not-found/i);
  });

  it("classifies Apache Not Found and title-only shells as EMPTY (#230 corpus)", () => {
    const apache = `<html><head><title>Not Found</title></head>
<body><h1>Not Found</h1><p>The requested URL was not found on this server.</p></body></html>`;
    expect(classifyCrawlBody(apache)?.code).toBe("EMPTY");

    const aemMiss = `<html><body><h3>No Results Found</h3>
<p>The application has encountered an error.</p></body></html>`;
    expect(classifyCrawlBody(aemMiss)?.code).toBe("EMPTY");

    const regalMiss = `<html><body><h1>404</h1><h2>Page Not Found</h2>
<p>The requested page does not exist. We will try to automatically redirect you.</p></body></html>`;
    expect(classifyCrawlBody(regalMiss)?.code).toBe("EMPTY");

    // Parker about page: huge AEM chrome + lone heading markdown.
    const titleOnly = `<html><head><title>About Parker</title></head><body>${"<!-- chrome -->".repeat(400)}<h1>About Parker</h1></body></html>`;
    expect(classifyCrawlBody(titleOnly)?.code).toBe("EMPTY");
    // Short real pages must not false-positive.
    expect(classifyCrawlBody("<h1>Coffee</h1>")).toBeUndefined();
  });

  it("fetchCrawlHtml retries EMPTY SPA shells once with waitUntil=load (#230 prospeo)", async () => {
    const waits: Array<string | undefined> = [];
    const html = await fetchCrawlHtml(async (_url, opts) => {
      waits.push(opts?.waitUntil);
      if (opts?.waitUntil === "load") {
        return "<h1>Dominate your market</h1><p>Flexible pricing plans for accurate lead data.</p>";
      }
      // SPA shell: large HTML, no usable markdown (matches prospeo at domcontentloaded).
      return "<html><body><div id='__next'></div><script src='/app.js'></script></body></html>";
    }, "https://prospeo.io/pricing");
    expect(waits).toEqual([undefined, "load"]);
    expect(classifyCrawlBody(html)).toBeUndefined();
    expect(html).toContain("Dominate your market");
  });

  it("classifies a 404 <title> as EMPTY even with a full site chrome body (#230 J.B. Hunt)", () => {
    const body = "<p>" + "Freight, intermodal and final-mile services across North America. ".repeat(20) + "</p>";
    for (const title of [
      "404: Page Not Found | J.B. Hunt",
      "Page not found – Acme Industrial",
      "Error 404 | Example",
      "The page you requested does not exist",
    ]) {
      expect(classifyCrawlBody(`<html><head><title>${title}</title></head><body><h1>Oops</h1>${body}</body></html>`)?.code).toBe("EMPTY");
    }
  });

  it("does not mistake ordinary titles for a soft-404", () => {
    const body = "<p>" + "Real company copy about products and history. ".repeat(20) + "</p>";
    for (const title of ["About Us | Ryder", "Model 404 Pump | Graco", "Lost & Found Department", "Error-proofing in lean manufacturing"]) {
      expect(classifyCrawlBody(`<html><head><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`)).toBeUndefined();
    }
  });

  it("fetchCrawlHtml gives the EMPTY retry the same deadline as the first fetch (#230 AC5)", async () => {
    const deadlines: Array<number | null | undefined> = [];
    await fetchCrawlHtml(async (_url, opts) => {
      deadlines.push(opts?.deadlineAt);
      return opts?.waitUntil === "load"
        ? "<h1>Rendered</h1><p>Copy after load.</p>"
        : "<html><body><div id='__next'></div></body></html>";
    }, "https://spa.test", { deadlineAt: 60_000, now: () => 0 });
    expect(deadlines).toEqual([60_000, 60_000]);
  });

  it("fetchCrawlHtml skips the EMPTY retry when too little budget is left", async () => {
    const waits: Array<string | undefined> = [];
    let t = 0;
    const html = await fetchCrawlHtml(async (_url, opts) => {
      waits.push(opts?.waitUntil);
      t = 52_000; // the first ladder used most of a 55s budget
      return "<html><body><div id='__next'></div></body></html>";
    }, "https://spa.test", { deadlineAt: 55_000, now: () => t });
    expect(waits).toEqual([undefined]);
    expect(classifyCrawlBody(html)?.code).toBe("EMPTY");
  });

  it("fetchCrawlHtml does not repeat a render that already spent its time (F2)", async () => {
    const waits: Array<string | undefined> = [];
    let t = 0;
    await fetchCrawlHtml(async (_url, opts) => {
      waits.push(opts?.waitUntil);
      t += 12_000; // a challenge wait plus navigation: a second identical render will not fare better
      return "<html><body><div id='__next'></div></body></html>";
    }, "https://spa.test", { deadlineAt: 55_000, now: () => t });
    expect(waits).toEqual([undefined]);
  });

  it("fetchCrawlHtml does not retry an empty body that is a bot-block page (F2)", async () => {
    const waits: Array<string | undefined> = [];
    const dataDome =
      '<html><head><title>x</title></head><body><script>var dd={"cid":"x","host":"geo.captcha-delivery.com"}</script>' +
      '<script src="https://ct.captcha-delivery.com/c.js"></script></body></html>';
    await fetchCrawlHtml(async (_url, opts) => {
      waits.push(opts?.waitUntil);
      return dataDome;
    }, "https://blocked.test", { deadlineAt: 55_000, now: () => 0 });
    expect(waits).toEqual([undefined]);
  });

  it("fetchCrawlHtml does not retry when waitUntil is explicit", async () => {
    const waits: Array<string | undefined> = [];
    const html = await fetchCrawlHtml(
      async (_url, opts) => {
        waits.push(opts?.waitUntil);
        return "<html><body><div id='root'></div></body></html>";
      },
      "https://spa.test/",
      { waitUntil: "domcontentloaded" },
    );
    expect(waits).toEqual(["domcontentloaded"]);
    expect(classifyCrawlBody(html)?.code).toBe("EMPTY");
  });

  async function connectWithFetch(fetchHtml: (url: string) => Promise<string>) {
    const server = new McpServer({ name: "t", version: "0" });
    registerSiteTools(server, { fetchHtml, registry: { recordRequest: async () => undefined }, tenantId: "t" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }

  it("hypercrawl_map returns a CHALLENGE envelope when the seed URL serves an interstitial", async () => {
    // A Playwright rung that survived the challenge would still return the
    // challenge body. traverse throws when it cannot parse anything at all;
    // classifyCrawlError maps that to CHALLENGE so a caller can retry.
    const client = await connectWithFetch(async () => { throw new Error("challenge/interstitial detected"); });
    const out = parse(await client.callTool({ name: "hypercrawl_map", arguments: { url: "https://ddg.test/" } }));
    expect(out.blocked).toBe(true);
    expect(out.code).toBe("CHALLENGE");
    expect(out.retryable).toBe(true);
  });

  it.each([
    ["challenge", "<html><body>Please complete the captcha to continue</body></html>", "CHALLENGE", true],
    ["empty body", "<html><body></body></html>", "EMPTY", false],
  ])("hypercrawl_map classifies an HTTP-200 %s", async (_name, html, code, retryable) => {
    const client = await connectWithFetch(async () => html);
    const out = parse(await client.callTool({ name: "hypercrawl_map", arguments: { url: "https://blocked.test/" } }));
    expect(out.blocked).toBe(true);
    expect(out.code).toBe(code);
    expect(out.retryable).toBe(retryable);
  });

  it("hypercrawl_map returns a TIMEOUT envelope on a fetch timeout", async () => {
    const client = await connectWithFetch(async () => { throw new Error("Timeout 30000ms exceeded"); });
    const out = parse(await client.callTool({ name: "hypercrawl_map", arguments: { url: "https://slow.test/" } }));
    expect(out.code).toBe("TIMEOUT");
    expect(out.retryable).toBe(true);
  });

  it("hypercrawl_map returns UNREACHABLE on DNS failure", async () => {
    const client = await connectWithFetch(async () => { throw new Error("getaddrinfo ENOTFOUND nowhere.test"); });
    const out = parse(await client.callTool({ name: "hypercrawl_map", arguments: { url: "https://nowhere.test/" } }));
    expect(out.code).toBe("UNREACHABLE");
    expect(out.retryable).toBe(true);
  });

  it("hypercrawl_map returns BLOCKED_403 on a hard refusal", async () => {
    const client = await connectWithFetch(async () => { throw new Error("Request failed with status code 403"); });
    const out = parse(await client.callTool({ name: "hypercrawl_map", arguments: { url: "https://forbidden.test/" } }));
    expect(out.code).toBe("BLOCKED_403");
    expect(out.retryable).toBe(false);
  });

  it("hypercrawl_map returns BLOCKED_429 on rate limit", async () => {
    const client = await connectWithFetch(async () => { throw new Error("HTTP 429 rate limited"); });
    const out = parse(await client.callTool({ name: "hypercrawl_map", arguments: { url: "https://ratelimited.test/" } }));
    expect(out.code).toBe("BLOCKED_429");
    expect(out.retryable).toBe(true);
  });

  it("hypercrawl_crawl_site tags per-page failures with a code (AC 4)", async () => {
    // Kept as per-page pages[] shape for backward compat — the envelope goes
    // on each failing entry so a caller can filter by code without a top-level
    // shape change.
    const client = await connectWithFetch(async () => { throw new Error("Timeout 30000ms exceeded"); });
    const out = parse(await client.callTool({ name: "hypercrawl_crawl_site", arguments: { url: "https://slow.test/", maxPages: 1 } }));
    expect(out.pages[0].ok).toBe(false);
    expect(out.pages[0].code).toBe("TIMEOUT");
    expect(out.pages[0].retryable).toBe(true);
  });

  it.each([
    ["challenge", "<html><body>Please complete the captcha to continue</body></html>", "CHALLENGE", true],
    ["empty body", "<html><body></body></html>", "EMPTY", false],
  ])("hypercrawl_crawl_site classifies an HTTP-200 %s per page", async (_name, html, code, retryable) => {
    const client = await connectWithFetch(async () => html);
    const out = parse(await client.callTool({ name: "hypercrawl_crawl_site", arguments: { url: "https://blocked.test/", maxPages: 1 } }));
    expect(out.pages[0]).toMatchObject({ url: "https://blocked.test/", ok: false, code, retryable });
    expect(out.pages[0].markdown).toBeUndefined();
  });

  it("hypercrawl_crawl_site returns pages for accessible URLs (AC 3)", async () => {
    // AC 3: "Official-site crawling returns usable evidence URLs and content
    // for accessible sites." A failing peer must not tank a healthy seed.
    const client = await connectWithFetch(async (url) => url === "https://good.test/" ? "<h1>Signal</h1><p>hiring engineers</p>" : "");
    const out = parse(await client.callTool({ name: "hypercrawl_crawl_site", arguments: { url: "https://good.test/", maxPages: 1 } }));
    expect(out.pages[0].ok).toBe(true);
    expect(out.pages[0].markdown).toContain("Signal");
  });
});

describe("hypercrawl_search block handling", () => {
  const CHALLENGE = "<html><body>Please complete the captcha to continue</body></html>";
  const DDG_HIT = `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fhit.test%2F1">Foo Bar Hit One</a>`;

  async function connect(deps: Parameters<typeof registerSiteTools>[1]) {
    const server = new McpServer({ name: "t", version: "0" });
    registerSiteTools(server, deps);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    return c;
  }

  it("reports blocked:true instead of a silently-empty result set", async () => {
    // The bug this guards: a captcha interstitial parses to zero organic results, so a
    // rate-limited run used to be indistinguishable from an exhaustive one.
    const c = await connect({
      fetchHtml: async () => CHALLENGE,
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
    });
    const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "q" } }));
    expect(out.count).toBe(0);
    expect(out.blocked).toBe(true);
    expect(out.error).toContain("challenge");
    expect(out.timings).toEqual(expect.objectContaining({
      totalMs: expect.any(Number),
      providerMs: expect.any(Number),
      filterMs: expect.any(Number),
      captureMs: 0,
      recordMs: expect.any(Number),
    }));
    expect(out.providerAttempts).toEqual([
      expect.objectContaining({ provider: "duckduckgo", outcome: "blocked", rawCount: 0, acceptedCount: 0 }),
      expect.objectContaining({ provider: "bing", outcome: "blocked" }),
      expect.objectContaining({ provider: "brave", outcome: "blocked" }),
    ]);
  });

  describe("provider ladder", () => {
    const BING = `<ol id="b_results"><li class="b_algo"><h2><a href="https://b.test/1">Bing One hi there</a></h2><div class="b_caption"><p>bing snip</p></div></li></ol>`;
    const SX = JSON.stringify({ results: [{ url: "https://sx.test/1", title: "SX One", content: "q" }] });
    const EMPTY = "<html><body><form id='search_form'></form><p>No results.</p>" +
      `<footer>${"about privacy settings help ".repeat(80)}</footer></body></html>`;
    afterEach(() => vi.unstubAllEnvs());

    it.each([
      ["site:iana.org example domains", "https://www.iana.org/help/example-domains", "Example Domains"],
      ["site:iana.org reserved domains", "https://www.iana.org/domains/reserved", "IANA reserved domains"],
    ])("continues from an empty preferred engine for %s to configured scoped results", async (query, url, title) => {
      vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "https://sx.test");
      const fetchHtml = vi.fn(async () => EMPTY);
      const httpFetch = vi.fn(async () => JSON.stringify({ results: [
        { url: "https://unrelated.test/", title },
        { url, title },
      ] }));
      const c = await connect({ fetchHtml, httpFetch,
        registry: { recordRequest: async () => undefined }, tenantId: "t" });
      const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: {
        query, provider: "duckduckgo", maxResults: 1,
      } }));
      expect(out).toMatchObject({ provider: "searxng", count: 1,
        results: [{ url }] });
      expect(out.blocked).toBeUndefined();
      expect(out.providerAttempts).toEqual([
        expect.objectContaining({ provider: "duckduckgo", outcome: "empty", acceptedCount: 0 }),
        expect.objectContaining({ provider: "searxng", outcome: "results", acceptedCount: 1 }),
      ]);
      expect(fetchHtml).toHaveBeenCalledTimes(1);
      expect(httpFetch).toHaveBeenCalledTimes(1);
    });

    it("keeps mixed empty and challenged engines visibly incomplete", async () => {
      vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "");
      vi.stubEnv("HYPERCRAWL_SERPER_API_KEY", "");
      const c = await connect({
        fetchHtml: async url => url.includes("duckduckgo.com") ? EMPTY : CHALLENGE,
        registry: { recordRequest: async () => undefined }, tenantId: "t",
      });
      const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: {
        query: "q", provider: "duckduckgo",
      } }));
      expect(out).toMatchObject({ count: 0, results: [], blocked: true });
      expect(out.provider).toBeUndefined();
      expect(out.providerAttempts.map((a: { outcome: string }) => a.outcome)).toEqual([
        "empty", "blocked", "blocked",
      ]);
    });

    it("does not turn empty plus transport failures into an exhaustive empty answer", async () => {
      vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "");
      vi.stubEnv("HYPERCRAWL_SERPER_API_KEY", "");
      const c = await connect({
        fetchHtml: async url => {
          if (url.includes("duckduckgo.com")) return EMPTY;
          throw new Error("engine unavailable");
        },
        registry: { recordRequest: async () => undefined }, tenantId: "t",
      });
      const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: {
        query: "q", provider: "duckduckgo",
      } }));
      expect(out).toMatchObject({ count: 0, results: [], blocked: true });
      expect(out.provider).toBeUndefined();
      expect(out.providerAttempts.map((a: { outcome: string }) => a.outcome)).toEqual([
        "empty", "transport_error", "transport_error",
      ]);
    });

    it("marks untried engines after an empty answer consumes the remaining budget", async () => {
      vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "");
      vi.stubEnv("HYPERCRAWL_SERPER_API_KEY", "");
      vi.stubEnv("HYPERCRAWL_SEARCH_BUDGET_MS", "50");
      const clock = vi.spyOn(performance, "now").mockReturnValue(0);
      try {
        const fetchHtml = vi.fn(async () => { clock.mockReturnValue(100); return EMPTY; });
        const c = await connect({ fetchHtml,
          registry: { recordRequest: async () => undefined }, tenantId: "t" });
        const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: {
          query: "q", provider: "duckduckgo",
        } }));
        expect(out).toMatchObject({ count: 0, results: [], blocked: true });
        expect(out.provider).toBeUndefined();
        expect(out.providerAttempts.map((a: { outcome: string }) => a.outcome)).toEqual([
          "empty", "untried", "untried",
        ]);
        expect(fetchHtml).toHaveBeenCalledTimes(1);
      } finally {
        clock.mockRestore();
      }
    });

    it("accepts an exhaustive empty ladder without repeating empty proxy exits", async () => {
      vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "");
      vi.stubEnv("HYPERCRAWL_SERPER_API_KEY", "");
      vi.stubEnv("HYPERCRAWL_PROXIES", "http://x:1,http://y:2,http://z:3");
      const fetchHtml = vi.fn(async () => EMPTY);
      const c = await connect({ fetchHtml,
        registry: { recordRequest: async () => undefined }, tenantId: "t" });
      const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: {
        query: "q", provider: "duckduckgo", maxAttempts: 3,
      } }));
      expect(out).toMatchObject({ count: 0, results: [], provider: "brave" });
      expect(out.blocked).toBeUndefined();
      expect(out.providerAttempts.map((a: { provider: string }) => a.provider)).toEqual([
        "duckduckgo", "bing", "brave",
      ]);
      expect(out.providerAttempts.every((a: { outcome: string }) => a.outcome === "empty")).toBe(true);
      expect(fetchHtml).toHaveBeenCalledTimes(3);
    });

    it("defaults to the configured SearXNG node, honors an explicit provider, and falls back to SearXNG", async () => {
      vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "https://sx.test");
      const c = await connect({
        fetchHtml: async (url) => (url.startsWith("https://www.bing.com/") ? BING : CHALLENGE),
        httpFetch: async () => SX,
        registry: { recordRequest: async () => undefined }, tenantId: "t",
      });
      const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "q" } }));
      expect(out).toMatchObject({ count: 1, provider: "searxng" });
      expect(out.providerAttempts.map((a: { provider: string }) => a.provider)).toEqual(["searxng"]);
      const bing = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "bing one", provider: "bing" } }));
      expect(bing).toMatchObject({ provider: "bing", results: [{ url: "https://b.test/1" }] });
      const ddg = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "q", provider: "duckduckgo" } }));
      expect(ddg.providerAttempts.map((a: { provider: string }) => a.provider)).toEqual(["duckduckgo", "searxng"]);
    });

    it("falls back to the next engine when the selected one is challenged", async () => {
      vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "");
      const c = await connect({
        fetchHtml: async (url) => (url.startsWith("https://www.bing.com/") ? BING : CHALLENGE),
        registry: { recordRequest: async () => undefined }, tenantId: "t",
      });
      const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "bing one" } }));
      expect(out.blocked).toBeUndefined();
      expect(out).toMatchObject({ provider: "bing", results: [{ url: "https://b.test/1" }] });
      expect(out.providerAttempts).toEqual([
        expect.objectContaining({ provider: "duckduckgo", outcome: "blocked" }),
        expect.objectContaining({ provider: "bing", outcome: "results" }),
      ]);
    });

    it("bounds each attempt so a hanging engine cannot hold the search", async () => {
      vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "");
      vi.stubEnv("HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS", "50");
      const c = await connect({
        fetchHtml: async (url) => (url.startsWith("https://www.bing.com/") ? BING : new Promise<string>(() => {})),
        registry: { recordRequest: async () => undefined }, tenantId: "t",
      });
      const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "bing one" } }));
      expect(out).toMatchObject({ provider: "bing", count: 1 });
      expect(out.providerAttempts[0]).toMatchObject({ provider: "duckduckgo", outcome: "transport_error" });
      expect(out.providerAttempts[0].durationMs).toBeLessThan(1000);
    });

    it("states the real pool state, and suggests a pool only when none exists", async () => {
      vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "");
      vi.stubEnv("HYPERCRAWL_PROXIES", "http://a:1,http://b:2,http://c:3,http://d:4");
      const c = await connect({
        fetchHtml: async () => CHALLENGE,
        fetchPage: async () => ({ html: CHALLENGE, blocked: true }),
        registry: { recordRequest: async () => undefined }, tenantId: "t",
      });
      const pooled = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "q", provider: "duckduckgo" } }));
      expect(pooled.blocked).toBe(true);
      expect(pooled.error).toContain("3 of the pool's 4 exits");
      expect(pooled.error).not.toMatch(/Configure a rotation pool|no rotation pool is configured/);
      vi.stubEnv("HYPERCRAWL_PROXIES", "");
      vi.stubEnv("HYPERCRAWL_PROXY_TEMPLATE", "");
      const bare = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "q" } }));
      expect(bare.error).toContain("no rotation pool is configured");
    });
  });

  it("rejects junk JSON and records the failed search", async () => {
    const statuses: string[] = [];
    const c = await connect({
      fetchHtml: async () => "",
      httpFetch: async () => JSON.stringify({ results: [{ title: "Pokémon Type Calculator", url: "https://pkmn.help/" }] }),
      registry: { recordRequest: async (_t, _h, status) => { statuses.push(status); } },
      tenantId: "t",
    });
    const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: {
      query: "loveholidays 35B M5 Max flight", provider: "searxng", searxngBaseUrl: "https://sx.test",
    } }));
    expect(out).toMatchObject({ results: [], count: 0, blocked: true });
    expect(out.error).toContain("off-topic");
    expect(statuses).toEqual(["blocked"]);
  });

  it("filters and ranks the full response before applying maxResults", async () => {
    const c = await connect({
      fetchHtml: async () => "",
      httpFetch: async () => JSON.stringify({ results: [
        { title: "loveholidays VP", url: "https://linkedin.com/profile" },
        { title: "M5 flight", url: "https://other.test" },
        { title: "35B M5 flight", content: "loveholidays engineer", url: "https://deploy.live/post" },
      ] }),
      registry: { recordRequest: async () => undefined }, tenantId: "t",
    });
    const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: {
      query: "loveholidays 35B M5 Max flight", provider: "searxng", searxngBaseUrl: "https://sx.test", maxResults: 1,
    } }));
    expect(out).toMatchObject({ count: 1, results: [{ url: "https://deploy.live/post" }] });
    expect(out.blocked).toBeUndefined();
  });

  it("enforces site restrictions before returning MCP search results", async () => {
    const c = await connect({
      fetchHtml: async () => DDG_HIT,
      registry: { recordRequest: async () => undefined }, tenantId: "t",
    });
    const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "site:iana.org domains" } }));
    expect(out).toMatchObject({ results: [], count: 0, blocked: true });
  });

  it("recovers a site query through the anonymous endpoint before browser work", async () => {
    vi.mocked(fetchPublicText).mockResolvedValueOnce('<rss><channel><item><link>https://docs.python.org/3/library/asyncio.html</link><title>Python asyncio documentation</title></item></channel></rss>');
    const browser = vi.fn(async () => { throw new Error("browser must not run"); });
    const c = await connect({ fetchHtml: browser,
      registry: { recordRequest: async () => undefined }, tenantId: "t" });
    const query = "site:python.org asyncio documentation";
    const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query, maxResults: 1 } }));
    expect(out).toMatchObject({ provider: "bing", count: 1, results: [{ url: "https://docs.python.org/3/library/asyncio.html" }] });
    expect(new URL(vi.mocked(fetchPublicText).mock.calls.at(-1)![0]).searchParams.get("q")).toBe(query);
    expect(browser).not.toHaveBeenCalled();
  });

  it("retries off-topic HTML on another exit and returns useful evidence", async () => {
    const prev = process.env.HYPERCRAWL_PROXIES;
    process.env.HYPERCRAWL_PROXIES = "http://x:1,http://y:2";
    try {
      let calls = 0;
      const c = await connect({
        fetchHtml: async () => ++calls === 1
          ? '<a class="result__a" href="https://pkmn.help/">Pokémon Type Calculator</a>'
          : '<a class="result__a" href="https://deploy.live/post">Local LLMs on an M5 flight</a>',
        registry: { recordRequest: async () => undefined }, tenantId: "t",
      });
      const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "loveholidays 35B M5 Max flight" } }));
      expect(calls).toBe(2);
      expect(out.blocked).toBeUndefined();
      expect(out.results[0].url).toBe("https://deploy.live/post");
    } finally {
      if (prev === undefined) delete process.env.HYPERCRAWL_PROXIES;
      else process.env.HYPERCRAWL_PROXIES = prev;
    }
  });

  it("keeps an uncertain JEV result set instead of turning advisory output into a block", async () => {
    const judge = {
      assess: vi.fn(async () => ({
        verdict: "needs_review" as const,
        confidence: 0.5,
        probabilities: { relevant: 0.2, off_topic: 0.3, needs_review: 0.5 },
      })),
    };
    const c = await connect({
      fetchHtml: async () => DDG_HIT,
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
      serpRelevanceJudge: judge,
    });
    // The query shares terms with the fixture title so main's relevance filter keeps the hit.
    const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "foo bar hit" } }));
    expect(out.count).toBe(1);
    expect(out.blocked).toBeUndefined();
    expect(judge.assess).toHaveBeenCalledTimes(1);
  });

  it("flags an off-topic result set instead of returning it as a real answer", async () => {
    // Observed on hypercrawl-vm 2026-09-14: a query about ATARC/federal-agency
    // events returned ten well-formed rows about a distance calculator, and
    // another returned Chinese-language pizza pages. Every row parsed cleanly,
    // so count>0 read as success -- the failure a caller cannot detect.
    const JUNK =
      `<a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent("https://calc.test/distance")}">Distance Calculator</a>`;
    const c = await connect({
      fetchHtml: async () => JUNK,
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
    });
    const out = parse(
      await c.callTool({
        name: "hypercrawl_search",
        arguments: { query: "ATARC AI working group federal agency events" },
      }),
    );
    expect(out.count).toBe(0);
    expect(out.blocked).toBe(true);
    expect(out.error).toMatch(/off-topic/i);
  });

  it("passes an on-topic result set through untouched", async () => {
    const ON_TOPIC =
      `<a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent("https://atarc.test/wg")}">ATARC AI working group events</a>`;
    const c = await connect({
      fetchHtml: async () => ON_TOPIC,
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
    });
    const out = parse(
      await c.callTool({
        name: "hypercrawl_search",
        arguments: { query: "ATARC AI working group federal agency events" },
      }),
    );
    expect(out.count).toBe(1);
    expect(out.blocked).toBeUndefined();
  });

  it("leaves a genuine zero-hit query unflagged", async () => {
    const c = await connect({
      // Realistically sized. A 38-byte body is not something any engine
      // returns; a real zero-hit page still ships the search box and footer.
      // That became load-bearing once a truncated body was itself treated as a
      // block signal (DuckDuckGo's error stub carries no challenge marker).
      fetchHtml: async () =>
        "<html><body><form id='search_form'></form><p>nothing here</p>" +
        `<footer>${"about privacy settings help ".repeat(80)}</footer></body></html>`,
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
    });
    const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "q" } }));
    expect(out.count).toBe(0);
    expect(out.blocked).toBeUndefined();
  });

  it("retries a blocked SERP on the next exit and succeeds, when a pool is configured", async () => {
    const prev = process.env.HYPERCRAWL_PROXIES;
    process.env.HYPERCRAWL_PROXIES = "http://x:1,http://y:2,http://z:3";
    try {
      let calls = 0;
      const c = await connect({
        fetchHtml: async () => "",
        // Two blocked exits, then a good one — the shape of a partially rate-limited pool.
        fetchPage: async () => {
          calls += 1;
          return calls < 3
            ? { html: CHALLENGE, blocked: true }
            : { html: DDG_HIT, blocked: false };
        },
        registry: { recordRequest: async () => undefined },
        tenantId: "t",
      });
      const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "q" } }));
      expect(calls).toBe(3);
      expect(out.blocked).toBeUndefined();
      expect(out.count).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.HYPERCRAWL_PROXIES;
      else process.env.HYPERCRAWL_PROXIES = prev;
    }
  });

  it.each(["fetchPage", "fetchHtml"] as const)(
    "returns a structured blocked result when %s exhausts the proxy pool during retry",
    async (fetchMethod) => {
      const prev = process.env.HYPERCRAWL_PROXIES;
      process.env.HYPERCRAWL_PROXIES = "http://x:1,http://y:2,http://z:3";
      try {
        let calls = 0;
        const statuses: string[] = [];
        const fetchHtml = async () => {
          calls += 1;
          if (calls === 2) {
            throw new Error("No healthy proxy available; configured proxy pool is cooling down");
          }
          return CHALLENGE;
        };
        const c = await connect({
          fetchHtml,
          ...(fetchMethod === "fetchPage"
            ? { fetchPage: async () => ({ html: await fetchHtml(), blocked: true }) }
            : {}),
          registry: { recordRequest: async (_t, _h, status) => { statuses.push(status); } },
          tenantId: "t",
        });
        const response = await c.callTool({ name: "hypercrawl_search", arguments: { query: "q" } });
        expect(response.isError).not.toBe(true);
        const out = parse(response);
        expect(out).toMatchObject({ results: [], count: 0, blocked: true, attempts: 3 });
        expect(out.error).toContain("proxy pool is cooling down");
        expect(calls).toBe(2);
        expect(statuses).toEqual(["blocked"]);
      } finally {
        if (prev === undefined) delete process.env.HYPERCRAWL_PROXIES;
        else process.env.HYPERCRAWL_PROXIES = prev;
      }
    },
  );

  it("can use anonymous Bing when the browser proxy pool is cooling down", async () => {
    vi.mocked(fetchPublicText).mockImplementation(async raw => {
      if (new URL(raw).hostname !== "www.bing.com") throw new Error("DuckDuckGo unavailable");
      return '<rss><channel><item><link>https://www.nasa.gov/</link><title>NASA</title></item></channel></rss>';
    });
    const browser = vi.fn(async () => { throw new Error("No healthy proxy available; configured proxy pool is cooling down"); });
    const c = await connect({ fetchHtml: browser,
      registry: { recordRequest: async () => undefined }, tenantId: "t" });
    const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "NASA", provider: "duckduckgo" } }));
    expect(out).toMatchObject({ provider: "bing", count: 1, results: [{ url: "https://www.nasa.gov/" }] });
    expect(browser).toHaveBeenCalledTimes(1);
  });

  it("does not retry when no rotation pool is configured (same IP, futile)", async () => {
    const prev = process.env.HYPERCRAWL_PROXIES;
    delete process.env.HYPERCRAWL_PROXIES;
    try {
      let calls = 0;
      const c = await connect({
        fetchHtml: async () => "",
        fetchPage: async () => {
          calls += 1;
          return { html: CHALLENGE, blocked: true };
        },
        registry: { recordRequest: async () => undefined },
        tenantId: "t",
      });
      const out = parse(await c.callTool({ name: "hypercrawl_search", arguments: { query: "q" } }));
      expect(calls).toBe(3);
      expect(out.providerAttempts.filter((a: { provider: string }) => a.provider === "duckduckgo")).toHaveLength(1);
      expect(out.blocked).toBe(true);
      expect(out.attempts).toBe(3);
    } finally {
      if (prev !== undefined) process.env.HYPERCRAWL_PROXIES = prev;
    }
  });

  it("caps attempts at the pool size", async () => {
    const prev = process.env.HYPERCRAWL_PROXIES;
    process.env.HYPERCRAWL_PROXIES = "http://x:1,http://y:2";
    try {
      let calls = 0;
      const c = await connect({
        fetchHtml: async () => "",
        fetchPage: async () => {
          calls += 1;
          return { html: CHALLENGE, blocked: true };
        },
        registry: { recordRequest: async () => undefined },
        tenantId: "t",
      });
      const out = parse(
        await c.callTool({ name: "hypercrawl_search", arguments: { query: "q", maxAttempts: 10 } }),
      );
      expect(out.providerAttempts.filter((a: { provider: string }) => a.provider === "duckduckgo")).toHaveLength(2);
      expect(calls).toBe(4);
      expect(out.attempts).toBe(4);
    } finally {
      if (prev === undefined) delete process.env.HYPERCRAWL_PROXIES;
      else process.env.HYPERCRAWL_PROXIES = prev;
    }
  });

  it("records the blocked outcome to the registry rather than logging it as ok", async () => {
    const statuses: string[] = [];
    const c = await connect({
      fetchHtml: async () => CHALLENGE,
      registry: {
        recordRequest: async (_t: string, _h: string, status: string) => {
          statuses.push(status);
          return undefined;
        },
      },
      tenantId: "t",
    });
    await c.callTool({ name: "hypercrawl_search", arguments: { query: "q" } });
    expect(statuses).toEqual(["blocked"]);
  });
});
