import { describe, it, expect, vi } from "vitest";
import { looksBlocked, fetchWithEscalation, EscalationTimeoutError, crawlBudgetMs, pageBudgetMs, DEFAULT_PAGE_BUDGET_MS, isDeadHostError, scrapeTimeoutMs, DEFAULT_CRAWL_BUDGET_MS, MIN_URL_SCRAPE_TIMEOUT_MS, MAX_URL_SCRAPE_TIMEOUT_MS } from "./escalate.js";

describe("looksBlocked", () => {
  it("flags anti-bot challenge markers", () => {
    expect(looksBlocked("<html><title>Just a moment...</title><body>checking your browser</body></html>")).toBe(true);
    expect(looksBlocked("<html>Pardon Our Interruption</html>")).toBe(true);
    expect(looksBlocked("<html>Please enable JS and cookies to continue</html>")).toBe(true);
    expect(looksBlocked("<html>Access Denied</html>")).toBe(true);
    expect(looksBlocked("<html><div id='px-captcha'></div></html>")).toBe(true);
  });

  it("flags blocking HTTP status codes", () => {
    expect(looksBlocked("<html><h1>real</h1></html>", 403)).toBe(true);
    expect(looksBlocked("<html><h1>real</h1></html>", 429)).toBe(true);
    expect(looksBlocked("<html><h1>real</h1></html>", 503)).toBe(true);
  });

  it("flags a tiny contentless stub (the IMDb-style challenge page)", () => {
    // Small body, no heading, no structured data — a challenge stub, not a real page.
    expect(looksBlocked("<html><head></head><body><script>x()</script></body></html>")).toBe(true);
  });

  it("passes a small BUT content-bearing page (has an h1 / structured data)", () => {
    expect(looksBlocked("<html><body><h1>Hello</h1></body></html>")).toBe(false);
    expect(looksBlocked(`<html><body><script type="application/ld+json">{"a":1}</script></body></html>`)).toBe(false);
  });

  it("passes a normal large page", () => {
    expect(looksBlocked("<html><body><main>" + "x".repeat(5000) + "</main></body></html>", 200)).toBe(false);
  });

  it("does not treat Cloudflare Bot Management JSD beacons as challenges (#230 Graco)", () => {
    // Real product pages often embed `/cdn-cgi/challenge-platform/scripts/jsd/main.js`.
    // That is not an interstitial; flagging it burned the 20s challenge wait + MCP budget.
    const page =
      "<html><body><h1>About Graco</h1><p>" +
      "x".repeat(500) +
      "</p><script src='/cdn-cgi/challenge-platform/scripts/jsd/main.js'></script></body></html>";
    expect(looksBlocked(page, 200)).toBe(false);
    expect(looksBlocked("<html><body>/cdn-cgi/challenge-platform/h/flow</body></html>")).toBe(true);
  });

  it("flags empty-title SPA chrome shells so residential can run (#230 Kennametal)", () => {
    const shell =
      "<html><head><title></title></head><body><div id='root'>" +
      "<!--" +
      "x".repeat(6000) +
      "--></div></body></html>";
    expect(looksBlocked(shell, 200)).toBe(true);
  });

  it("flags mid-size contentless chrome shells (#230 SAIA)", () => {
    const stub =
      "<html><head><title>SAIA</title></head><body><div id='app'>" +
      "x".repeat(3000) +
      "</div></body></html>";
    // No h1/article/hydration; body text is a long opaque blob with no paragraph —
    // still "readable" length > 150 via raw text. Use empty-ish body instead:
    const cookieWall =
      "<html><head><title>SAIA</title></head><body>" +
      "<script>" +
      "x".repeat(3200) +
      "</script><div id='onetrust'></div></body></html>";
    expect(looksBlocked(cookieWall, 200)).toBe(true);
    expect(looksBlocked(stub, 200)).toBe(false); // opaque but long visible text — leave alone
  });
});

