import { DEFAULT_PROXY_BYPASS } from "./proxy.js";
import { describe, it, expect, afterEach, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { fetchRenderedHtml, fetchRenderedDocument, runActions, collectPages, withDrivablePage, type ActionablePage } from "./browser.js";

afterEach(() => vi.unstubAllEnvs());

/**
 * One HTML document on 127.0.0.1. The private-network hatch lifts loopback checks
 * and never lifts the scheme check, so these fixtures are http rather than file:.
 */
async function serveHtml(body: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    if ((req.url ?? "/").split("?")[0] === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe("fetchRenderedHtml", () => {
  it("returns the rendered HTML of a page (incl. JS-set content)", async () => {
    vi.stubEnv("HYPERCRAWL_ALLOW_PRIVATE_NETWORK", "1");
    const fixture = await serveHtml(
      `<html><body><div id="x">orig</div><script>document.getElementById('x').textContent='rendered'</script></body></html>`,
    );
    try {
      const html = await fetchRenderedHtml(fixture.url, { solveChallenge: false });
      expect(html).toContain("rendered");
    } finally {
      await fixture.close();
    }
  }, 30000);

  it("masks navigator.webdriver via the stealth layer (real browser)", async () => {
    // Headless Chromium reports navigator.webdriver === true; the stealth init script
    // must make it undefined so bot detectors don't fingerprint the headless flag.
    vi.stubEnv("HYPERCRAWL_ALLOW_PRIVATE_NETWORK", "1");
    const fixture = await serveHtml(
      `<html><body><div id="wd"></div><script>document.getElementById('wd').textContent='wd='+String(navigator.webdriver)</script></body></html>`,
    );
    try {
      const on = await fetchRenderedHtml(fixture.url, { solveChallenge: false });
      expect(on).toContain("wd=undefined");
      // With stealth explicitly off, the headless flag is visible again.
      const off = await fetchRenderedHtml(fixture.url, { stealth: false, solveChallenge: false });
      expect(off).toContain("wd=true");
    } finally {
      await fixture.close();
    }
  }, 30000);

  it("routes through newContext seeded with storageState when provided", async () => {
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      content: vi.fn().mockResolvedValue("<html>authed</html>"),
    };
    const context = {
      newPage: vi.fn().mockResolvedValue(page),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const browser = {
      newContext: vi.fn().mockResolvedValue(context),
      newPage: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Browser;

    const storageState = { cookies: [{ name: "sid" }], origins: [] };
    const html = await fetchRenderedHtml("https://example.com", {
      storageState,
      browser,
      solveChallenge: false,
    });

    expect(html).toBe("<html>authed</html>");
    expect((browser.newContext as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      expect.objectContaining({ storageState, userAgent: expect.any(String) }),
    );
    expect((context.newPage as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect((browser.newPage as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect((context.close as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });

  it("routes the context through an explicit proxy (server + credentials split out)", async () => {
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      content: vi.fn().mockResolvedValue("<html>via-proxy</html>"),
    };
    const context = { newPage: vi.fn().mockResolvedValue(page), close: vi.fn().mockResolvedValue(undefined) };
    const browser = {
      newContext: vi.fn().mockResolvedValue(context),
      newPage: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Browser;

    const html = await fetchRenderedHtml("https://example.com", {
      proxy: "http://resi:p%40ss@gw.residential.io:8080",
      browser,
      solveChallenge: false,
    });

    expect(html).toBe("<html>via-proxy</html>");
    expect((browser.newContext as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: {
          server: "http://gw.residential.io:8080",
          username: "resi",
          password: "p@ss",
          // .gov/.mil route direct: the vendor answers CONNECT for them with 403.
          bypass: DEFAULT_PROXY_BYPASS,
        },
      }),
    );
  });

  it("adds no proxy to the context when none is configured", async () => {
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      content: vi.fn().mockResolvedValue("<html>ok</html>"),
    };
    const context = { newPage: vi.fn().mockResolvedValue(page), close: vi.fn().mockResolvedValue(undefined) };
    const browser = {
      newContext: vi.fn().mockResolvedValue(context),
      newPage: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Browser;

    await fetchRenderedHtml("https://example.com", { browser, solveChallenge: false });
    const passed = (browser.newContext as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(passed).not.toHaveProperty("proxy");
  });

  it("returns the final URL with the rendered document", async () => {
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      content: vi.fn().mockResolvedValue("<html>final</html>"),
      url: vi.fn().mockReturnValue("https://example.com/final"),
    };
    const context = { newPage: vi.fn().mockResolvedValue(page), close: vi.fn().mockResolvedValue(undefined) };
    const browser = { newContext: vi.fn().mockResolvedValue(context), newPage: vi.fn(), close: vi.fn() } as unknown as Browser;
    await expect(fetchRenderedDocument("https://example.com/start", { browser, solveChallenge: false })).resolves.toEqual({
      html: "<html>final</html>", finalUrl: "https://example.com/final",
    });
  });

  it("does not open a browser for an already-aborted request", async () => {
    const controller = new AbortController();
    controller.abort(new Error("caller stopped"));
    const browser = {
      newContext: vi.fn(),
      newPage: vi.fn(),
      close: vi.fn(),
    } as unknown as Browser;

    await expect(fetchRenderedHtml("https://example.com", {
      browser,
      solveChallenge: false,
      signal: controller.signal,
    })).rejects.toThrow("caller stopped");
    expect((browser.newContext as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("closes a context acquired after cancellation while it was opening", async () => {
    const controller = new AbortController();
    let releaseContext!: () => void;
    const contextReady = new Promise<void>((resolve) => { releaseContext = resolve; });
    const close = vi.fn().mockResolvedValue(undefined);
    const context = {
      newPage: vi.fn(),
      close,
    };
    const browser = {
      newContext: vi.fn(async () => { await contextReady; return context; }),
      newPage: vi.fn(),
      close: vi.fn(),
    } as unknown as Browser;
    const pending = fetchRenderedHtml("https://example.com", {
      browser,
      solveChallenge: false,
      signal: controller.signal,
    });
    controller.abort(new Error("caller stopped"));
    releaseContext();

    await expect(pending).rejects.toThrow("caller stopped");
    expect(close).toHaveBeenCalled();
    expect((context.newPage as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("sends a realistic (non-headless) User-Agent by default", async () => {
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      content: vi.fn().mockResolvedValue("<html>ok</html>"),
    };
    const context = { newPage: vi.fn().mockResolvedValue(page), close: vi.fn().mockResolvedValue(undefined) };
    const browser = {
      newContext: vi.fn().mockResolvedValue(context),
      newPage: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Browser;

    await fetchRenderedHtml("https://example.com", { browser, solveChallenge: false });

    const opts = (browser.newContext as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(opts.userAgent).toMatch(/Chrome\/\d/);
    expect(opts.userAgent).not.toMatch(/Headless/i);
    expect(opts.storageState).toBeUndefined();
  });
});

describe("runActions", () => {
  it("runs click/fill/wait steps in order with the right args", async () => {
    const calls: string[] = [];
    const page = {
      click: vi.fn(async (s: string) => { calls.push(`click:${s}`); }),
      fill: vi.fn(async (s: string, v: string) => { calls.push(`fill:${s}=${v}`); }),
      waitForSelector: vi.fn(async (s: string) => { calls.push(`waitSel:${s}`); }),
      waitForTimeout: vi.fn(async (ms: number) => { calls.push(`waitMs:${ms}`); }),
    } satisfies ActionablePage;

    await runActions(page, [
      { type: "fill", selector: "#q", value: "data" },
      { type: "click", selector: "button:has-text('Search')" },
      { type: "waitForTimeout", ms: 500 },
      { type: "waitForSelector", selector: "a[href*='AUC']" },
    ]);

    expect(calls).toEqual([
      "fill:#q=data",
      "click:button:has-text('Search')",
      "waitMs:500",
      "waitSel:a[href*='AUC']",
    ]);
  });

  it("propagates a step failure (fail-fast, no swallow)", async () => {
    const page = {
      click: vi.fn(async () => { throw new Error("element not found"); }),
      fill: vi.fn(),
      waitForSelector: vi.fn(),
      waitForTimeout: vi.fn(),
    } as unknown as ActionablePage;
    await expect(runActions(page, [{ type: "click", selector: "#nope" }])).rejects.toThrow(/element not found/);
  });
});

describe("withDrivablePage", () => {
  it("opens a realistic context + page and returns { page, close } WITHOUT auto-closing", async () => {
    const page = { close: vi.fn() };
    const context = {
      newPage: vi.fn().mockResolvedValue(page),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const browser = {
      newContext: vi.fn().mockResolvedValue(context),
      newPage: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Browser;

    const storageState = { cookies: [{ name: "sid" }], origins: [] };
    const { page: returnedPage, close } = await withDrivablePage({ browser, storageState });

    // realistic UA + storageState merged into the context options
    const opts = (browser.newContext as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(opts.userAgent).toMatch(/Chrome\/\d/);
    expect(opts.userAgent).not.toMatch(/Headless/i);
    expect(opts.viewport).toEqual({ width: 1366, height: 900 });
    expect(opts.extraHTTPHeaders).toEqual({ "Accept-Language": "en-US,en;q=0.9" });
    expect(opts.storageState).toBe(storageState);

    // returns the live page, did NOT auto-close it
    expect(returnedPage).toBe(page);
    expect((context.close as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();

    // close() tears down the context (caller-owned lifecycle)
    await close();
    expect((context.close as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });

  it("omits storageState when not provided", async () => {
    const page = { close: vi.fn() };
    const context = { newPage: vi.fn().mockResolvedValue(page), close: vi.fn().mockResolvedValue(undefined) };
    const browser = {
      newContext: vi.fn().mockResolvedValue(context),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Browser;

    await withDrivablePage({ browser });
    const opts = (browser.newContext as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(opts.storageState).toBeUndefined();
  });

  const makePersistentContext = () => {
    const page = { close: vi.fn() };
    const context = {
      addInitScript: vi.fn().mockResolvedValue(undefined),
      addCookies: vi.fn().mockResolvedValue(undefined),
      pages: vi.fn().mockReturnValue([page]),
      newPage: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    };
    return { page, context };
  };

  it("launches a persistent context for userDataDir, reusing its pre-opened page", async () => {
    const { page, context } = makePersistentContext();
    const launch = vi
      .spyOn(chromium, "launchPersistentContext")
      .mockResolvedValue(context as unknown as Awaited<ReturnType<typeof chromium.launchPersistentContext>>);
    try {
      const { page: returnedPage, close } = await withDrivablePage({
        userDataDir: "/tmp/hc-profile",
        executablePath: "/opt/comet/comet",
      });

      expect(launch).toHaveBeenCalledWith(
        "/tmp/hc-profile",
        expect.objectContaining({
          headless: true,
          executablePath: "/opt/comet/comet",
          userAgent: expect.stringMatching(/Chrome\/\d/),
          viewport: { width: 1366, height: 900 },
        }),
      );
      // Reuses the context's pre-opened page instead of orphaning a blank tab.
      expect(returnedPage).toBe(page);
      expect(context.newPage).not.toHaveBeenCalled();
      expect(context.close).not.toHaveBeenCalled();

      await close();
      expect(context.close).toHaveBeenCalledTimes(1);
    } finally {
      launch.mockRestore();
    }
  });

  it("seeds the persistent profile's cookies from storageState (once, then the profile owns them)", async () => {
    const { context } = makePersistentContext();
    const launch = vi
      .spyOn(chromium, "launchPersistentContext")
      .mockResolvedValue(context as unknown as Awaited<ReturnType<typeof chromium.launchPersistentContext>>);
    try {
      const cookies = [{ name: "session_id", value: "tok", domain: ".example.test", path: "/" }];
      await withDrivablePage({ userDataDir: "/tmp/hc-profile", storageState: { cookies, origins: [] } });
      expect(context.addCookies).toHaveBeenCalledWith(cookies);

      context.addCookies.mockClear();
      await withDrivablePage({ userDataDir: "/tmp/hc-profile" });
      expect(context.addCookies).not.toHaveBeenCalled();
    } finally {
      launch.mockRestore();
    }
  });
});

describe("collectPages", () => {
  it("advances while hasNext is true, capturing each page, stopping when exhausted", async () => {
    let n = 0;
    const capture = vi.fn(async () => `page${n}`);
    const hasNext = vi.fn(async () => n < 2); // pages 0,1,2 then no more
    const advance = vi.fn(async () => { n += 1; });
    const pages = await collectPages(capture, hasNext, advance, 10);
    expect(pages).toEqual(["page0", "page1", "page2"]);
    expect(advance).toHaveBeenCalledTimes(2);
  });

  it("respects maxPages and never advances past the cap", async () => {
    const capture = vi.fn(async () => "p");
    const hasNext = vi.fn(async () => true); // always more
    const advance = vi.fn(async () => {});
    const pages = await collectPages(capture, hasNext, advance, 3);
    expect(pages).toHaveLength(3);
    expect(advance).toHaveBeenCalledTimes(2); // capture,advance,capture,advance,capture
  });
});
