import { describe, it, expect, vi } from "vitest";
import { Registry } from "@hypercrawl/registry";
import { buildServerDeps } from "./deps.js";
import { runWithTenant } from "./tenant-context.js";

describe("X pages on the crawl ladder", () => {
  const env = {
    HYPERCRAWL_CRAWL_DELAY_MS: "0",
    HYPERCRAWL_RESIDENTIAL_PROXY: "http://u:p@metered.example:1",
    HYPERCRAWL_UNBLOCKER_PROVIDER: "brightdata",
    HYPERCRAWL_UNBLOCKER_API_KEY: "k",
  };

  it("stops at the routed read instead of falling through to a paid or signed-in rung", async () => {
    const renderHtml = vi.fn(async () => "<html><body>page</body></html>");
    const unblocker = vi.fn(async () => new Response("<html>paid</html>"));
    vi.stubGlobal("fetch", unblocker);
    const deps = buildServerDeps(env, { version: "test", renderHtml });
    await expect(deps.fetchPage!("https://x.com/search?q=hypercrawl")).rejects.toThrow(/signed-in/);
    expect(renderHtml).not.toHaveBeenCalled();
    // robots.txt is the one request a polite crawl may still send.
    expect(unblocker.mock.calls.filter((c) => !String((c as unknown[])[0]).endsWith("/robots.txt"))).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("still drives the page when the caller passes actions", async () => {
    const renderHtml = vi.fn(async () => `<html><body>${"content ".repeat(400)}</body></html>`);
    const deps = buildServerDeps(env, { version: "test", renderHtml });
    const page = await deps.fetchPage!("https://x.com/ada", { actions: [{ type: "wait", ms: 1 }] as never });
    expect(page.html).toContain("content");
    expect((renderHtml.mock.calls[0] as unknown[])[1]).toMatchObject({ actions: [{ type: "wait", ms: 1 }] });
  });

  it("leaves other sites on the ladder", async () => {
    const renderHtml = vi.fn(async () => `<html><body>${"content ".repeat(400)}</body></html>`);
    const deps = buildServerDeps(env, { version: "test", renderHtml });
    expect((await deps.fetchPage!("https://example.com/")).html).toContain("content");
  });

  it("routes ordinary hosts through the unblocker when IPRoyal is paused", async () => {
    const blocked = "<html><title>Just a moment...</title><body>checking your browser</body></html>";
    const renderHtml = vi.fn(async () => blocked);
    const unblocker = vi.fn(async () =>
      new Response(`<html><body><h1>Company</h1><p>${"words ".repeat(40)}</p></body></html>`),
    );
    vi.stubGlobal("fetch", unblocker);
    try {
      const deps = buildServerDeps(
        {
          HYPERCRAWL_CRAWL_DELAY_MS: "0",
          HYPERCRAWL_IPROYAL_PAUSED: "1",
          HYPERCRAWL_UNBLOCKER_PROVIDER: "scrapingbee",
          HYPERCRAWL_UNBLOCKER_API_KEY: "k",
        },
        { version: "test", renderHtml, robotsFetch: async () => null },
      );
      const page = await deps.fetchPage!("https://www.lincolnelectric.com/en");
      expect(page).toMatchObject({ blocked: false, via: "unblocker" });
      expect(page.html).toContain("Company");
      expect(unblocker).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not spend the unblocker on Instagram while IPRoyal is paused", async () => {
    const blocked = "<html><title>Just a moment...</title><body>checking your browser</body></html>";
    const renderHtml = vi.fn(async () => blocked);
    const unblocker = vi.fn(async () => new Response("<html><body><h1>paid</h1></body></html>"));
    vi.stubGlobal("fetch", unblocker);
    try {
      const deps = buildServerDeps(
        {
          HYPERCRAWL_CRAWL_DELAY_MS: "0",
          HYPERCRAWL_IPROYAL_PAUSED: "1",
          HYPERCRAWL_UNBLOCKER_PROVIDER: "scrapingbee",
          HYPERCRAWL_UNBLOCKER_API_KEY: "k",
        },
        { version: "test", renderHtml, robotsFetch: async () => null },
      );
      const page = await deps.fetchPage!("https://www.instagram.com/ada/");
      expect(page.blocked).toBe(true);
      expect(page.via).not.toBe("unblocker");
      expect(
        unblocker.mock.calls.filter((c) => !String((c as unknown[])[0]).endsWith("/robots.txt")),
      ).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("buildServerDeps", () => {
  it("builds crawl pacing from the injected environment", () => {
    const deps = buildServerDeps(
      { HYPERCRAWL_CRAWL_DELAY_MS: "250", HYPERCRAWL_CRAWL_JITTER_MS: "0" },
      { version: "test" }
    );

    expect(deps.crawlThrottle).toBeDefined();
  });

  it("paces by default, so an unconfigured deployment is still polite", () => {
    // The whole point of the PR is that the crawler can hammer one host. Left
    // opt-in that stayed true everywhere unless someone set an env var.
    expect(buildServerDeps({}, { version: "test" }).crawlThrottle).toBeDefined();
  });

  it("keeps a site's robots.txt Crawl-delay when a deployment turns its own delay off", async () => {
    vi.useFakeTimers();
    try {
      const fetched: string[] = [];
      const robotsFetch = vi.fn(async () => "User-agent: *\nCrawl-delay: 2");
      const deps = buildServerDeps(
        { HYPERCRAWL_CRAWL_DELAY_MS: "0" },
        {
          version: "test",
          robotsFetch,
          fetchHtml: async (url) => {
            fetched.push(url);
            return "<h1>ok</h1>";
          },
        },
      );

      await deps.fetchHtml("https://polite.test/a");
      const second = deps.fetchHtml("https://polite.test/b");
      await vi.advanceTimersByTimeAsync(1_999);
      expect(fetched).toEqual(["https://polite.test/a"]);
      await vi.advanceTimersByTimeAsync(1);
      await second;

      expect(fetched).toEqual(["https://polite.test/a", "https://polite.test/b"]);
      expect(robotsFetch).toHaveBeenCalledTimes(1);
      expect(robotsFetch).toHaveBeenCalledWith("https://polite.test/robots.txt");
    } finally {
      vi.useRealTimers();
    }
  });

  it("spaces the direct fetch and an escalation rung by the site's Crawl-delay", async () => {
    vi.useFakeTimers();
    try {
      const calls: Array<string | undefined> = [];
      const renderHtml = vi.fn(async (_url: string, opts?: { proxy?: string }) => {
        calls.push(opts?.proxy);
        return opts?.proxy
          ? "<html><h1>a real page with enough words to not look like a stub at all</h1></html>"
          : "<html><title>Just a moment...</title><body>checking your browser</body></html>";
      });
      const deps = buildServerDeps(
        { HYPERCRAWL_CRAWL_DELAY_MS: "0", HYPERCRAWL_RESIDENTIAL_PROXY: "http://proxy.example:8080" },
        {
          version: "test",
          renderHtml: renderHtml as never,
          robotsFetch: async () => "User-agent: hypercrawl\nCrawl-delay: 3",
        },
      );

      const page = deps.fetchPage!("https://polite.test/p", {});
      await vi.advanceTimersByTimeAsync(2_999);
      expect(calls).toEqual([undefined]);
      await vi.advanceTimersByTimeAsync(1);

      expect((await page).via).toBe("residential");
      expect(calls).toEqual([undefined, "http://proxy.example:8080"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a session-aware renderer inside the recovery pipeline", async () => {
    const renderHtml = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("navigation timeout"), { name: "TimeoutError" }))
      .mockResolvedValueOnce("<html><h1>Company</h1></html>");
    const deps = buildServerDeps({ HYPERCRAWL_RESIDENTIAL_PROXY: "http://proxy.example:8080" }, {
      version: "1", renderHtml, robotsFetch: async () => null,
    });
    const result = await deps.fetchPage!("https://example.com", { backend: "puppeteer", headless: true });
    expect(result).toEqual({ html: "<html><h1>Company</h1></html>", blocked: false, via: "residential" });
    // Each rung is capped by the page budget (#230 AC5): direct keeps its 30s
    // default, residential gets at most 55s and never more than the time left.
    expect(renderHtml).toHaveBeenNthCalledWith(1, "https://example.com", {
      backend: "puppeteer", headless: true, timeoutMs: 30_000, onDocumentStatus: expect.any(Function),
    });
    expect(renderHtml).toHaveBeenNthCalledWith(2, "https://example.com", {
      backend: "puppeteer", headless: true, proxy: "http://proxy.example:8080",
      timeoutMs: expect.any(Number), leanLoad: true, onDocumentStatus: expect.any(Function),
    });
    expect(renderHtml.mock.calls[1]![1].timeoutMs).toBeLessThanOrEqual(55_000);
  });
  it("feeds the rendered document's HTTP status into the block check (403 escalates)", async () => {
    const body = "<html><head><title>Company</title></head><body><h1>Company</h1><p>" + "About us. ".repeat(40) + "</p></body></html>";
    const renderHtml = vi.fn(async (_u: string, o?: { proxy?: string; onDocumentStatus?: (s: number) => void }) => {
      o?.onDocumentStatus?.(o.proxy ? 200 : 403);
      return body;
    });
    const deps = buildServerDeps({ HYPERCRAWL_RESIDENTIAL_PROXY: "http://proxy.example:8080" }, {
      version: "1", renderHtml: renderHtml as never, robotsFetch: async () => null,
    });
    const result = await deps.fetchPage!("https://example.com");
    // The ladder's final status travels with the body, so the read verbs' page-state check sees it.
    expect(result).toEqual({ html: body, blocked: false, via: "residential", status: 200 });
    expect(renderHtml).toHaveBeenCalledTimes(2);
  });
  it("resolves the request tenant from the ALS context, else the process default", async () => {
    const deps = buildServerDeps({ HYPERCRAWL_TENANT_ID: "default-t" }, { version: "1" });
    expect(deps.tenantId).toBe("default-t"); // no request context
    await runWithTenant("req-tenant", async () => {
      expect(deps.tenantId).toBe("req-tenant"); // per-request override
    });
    expect(deps.tenantId).toBe("default-t"); // cleared after the request
  });

  it("builds the default deps: registry + fetchHtml + version + tenant, generate gated on the API key", () => {
    // No DATABASE_URL needed — the default Registry() binds the db lazily.
    const deps = buildServerDeps({}, { version: "1.2.3" });
    expect(deps.version).toBe("1.2.3");
    expect(deps.registry).toBeInstanceOf(Registry);
    expect(typeof deps.fetchHtml).toBe("function");
    // P0: tenant defaults to 'local' at the boundary.
    expect(deps.tenantId).toBe("local");
    // No ANTHROPIC_API_KEY in this env -> generate omitted.
    expect(deps.generate).toBeUndefined();
  });

  it("defaults tenant from HYPERCRAWL_TENANT_ID when set", () => {
    const deps = buildServerDeps({ HYPERCRAWL_TENANT_ID: "acme" }, { version: "1.0.0" });
    expect(deps.tenantId).toBe("acme");
  });

  it("wires generate when HYPERCRAWL_LLM=1 and ANTHROPIC_API_KEY is present", () => {
    const deps = buildServerDeps({ HYPERCRAWL_LLM: "1", ANTHROPIC_API_KEY: "sk-test" }, { version: "1.0.0" });
    expect(typeof deps.generate).toBe("function");
  });

  it("honors injected overrides (registry / tenantId / fetchHtml / generate / getCookies / runAgent)", async () => {
    const registry = new Registry();
    const fetchHtml = async () => "<html></html>";
    const generate = async () => ({}) as never;
    const getCookies = async () => [];
    const runAgent = async () => ({}) as never;
    const fetchHtmlSpy = vi.fn(fetchHtml);
    const deps = buildServerDeps(
      {},
      {
        version: "9.9.9", registry, tenantId: "injected", fetchHtml: fetchHtmlSpy, generate, getCookies, runAgent,
        robotsFetch: async () => null,
      },
    );
    expect(deps.registry).toBe(registry);
    expect(deps.tenantId).toBe("injected");
    // Wrapped only to wait on the throttle; the injected fetch still answers.
    await expect(deps.fetchHtml("https://x.test/", { headless: true })).resolves.toBe("<html></html>");
    expect(fetchHtmlSpy).toHaveBeenCalledWith("https://x.test/", { headless: true });
    expect(deps.generate).toBe(generate);
    expect(deps.getCookies).toBe(getCookies);
    expect(deps.runAgent).toBe(runAgent);
  });

  it("omits optional deps that were not provided", () => {
    const deps = buildServerDeps({}, { version: "1.0.0" });
    expect("getCookies" in deps).toBe(false);
    expect("runAgent" in deps).toBe(false);
  });
});

describe("lean loads on the residential rung", () => {
  const env = {
    HYPERCRAWL_CRAWL_DELAY_MS: "0",
    HYPERCRAWL_RESIDENTIAL_PROXY: "http://u:p@metered.example:1",
  };
  const blockedPage = "<html><title>Just a moment...</title><body>checking your browser</body></html>";
  const goodPage = `<html><body><h1>Company</h1><p>${"words ".repeat(400)}</p></body></html>`;

  it("filters heavy and tracker requests on the proxied load only", async () => {
    const renderHtml = vi.fn(async (_u: string, o?: { proxy?: string }) => (o?.proxy ? goodPage : blockedPage));
    const deps = buildServerDeps(env, { version: "test", renderHtml, robotsFetch: async () => null });
    const page = await deps.fetchPage!("https://www.example-company.com/");
    expect(page).toMatchObject({ via: "residential" });
    const calls = renderHtml.mock.calls.map((c) => (c as unknown[])[1] as { proxy?: string; leanLoad?: boolean });
    expect(calls.find((o) => !o?.proxy)?.leanLoad).toBeUndefined();
    expect(calls.find((o) => o?.proxy)?.leanLoad).toBe(true);
  });

  it("retries the proxied load unfiltered once when the filtered page still looks blocked", async () => {
    const renderHtml = vi.fn(async (_u: string, o?: { proxy?: string; leanLoad?: boolean }) =>
      o?.proxy && !o.leanLoad ? goodPage : blockedPage);
    const deps = buildServerDeps(env, { version: "test", renderHtml, robotsFetch: async () => null });
    const page = await deps.fetchPage!("https://www.example-company.com/");
    expect(page).toMatchObject({ via: "residential", blocked: false });
    const proxied = renderHtml.mock.calls
      .map((c) => (c as unknown[])[1] as { proxy?: string; leanLoad?: boolean })
      .filter((o) => o?.proxy);
    expect(proxied.map((o) => o.leanLoad === true)).toEqual([true, false]);
  });
});

describe("sites that need a full load", () => {
  it("loads a site in full after one lean load was blocked and the full load worked", async () => {
    const env = { HYPERCRAWL_CRAWL_DELAY_MS: "0", HYPERCRAWL_RESIDENTIAL_PROXY: "http://u:p@metered.example:1" };
    const blockedPage = "<html><title>Just a moment...</title><body>checking your browser</body></html>";
    const goodPage = `<html><body><h1>Listing</h1><p>${"words ".repeat(400)}</p></body></html>`;
    const renderHtml = vi.fn(async (_u: string, o?: { proxy?: string; leanLoad?: boolean }) =>
      o?.proxy && !o.leanLoad ? goodPage : blockedPage);
    const deps = buildServerDeps(env, { version: "test", renderHtml, robotsFetch: async () => null });
    await deps.fetchPage!("https://www.needs-full.example/a");
    await deps.fetchPage!("https://www.needs-full.example/b");
    const proxied = renderHtml.mock.calls
      .map((c) => (c as unknown[])[1] as { proxy?: string; leanLoad?: boolean })
      .filter((o) => o?.proxy)
      .map((o) => o.leanLoad === true);
    expect(proxied).toEqual([true, false, false]);
  });

  it("tries a lean load again once the 6-hour memory expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const env = { HYPERCRAWL_CRAWL_DELAY_MS: "0", HYPERCRAWL_RESIDENTIAL_PROXY: "http://u:p@metered.example:1" };
      const blockedPage = "<html><title>Just a moment...</title><body>checking your browser</body></html>";
      const goodPage = `<html><body><h1>Listing</h1><p>${"words ".repeat(400)}</p></body></html>`;
      const renderHtml = vi.fn(async (_u: string, o?: { proxy?: string; leanLoad?: boolean }) =>
        o?.proxy && !o.leanLoad ? goodPage : blockedPage);
      const deps = buildServerDeps(env, { version: "test", renderHtml, robotsFetch: async () => null });
      await deps.fetchPage!("https://www.expires.example/a");
      vi.setSystemTime(Date.now() + 6 * 60 * 60 * 1000 + 1);
      await deps.fetchPage!("https://www.expires.example/b");
      const proxied = renderHtml.mock.calls
        .map((c) => (c as unknown[])[1] as { proxy?: string; leanLoad?: boolean })
        .filter((o) => o?.proxy)
        .map((o) => o.leanLoad === true);
      expect(proxied).toEqual([true, false, true, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips the full retry for a host whose last retry was blocked too", async () => {
    const env = { HYPERCRAWL_CRAWL_DELAY_MS: "0", HYPERCRAWL_RESIDENTIAL_PROXY: "http://u:p@metered.example:1" };
    const blockedPage = "<html><title>Just a moment...</title><body>checking your browser</body></html>";
    const renderHtml = vi.fn(async () => blockedPage);
    const deps = buildServerDeps(env, { version: "test", renderHtml, robotsFetch: async () => null });
    await deps.fetchPage!("https://www.always-blocked.example/a");
    await deps.fetchPage!("https://www.always-blocked.example/b");
    const proxied = renderHtml.mock.calls
      .map((c) => (c as unknown[])[1] as { proxy?: string; leanLoad?: boolean })
      .filter((o) => o?.proxy)
      .map((o) => o.leanLoad === true);
    expect(proxied).toEqual([true, false, true]);
  });

  it("retries in full again once a blocked-retry memory expires after 1 hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const env = { HYPERCRAWL_CRAWL_DELAY_MS: "0", HYPERCRAWL_RESIDENTIAL_PROXY: "http://u:p@metered.example:1" };
      const blockedPage = "<html><title>Just a moment...</title><body>checking your browser</body></html>";
      const renderHtml = vi.fn(async () => blockedPage);
      const deps = buildServerDeps(env, { version: "test", renderHtml, robotsFetch: async () => null });
      await deps.fetchPage!("https://www.lean-expires.example/a");
      vi.setSystemTime(Date.now() + 30 * 60 * 1000);
      await deps.fetchPage!("https://www.lean-expires.example/b");
      vi.setSystemTime(Date.now() + 31 * 60 * 1000);
      await deps.fetchPage!("https://www.lean-expires.example/c");
      const proxied = renderHtml.mock.calls
        .map((c) => (c as unknown[])[1] as { proxy?: string; leanLoad?: boolean })
        .filter((o) => o?.proxy)
        .map((o) => o.leanLoad === true);
      expect(proxied).toEqual([true, false, true, true, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a working full result when a concurrent retry finishes blocked after it", async () => {
    const env = { HYPERCRAWL_CRAWL_DELAY_MS: "0", HYPERCRAWL_RESIDENTIAL_PROXY: "http://u:p@metered.example:1" };
    const blockedPage = "<html><title>Just a moment...</title><body>checking your browser</body></html>";
    const goodPage = `<html><body><h1>Listing</h1><p>${"words ".repeat(400)}</p></body></html>`;
    let fullCalls = 0;
    const renderHtml = vi.fn(async (_u: string, o?: { proxy?: string; leanLoad?: boolean }) => {
      if (!o?.proxy || o.leanLoad) return blockedPage;
      fullCalls += 1;
      if (fullCalls === 1) return goodPage; // first retry works and finishes first
      await new Promise((r) => setTimeout(r, 20));
      return blockedPage; // second retry finishes later, blocked
    });
    const deps = buildServerDeps(env, { version: "test", renderHtml, robotsFetch: async () => null });
    await Promise.all([
      deps.fetchPage!("https://www.race.example/a"),
      deps.fetchPage!("https://www.race.example/b"),
    ]);
    renderHtml.mockClear();
    await deps.fetchPage!("https://www.race.example/c");
    const proxied = renderHtml.mock.calls
      .map((c) => (c as unknown[])[1] as { proxy?: string; leanLoad?: boolean })
      .filter((o) => o?.proxy)
      .map((o) => o.leanLoad === true);
    expect(fullCalls).toBe(3);
    expect(proxied).toEqual([false]);
  });
});