describe("fetchWithEscalation", () => {
  it("returns the direct fetch when it is not blocked (no proxy used)", async () => {
    const fetchHtml = vi.fn(async (_u: string, _p?: string) => "<html><h1>ok</h1></html>");
    const r = await fetchWithEscalation("https://x.com", { fetchHtml, residentialProxy: "http://resi" });
    expect(r).toEqual({ html: "<html><h1>ok</h1></html>", escalated: false, blocked: false, via: "direct" });
    expect(fetchHtml).toHaveBeenCalledTimes(1);
    expect(fetchHtml).toHaveBeenCalledWith("https://x.com", undefined, undefined);
  });

  it("retries through the residential proxy when the direct fetch looks blocked", async () => {
    const fetchHtml = vi
      .fn<(u: string, p?: string) => Promise<string>>()
      .mockResolvedValueOnce("<html>Just a moment...</html>")
      .mockResolvedValueOnce("<html><body><h1>real content</h1></body></html>");
    const r = await fetchWithEscalation("https://x.com", { fetchHtml, residentialProxy: "http://resi:1" });
    expect(r.escalated).toBe(true);
    expect(r.blocked).toBe(false);
    expect(r.html).toContain("real content");
    expect(fetchHtml).toHaveBeenNthCalledWith(1, "https://x.com", undefined, undefined);
    expect(fetchHtml).toHaveBeenNthCalledWith(2, "https://x.com", "http://resi:1", undefined);
  });

  it("retries through the residential proxy when the direct navigation times out", async () => {
    const timeout = new Error("page.goto: Timeout 30000ms exceeded.");
    timeout.name = "TimeoutError";
    const fetchHtml = vi
      .fn<(u: string, p?: string) => Promise<string>>()
      .mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce("<html><body><h1>real content</h1></body></html>");

    const r = await fetchWithEscalation("https://slow.test", {
      fetchHtml,
      residentialProxy: "http://resi:1",
    });

    expect(r).toEqual({
      html: "<html><body><h1>real content</h1></body></html>",
      escalated: true,
      blocked: false,
      via: "residential",
    });
    expect(fetchHtml).toHaveBeenNthCalledWith(1, "https://slow.test", undefined, undefined);
    expect(fetchHtml).toHaveBeenNthCalledWith(2, "https://slow.test", "http://resi:1", undefined);
  });

  it("propagates a direct navigation failure when no transport fallback is configured", async () => {
    const timeout = new Error("page.goto: Timeout 30000ms exceeded.");
    timeout.name = "TimeoutError";
    const fetchHtml = vi.fn(async () => { throw timeout; });

    await expect(fetchWithEscalation("https://slow.test", { fetchHtml })).rejects.toBe(timeout);
    expect(fetchHtml).toHaveBeenCalledTimes(1);
  });

  it("continues to the unblocker when direct and residential navigation both fail", async () => {
    const fetchHtml = vi.fn(async () => { throw new Error("navigation failed"); });
    const unblockerFetch = vi.fn(async () => "<html><body><h1>unblocked content</h1></body></html>");

    const r = await fetchWithEscalation("https://slow.test", {
      fetchHtml,
      residentialProxy: "http://resi:1",
      unblockerFetch,
    });

    expect(r).toEqual({
      html: "<html><body><h1>unblocked content</h1></body></html>",
      escalated: true,
      blocked: false,
      via: "unblocker",
    });
    expect(fetchHtml).toHaveBeenCalledTimes(2);
    expect(unblockerFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the direct blocked result when the residential navigation fails", async () => {
    const blocked = "<html>Access Denied</html>";
    const fetchHtml = vi
      .fn<(u: string, p?: string) => Promise<string>>()
      .mockResolvedValueOnce(blocked)
      .mockRejectedValueOnce(new Error("proxy navigation failed"));

    const r = await fetchWithEscalation("https://blocked.test", {
      fetchHtml,
      residentialProxy: "http://resi:1",
    });

    expect(r).toEqual({
      html: blocked,
      escalated: true,
      blocked: true,
      via: "direct",
    });
  });

  it("does not escalate when blocked but no residential proxy is configured", async () => {
    const fetchHtml = vi.fn(async () => "<html>Access Denied</html>");
    const r = await fetchWithEscalation("https://x.com", { fetchHtml });
    expect(r).toEqual({ html: "<html>Access Denied</html>", escalated: false, blocked: true, via: "direct" });
    expect(fetchHtml).toHaveBeenCalledTimes(1);
  });

  it("reports blocked:true when even the residential retry is blocked (IMDb-class), without a third attempt", async () => {
    const fetchHtml = vi.fn(async () => "<html>Pardon Our Interruption</html>");
    const r = await fetchWithEscalation("https://imdb.com", { fetchHtml, residentialProxy: "http://resi:1" });
    expect(r.escalated).toBe(true);
    expect(r.blocked).toBe(true);
    expect(fetchHtml).toHaveBeenCalledTimes(2);
  });

  it("short-circuits the browser when a specialist handles the domain (LinkedIn-class)", async () => {
    const fetchHtml = vi.fn(async () => "<html>should never be called</html>");
    const specialistFetch = vi.fn(async (_u: string) => "<html><h1>Specialist Profile</h1></html>");
    const r = await fetchWithEscalation("https://www.linkedin.com/in/someone", { fetchHtml, specialistFetch });
    expect(r).toEqual({
      html: "<html><h1>Specialist Profile</h1></html>",
      escalated: true,
      blocked: false,
      via: "specialist",
    });
    expect(specialistFetch).toHaveBeenCalledTimes(1);
    expect(fetchHtml).not.toHaveBeenCalled(); // browser skipped entirely
  });

  it("falls through to the normal cascade when the specialist returns null (no match / no token)", async () => {
    const fetchHtml = vi.fn(async () => "<html><h1>real page</h1></html>");
    const specialistFetch = vi.fn(async (_u: string) => null);
    const r = await fetchWithEscalation("https://example.com", { fetchHtml, specialistFetch });
    expect(r.via).toBe("direct");
    expect(r.blocked).toBe(false);
    expect(fetchHtml).toHaveBeenCalledTimes(1);
  });

  it("escalates to the general unblocker when direct + residential are both blocked", async () => {
    const fetchHtml = vi.fn(async () => "<html>DataDome</html>"); // blocked direct + residential
    const unblockerFetch = vi.fn(async (_u: string) => "<html><body><h1>unblocked content</h1></body></html>");
    const r = await fetchWithEscalation("https://fortress.com", {
      fetchHtml,
      residentialProxy: "http://resi:1",
      unblockerFetch,
    });
    expect(r.via).toBe("unblocker");
    expect(r.blocked).toBe(false);
    expect(r.html).toContain("unblocked content");
    expect(fetchHtml).toHaveBeenCalledTimes(2); // direct + residential, then unblocker
    expect(unblockerFetch).toHaveBeenCalledTimes(1);
  });

  it("reports blocked:true when the unblocker is also blocked/unavailable", async () => {
    const fetchHtml = vi.fn(async () => "<html>Access Denied</html>");
    const unblockerFetch = vi.fn(async (_u: string) => null); // tier unavailable
    const r = await fetchWithEscalation("https://fortress.com", { fetchHtml, unblockerFetch });
    expect(r.blocked).toBe(true);
    expect(unblockerFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the unblocker's (still-blocked) HTML as the best attempt over the direct stub", async () => {
    // No residential proxy. Direct is a 403-class block stub; the unblocker — the most
    // capable tier — returns a fuller page that still trips a block marker (e.g. an
    // interstitial CAPTCHA on an otherwise-rendered page). That richer attempt must be
    // the returned "best", and the metadata must reflect that the unblocker ran.
    const fetchHtml = vi.fn(async () => "<html>Access Denied</html>");
    const unblockerFetch = vi.fn(
      async (_u: string) => "<html><body><h1>real-ish</h1> are you a human</body></html>",
    );
    const r = await fetchWithEscalation("https://fortress.com", { fetchHtml, unblockerFetch });
    expect(r.via).toBe("unblocker");
    expect(r.escalated).toBe(true);
    expect(r.blocked).toBe(true);
    expect(r.html).toContain("real-ish"); // NOT the discarded "Access Denied" direct stub
    expect(unblockerFetch).toHaveBeenCalledTimes(1);
  });

  it("prefers the unblocker's blocked attempt over the residential blocked attempt", async () => {
    // Direct + residential both blocked; the unblocker (tried last, most capable) returns
    // a still-blocked-but-richer page. It should win as the best attempt over residential.
    const fetchHtml = vi.fn(async () => "<html>DataDome</html>"); // blocked direct + residential
    const unblockerFetch = vi.fn(
      async (_u: string) => "<html><body><h1>fuller</h1> please solve the captcha</body></html>",
    );
    const r = await fetchWithEscalation("https://fortress.com", {
      fetchHtml,
      residentialProxy: "http://resi:1",
      unblockerFetch,
    });
    expect(r.via).toBe("unblocker");
    expect(r.escalated).toBe(true);
    expect(r.blocked).toBe(true);
    expect(r.html).toContain("fuller"); // NOT the residential "DataDome" stub
    expect(fetchHtml).toHaveBeenCalledTimes(2); // direct + residential
    expect(unblockerFetch).toHaveBeenCalledTimes(1);
  });
});

describe("fetchWithEscalation — captcha rung", () => {
  const CAPTCHA = `<html><body>captcha <div class="h-captcha" data-sitekey="abc"></div></body></html>`;
  const CLEAN = "<html><h1>real</h1></html>";
  const JS_CHALLENGE = "<html><title>Just a moment...</title>checking your browser</html>";

  it("solves a detected captcha on the current IP before rotating residential", async () => {
    const fetchHtml = vi.fn(async (_u: string, _p?: string) => CAPTCHA); // direct blocked, captcha present
    const captchaFetch = vi.fn(async (_u: string) => CLEAN); // solve succeeds
    const r = await fetchWithEscalation("https://x.com", {
      fetchHtml,
      captchaFetch,
      residentialProxy: "http://resi",
    });
    expect(r).toEqual({ html: CLEAN, escalated: true, blocked: false, via: "captcha" });
    expect(captchaFetch).toHaveBeenCalledTimes(1);
    // Residential never tried — the captcha solve resolved it (only the direct fetch ran).
    expect(fetchHtml).toHaveBeenCalledTimes(1);
  });

  it("does NOT invoke the paid solver for a block with no captcha widget", async () => {
    const fetchHtml = vi.fn(async (_u: string, p?: string) => (p ? CLEAN : JS_CHALLENGE));
    const captchaFetch = vi.fn(async () => CLEAN);
    const r = await fetchWithEscalation("https://x.com", {
      fetchHtml,
      captchaFetch,
      residentialProxy: "http://resi",
    });
    expect(captchaFetch).not.toHaveBeenCalled();
    expect(r.via).toBe("residential");
    expect(r.blocked).toBe(false);
  });

  it("falls through to residential when the captcha solve stays blocked", async () => {
    const fetchHtml = vi.fn(async (_u: string, p?: string) => (p ? CLEAN : CAPTCHA));
    const captchaFetch = vi.fn(async () => CAPTCHA); // solve failed — still a captcha page
    const r = await fetchWithEscalation("https://x.com", {
      fetchHtml,
      captchaFetch,
      residentialProxy: "http://resi",
    });
    expect(captchaFetch).toHaveBeenCalledTimes(1);
    expect(r.via).toBe("residential");
    expect(r.blocked).toBe(false);
  });

  it("is unchanged when no captchaFetch is wired", async () => {
    const fetchHtml = vi.fn(async (_u: string, p?: string) => (p ? CLEAN : CAPTCHA));
    const r = await fetchWithEscalation("https://x.com", { fetchHtml, residentialProxy: "http://resi" });
    expect(r.via).toBe("residential");
  });
});
/**
 * The ladder only runs because a host just told us it is unhappy, so its rungs
 * are the requests that most need pacing. Before this, the throttle was awaited
 * once before the direct fetch and the up-to-four escalation requests went out
 * back to back as fast as the network allowed.
 */
describe("every request the ladder sends is paced", () => {
  const BLOCKED = "<html><title>Just a moment...</title><body>checking your browser</body></html>";
  const OK = "<html><h1>a real page with enough words to not look like a stub at all</h1></html>";

  it("waits before the direct fetch", async () => {
    const events: string[] = [];
    const throttle = { wait: async (u: string) => void events.push(`wait:${u}`) };

    const r = await fetchWithEscalation("https://slow.test/p", {
      throttle,
      fetchHtml: async (u) => {
        events.push(`fetch:${u}`);
        return OK;
      },
      env: {},
    });

    expect(r.via).toBe("direct");
    expect(events).toEqual(["wait:https://slow.test/p", "fetch:https://slow.test/p"]);
  });

  it("waits before every rung it actually runs", async () => {
    const waits: string[] = [];
    const throttle = { wait: async (u: string) => void waits.push(u) };

    const r = await fetchWithEscalation("https://slow.test/p", {
      throttle,
      fetchHtml: async (_u, proxy) => (proxy ? OK : BLOCKED),
      residentialProxy: "http://proxy.test:8080",
      env: {},
    });

    expect(r.via).toBe("residential");
    // direct, then residential
    expect(waits).toEqual(["https://slow.test/p", "https://slow.test/p"]);
  });

  it("paces the unblocker rung too", async () => {
    let waited = 0;
    const throttle = { wait: async () => void waited++ };

    await fetchWithEscalation("https://slow.test/p", {
      throttle,
      fetchHtml: async () => BLOCKED,
      unblockerFetch: async () => OK,
      env: {},
    });

    expect(waited).toBe(2); // direct, then unblocker
  });
});

/**
 * A failing rung used to be indistinguishable from an absent one: a wrong solver
 * key made every blocked page try, fail and fall through in silence.
 */
describe("a rung that throws is reported, not swallowed", () => {
  const BLOCKED = "<html><title>Just a moment...</title><body>checking your browser</body></html>";

  it("calls onRungError and still falls through", async () => {
    const seen: Array<[string, string]> = [];

    const r = await fetchWithEscalation("https://x.test/p", {
      fetchHtml: async () => BLOCKED,
      unblockerFetch: async () => {
        throw new Error("bad api key");
      },
      onRungError: (rung, err) => seen.push([rung, (err as Error).message]),
      env: {},
    });

    expect(seen).toEqual([["unblocker", "bad api key"]]);
    expect(r.blocked).toBe(true);
  });

  it("reports a direct navigation failure instead of discarding it", async () => {
    // A 30s direct-navigation timeout on Cloud Run left no trace: only the later
    // residential failure was logged, so the slow step was invisible.
    const seen: Array<[string, string]> = [];
    await fetchWithEscalation("https://x.test/p", {
      fetchHtml: async (_u, proxy) => {
        if (!proxy) throw new Error("page.goto: Timeout 30000ms exceeded");
        return "<html><h1>a real page with enough words to not look like a stub at all</h1></html>";
      },
      residentialProxy: "http://proxy.test:1",
      onRungError: (rung, err) => seen.push([rung, (err as Error).message]),
      env: {},
    });
    expect(seen).toContainEqual(["direct", "page.goto: Timeout 30000ms exceeded"]);
  });

  it("reports a throwing residential proxy and still reaches the unblocker", async () => {
    const seen: Array<[string, string]> = [];
    const OK = "<html><h1>a real page with enough words to not look like a stub at all</h1></html>";

    const r = await fetchWithEscalation("https://x.test/p", {
      fetchHtml: async (_u, proxy) => {
        if (proxy) throw new Error("proxy auth failed");
        return BLOCKED;
      },
      residentialProxy: "http://proxy.test:8080",
      unblockerFetch: async () => OK,
      onRungError: (rung, err) => seen.push([rung, (err as Error).message]),
      env: {},
    });

    expect(seen).toEqual([["residential", "proxy auth failed"]]);
    expect(r).toMatchObject({ html: OK, blocked: false, via: "unblocker" });
  });

  it("paces and reports a throwing residential proxy that is the last rung", async () => {
    const events: string[] = [];

    const r = await fetchWithEscalation("https://x.test/p", {
      throttle: { wait: async () => void events.push("wait") },
      fetchHtml: async (_u, proxy) => {
        if (!proxy) return BLOCKED;
        events.push("residential");
        throw new Error("proxy timeout");
      },
      residentialProxy: "http://proxy.test:8080",
      onRungError: (rung, err) => events.push(`${rung}: ${(err as Error).message}`),
      env: {},
    });

    // direct wait, residential wait, the failed residential request, its report
    expect(events).toEqual(["wait", "wait", "residential", "residential: proxy timeout"]);
    expect(r).toEqual({ html: BLOCKED, blocked: true, escalated: true, via: "direct" });
  });

  it("rethrows the residential error when no tier returns HTML", async () => {
    const proxyError = new Error("proxy refused");

    await expect(
      fetchWithEscalation("https://x.test/p", {
        fetchHtml: async (_u, proxy) => {
          throw proxy ? proxyError : new Error("direct timeout");
        },
        residentialProxy: "http://proxy.test:8080",
        onRungError: () => {},
        env: {},
      }),
    ).rejects.toBe(proxyError);
  });
});

describe("escalation skips the residential rung for bypassed hosts", () => {
  const BLOCKED = "<html><title>Just a moment...</title><body>checking your browser</body></html>";

  it("never retries a .gov host through the proxy the vendor refuses", async () => {
    // The vendor answers CONNECT for .gov with 403, so this rung cannot succeed; trying
    // costs ~20-30s and reports a failure that walks the breaker through the whole pool.
    // Typed params so the mock's call tuple has an index 1 to assert on.
    const fetchHtml = vi.fn(async (_url: string, _proxy?: string) => BLOCKED);
    const r = await fetchWithEscalation("https://www.sbir.gov/awards", {
      fetchHtml,
      residentialProxy: "http://resi:1",
    });

    // Only the direct attempt ran — no call carried a proxy argument.
    expect(fetchHtml.mock.calls.every((c) => c[1] === undefined)).toBe(true);
    expect(r.via).not.toBe("residential");
  });

  it("still uses the residential rung for an ordinary host", async () => {
    const fetchHtml = vi.fn(async (_u: string, proxy?: string) =>
      proxy ? "<html><body><h1>through the proxy</h1></body></html>" : BLOCKED,
    );
    const r = await fetchWithEscalation("https://example.com/x", {
      fetchHtml,
      residentialProxy: "http://resi:1",
    });

    expect(fetchHtml.mock.calls.some((c) => c[1] === "http://resi:1")).toBe(true);
    expect(r.via).toBe("residential");
    expect(r.blocked).toBe(false);
  });

  it("skips residential on Akamai Access Denied when an unblocker is configured (IProyal burn)", async () => {
    const denied = "<html><body>Access Denied</body></html>";
    // Typed params so the mock's call tuple has an index 1 to assert on.
    const fetchHtml = vi.fn(async (_url: string, _proxy?: string) => denied);
    const unblockerFetch = vi.fn(async () => "<html><body><h1>Company</h1><p>Welding equipment for every crew.</p></body></html>");
    const r = await fetchWithEscalation("https://www.lincolnelectric.com/en", {
      fetchHtml,
      residentialProxy: "http://resi:1",
      unblockerFetch,
    });

    expect(fetchHtml.mock.calls.every((c) => c[1] === undefined)).toBe(true);
    expect(unblockerFetch).toHaveBeenCalledTimes(1);
    expect(r).toEqual({
      html: expect.stringContaining("Welding equipment"),
      escalated: true,
      blocked: false,
      via: "unblocker",
    });
  });

  it("still uses residential for empty SPA shells even when an unblocker is armed", async () => {
    // Kennametal/SAIA-class: empty title + thin readable copy is looksBlocked, but
    // it is NOT Access Denied — IProyal is the tier that clears those soft walls.
    const shell =
      "<html><head><title></title></head><body><div id='root'>" +
      "<!--" +
      "x".repeat(6000) +
      "--></div></body></html>";
    const fetchHtml = vi.fn(async (_url: string, proxy?: string) =>
      proxy
        ? "<html><body><h1>SAIA Freight</h1><p>LTL Less Than Truckload across the network.</p></body></html>"
        : shell,
    );
    const unblockerFetch = vi.fn(async () => "<html><body><h1>via unlocker</h1></body></html>");
    const r = await fetchWithEscalation("https://www.saia.com/", {
      fetchHtml,
      residentialProxy: "http://resi:1",
      unblockerFetch,
    });

    expect(fetchHtml.mock.calls.some((c) => c[1] === "http://resi:1")).toBe(true);
    expect(unblockerFetch).not.toHaveBeenCalled();
    expect(r.via).toBe("residential");
    expect(r.blocked).toBe(false);
  });

  it("still tries residential on Access Denied when no unblocker is configured", async () => {
    const denied = "<html><body>Access Denied</body></html>";
    const fetchHtml = vi.fn(async (_url: string, proxy?: string) =>
      proxy ? "<html><body><h1>through the proxy</h1></body></html>" : denied,
    );
    const r = await fetchWithEscalation("https://www.lincolnelectric.com/en", {
      fetchHtml,
      residentialProxy: "http://resi:1",
    });

    expect(fetchHtml.mock.calls.some((c) => c[1] === "http://resi:1")).toBe(true);
    expect(r.via).toBe("residential");
    expect(r.blocked).toBe(false);
  });
});

describe("fetchWithEscalation page budget (#230 AC5)", () => {
  const blocked = "<html><title>Just a moment...</title><body>cf-chl</body></html>";
  const never = () => new Promise<never>(() => {});

  it("reads the per-page budget from env, defaulting under 60s", () => {
    expect(crawlBudgetMs({})).toBe(DEFAULT_CRAWL_BUDGET_MS);
    expect(DEFAULT_CRAWL_BUDGET_MS).toBeLessThan(60_000);
    expect(crawlBudgetMs({ HYPERCRAWL_CRAWL_BUDGET_MS: "20000" })).toBe(20_000);
    expect(crawlBudgetMs({ HYPERCRAWL_CRAWL_BUDGET_MS: "nope" })).toBe(DEFAULT_CRAWL_BUDGET_MS);
  });

  it("raises a short caller timeout to 45s and keeps a longer one", () => {
    expect(scrapeTimeoutMs(undefined)).toBeNull();
    expect(scrapeTimeoutMs(15_000)).toBe(MIN_URL_SCRAPE_TIMEOUT_MS);
    expect(scrapeTimeoutMs(MIN_URL_SCRAPE_TIMEOUT_MS)).toBe(MIN_URL_SCRAPE_TIMEOUT_MS);
    expect(scrapeTimeoutMs(120_000)).toBe(120_000);
    expect(scrapeTimeoutMs(MAX_URL_SCRAPE_TIMEOUT_MS + 1)).toBe(MAX_URL_SCRAPE_TIMEOUT_MS);
    expect(scrapeTimeoutMs(0)).toBe("invalid");
    expect(scrapeTimeoutMs(55_000.5)).toBe("invalid");
    expect(scrapeTimeoutMs("45000")).toBe("invalid");
  });

  it("answers with a TIMEOUT error naming the rungs when a hanging direct fetch eats the budget", async () => {
    const started = Date.now();
    const err = await fetchWithEscalation("https://slow.test", {
      fetchHtml: never,
      env: { HYPERCRAWL_RESIDENTIAL_PROXY: "http://resi:1" },
      unblockerFetch: vi.fn(async () => "<html><h1>never reached</h1></html>"),
      deadlineAt: started + 60,
      minRungMs: 20,
    }).catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(err).toBeInstanceOf(EscalationTimeoutError);
    const e = err as EscalationTimeoutError;
    expect(e.message).toMatch(/timeout/i);
    expect(e.tried).toEqual(["direct"]);
    expect(e.skipped).toEqual(["residential", "unblocker"]);
    expect(e.message).toContain("direct rung timeout");
  });

  it("returns the blocked best attempt and lists the skipped rungs when time runs out mid-ladder", async () => {
    const unblockerFetch = vi.fn(async () => "<html><h1>never reached</h1></html>");
    const fetchHtml = vi.fn(async (_u: string, proxy?: string) => (proxy ? never() : blocked));
    const r = await fetchWithEscalation("https://walled.test", {
      fetchHtml,
      env: { HYPERCRAWL_RESIDENTIAL_PROXY: "http://resi:1" },
      unblockerFetch,
      deadlineAt: Date.now() + 80,
      minRungMs: 20,
    });
    expect(r.blocked).toBe(true);
    expect(r.html).toBe(blocked);
    expect(r.skipped).toEqual(["unblocker"]);
    expect(unblockerFetch).not.toHaveBeenCalled();
  });

  it("does not ask the residential gate when there is no time to run the rung", async () => {
    let t = 0;
    const residentialGate = vi.fn(async () => true);
    const r = await fetchWithEscalation("https://walled.test", {
      fetchHtml: vi.fn(async () => {
        t = 99; // the direct fetch used almost the whole budget
        return blocked;
      }),
      env: { HYPERCRAWL_RESIDENTIAL_PROXY: "http://resi:1" },
      residentialGate,
      deadlineAt: 100,
      minRungMs: 10,
      now: () => t,
    });
    expect(residentialGate).not.toHaveBeenCalled();
    expect(r.skipped).toEqual(["residential"]);
  });

  it("hands each rung the time left so it can cap its own navigation", async () => {
    let t = 0;
    const seen: Array<[string | undefined, number | undefined]> = [];
    const unblockerFetch = vi.fn(async (_u: string, left?: number) => {
      seen.push(["unblocker", left]);
      return "<html><h1>Company</h1><p>Real body copy from the unblocker.</p></html>";
    });
    await fetchWithEscalation("https://walled.test", {
      fetchHtml: async (_u, proxy, left) => {
        seen.push([proxy, left]);
        t += 10_000;
        return blocked;
      },
      env: { HYPERCRAWL_RESIDENTIAL_PROXY: "http://resi:1" },
      unblockerFetch,
      deadlineAt: 50_000,
      now: () => t,
    });
    expect(seen).toEqual([[undefined, 50_000], ["http://resi:1", 40_000], ["unblocker", 30_000]]);
  });

  it("is unchanged when no deadline is set (no time argument, no skips)", async () => {
    const fetchHtml = vi.fn(async (_u: string, _p?: string, _t?: number) => blocked);
    const r = await fetchWithEscalation("https://walled.test", { fetchHtml, env: {} });
    expect(fetchHtml).toHaveBeenCalledWith("https://walled.test", undefined, undefined);
    expect(r.skipped).toBeUndefined();
  });
});

describe("fetchWithEscalation page class", () => {
  const loginWall = `<!doctype html><html><head><title>Sign in</title></head><body><main><h1>Sign in to your account</h1>
<form><input type="email"><input type="password"><button>Sign in</button></form></main></body></html>`;
  const BUNDLES = Array.from({ length: 4 }, (_, i) => `<script src="/s/chunk-${i}.js" defer></script>`).join("");
  const shell = `<html><head><title>App</title><meta property="og:title" content="App"></head><body><div id="root"></div>${BUNDLES}</body></html>`;

  it("an auth wall is returned from the direct fetch with its class and never escalates", async () => {
    const fetchHtml = vi.fn(async () => ({ html: loginWall, status: 401 }));
    const residential = vi.fn(async () => ({ html: "<h1>x</h1>", status: 200 }));
    const unblockerFetch = vi.fn(async () => ({ html: "<h1>x</h1>", status: 200 }));
    const r = await fetchWithEscalation("https://acme.example/r", {
      reportPageClass: true,
      fetchHtml: async (...a) => (a[1] ? residential() : fetchHtml()),
      residentialProxy: "http://proxy.invalid:1", unblockerFetch,
    });
    expect(r.pageClass).toBe("auth-wall");
    expect(r.escalated).toBe(false);
    expect(fetchHtml).toHaveBeenCalledTimes(1);
    expect(residential).not.toHaveBeenCalled();
    expect(unblockerFetch).not.toHaveBeenCalled();
  });

  it("a 401 auth wall that looksBlocked-by-status would escalate is still not escalated", async () => {
    const unblockerFetch = vi.fn(async () => ({ html: "<h1>x</h1>", status: 200 }));
    const r = await fetchWithEscalation("https://acme.example/r", {
      reportPageClass: true,
      fetchHtml: async () => ({ html: loginWall, status: 401 }), unblockerFetch,
    });
    expect(r.blocked).toBe(false);
    expect(unblockerFetch).not.toHaveBeenCalled();
  });

  it("a returned app shell is labelled app-shell instead of silently ok", async () => {
    const r = await fetchWithEscalation("https://x.test/app", {
      reportPageClass: true, fetchHtml: async () => ({ html: shell, status: 200 }) });
    expect(r.pageClass).toBe("app-shell");
    expect(r.blocked).toBe(false);
  });

  it("reports no pageClass unless asked (existing result shape is unchanged)", async () => {
    const r = await fetchWithEscalation("https://x.test/", { fetchHtml: async () => ({ html: "<h1>ok</h1>", status: 200 }) });
    expect("pageClass" in r).toBe(false);
  });

  it("a normal page is labelled content", async () => {
    const r = await fetchWithEscalation("https://x.test/", {
      reportPageClass: true,
      fetchHtml: async () => ({ html: `<main><h1>Hi</h1>${"<p>Plenty of readable text in this paragraph for the reader.</p>".repeat(6)}</main>`, status: 200 }),
    });
    expect(r.pageClass).toBe("content");
  });

  it("a short sign-in gate that the thin-stub heuristic would block does not burn the ladder", async () => {
    const gate = `<html><head><title>Reports</title></head><body><div><p>Please sign in to view reports.</p><a href="/auth">Sign in</a></div></body></html>`;
    expect(looksBlocked(gate, 200)).toBe(true); // today: escalated like a bot block
    const unblockerFetch = vi.fn(async () => ({ html: "<h1>x</h1>", status: 200 }));
    const r = await fetchWithEscalation("https://acme.example/reports", {
      reportPageClass: true,
      fetchHtml: async () => ({ html: gate, status: 200 }), unblockerFetch, residentialProxy: "http://proxy.invalid:1",
    });
    expect(r.pageClass).toBe("auth-wall");
    expect(r.escalated).toBe(false);
    expect(r.blocked).toBe(false);
    expect(unblockerFetch).not.toHaveBeenCalled();
  });

  it("a bare app shell (no publisher metadata) still goes up the ladder as before", async () => {
    const bare = `<html><head></head><body><div id="root"></div>${BUNDLES}</body></html>`;
    const unblockerFetch = vi.fn(async () => ({ html: `<main><h1>Hi</h1>${"<p>Plenty of readable text in this paragraph for the reader.</p>".repeat(6)}</main>`, status: 200 }));
    const r = await fetchWithEscalation("https://x.test/app", {
      reportPageClass: true, fetchHtml: async () => ({ html: bare, status: 200 }), unblockerFetch });
    expect(unblockerFetch).toHaveBeenCalledTimes(1);
    expect(r.pageClass).toBe("content");
  });
});


describe("page budget when the caller sets none (F2)", () => {
  it("defaults to 30s and reads HYPERCRAWL_PAGE_BUDGET_MS", () => {
    expect(DEFAULT_PAGE_BUDGET_MS).toBe(30_000);
    expect(pageBudgetMs({})).toBe(30_000);
    expect(pageBudgetMs({ HYPERCRAWL_PAGE_BUDGET_MS: "12000" })).toBe(12_000);
    expect(pageBudgetMs({ HYPERCRAWL_PAGE_BUDGET_MS: "junk" })).toBe(30_000);
  });

  it("0 turns the default page clock off", () => {
    expect(pageBudgetMs({ HYPERCRAWL_PAGE_BUDGET_MS: "0" })).toBeNull();
  });
});

describe("a dead host ends the ladder at once (F2)", () => {
  it("recognises DNS failures and refused connections, not timeouts or blocks", () => {
    expect(isDeadHostError(new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at https://gone.test/"))).toBe(true);
    expect(isDeadHostError(new Error("getaddrinfo ENOTFOUND gone.test"))).toBe(true);
    expect(isDeadHostError(new Error("connect ECONNREFUSED 127.0.0.1:9"))).toBe(true);
    expect(isDeadHostError(new Error("page.goto: net::ERR_CONNECTION_REFUSED at https://x.test/"))).toBe(true);
    expect(isDeadHostError(new Error("page.goto: Timeout 30000ms exceeded."))).toBe(false);
    expect(isDeadHostError(new Error("net::ERR_PROXY_CONNECTION_FAILED"))).toBe(false);
    expect(isDeadHostError("nothing")).toBe(false);
  });

  it("does not try residential or the unblocker after the direct fetch hit a dead host", async () => {
    const fetchHtml = vi.fn(async (_u: string, _p?: string): Promise<string> => {
      throw new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at https://gone.test/");
    });
    const unblockerFetch = vi.fn(async () => "<html><h1>never</h1></html>");
    await expect(
      fetchWithEscalation("https://gone.test", { fetchHtml, residentialProxy: "http://resi:1", unblockerFetch }),
    ).rejects.toThrow(/ERR_NAME_NOT_RESOLVED/);
    expect(fetchHtml).toHaveBeenCalledTimes(1);
    expect(unblockerFetch).not.toHaveBeenCalled();
  });

  it("still escalates after an ordinary navigation timeout", async () => {
    const timeout = new Error("page.goto: Timeout 30000ms exceeded.");
    const fetchHtml = vi
      .fn<(u: string, p?: string) => Promise<string>>()
      .mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce("<html><body><h1>real content</h1></body></html>");
    const r = await fetchWithEscalation("https://slow.test", { fetchHtml, residentialProxy: "http://resi:1" });
    expect(r.via).toBe("residential");
  });
});

describe("politeness waits do not spend the page budget (F2)", () => {
  it("a throttle wait longer than the budget does not time the page out", async () => {
    const started = Date.now();
    const throttle = { wait: vi.fn(() => new Promise<void>((r) => setTimeout(r, 200))) };
    const fetchHtml = vi.fn(async () => "<html><body><h1>ok</h1></body></html>");
    const r = await fetchWithEscalation("https://slow-crawl-delay.test", {
      fetchHtml,
      throttle,
      deadlineAt: started + 120,
      minRungMs: 20,
    });
    expect(r.html).toContain("ok");
    expect(r.via).toBe("direct");
  });

  it("the budget still bounds the fetch itself after the wait", async () => {
    const started = Date.now();
    const throttle = { wait: vi.fn(() => new Promise<void>((r) => setTimeout(r, 100))) };
    const err = await fetchWithEscalation("https://hang.test", {
      fetchHtml: () => new Promise<never>(() => {}),
      throttle,
      deadlineAt: started + 150,
      minRungMs: 20,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EscalationTimeoutError);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
