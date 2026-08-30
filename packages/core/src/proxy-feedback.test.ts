import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Browser } from "playwright";
import { fetchRenderedHtml } from "./browser.js";
import { __resetEnvProxyPool } from "./proxy.js";

// A fake Browser whose every fetch returns `html`. newContext records the proxy it was
// seeded with (per call) so we can assert how the rotation pool evolves across fetches.
function fakeBrowser(html: string): { browser: Browser; proxies: (unknown | undefined)[] } {
  const proxies: (unknown | undefined)[] = [];
  const newContext = vi.fn(async (opts?: { proxy?: unknown }) => {
    proxies.push(opts?.proxy);
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      content: vi.fn().mockResolvedValue(html),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
    };
    return {
      newPage: vi.fn().mockResolvedValue(page),
      addInitScript: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
  });
  const browser = { newContext, newPage: vi.fn(), close: vi.fn() } as unknown as Browser;
  return { browser, proxies };
}

describe("withContextPage proxy feedback loop", () => {
  const saved = process.env.HYPERCRAWL_PROXIES;
  beforeEach(() => {
    __resetEnvProxyPool();
    process.env.HYPERCRAWL_PROXIES = "http://a:1";
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.HYPERCRAWL_PROXIES;
    else process.env.HYPERCRAWL_PROXIES = saved;
    __resetEnvProxyPool();
  });

  it("trips a rotating proxy out of the pool after repeated blocked captures", async () => {
    // "access denied" is a block marker → every capture looksBlocked → reported failure.
    const { browser, proxies } = fakeBrowser("<html>access denied</html>");

    // Three blocked fetches reach the default failure threshold for "http://a:1".
    for (let i = 0; i < 3; i++) {
      await fetchRenderedHtml("https://example.com", { browser, solveChallenge: false });
    }
    expect(proxies.slice(0, 3)).toEqual([
      { server: "http://a:1" },
      { server: "http://a:1" },
      { server: "http://a:1" },
    ]);

    // The breaker has now tripped: the 4th fetch resolves NO proxy from the pool.
    await fetchRenderedHtml("https://example.com", { browser, solveChallenge: false });
    expect(proxies[3]).toBeUndefined();
  });

  it("keeps a healthy proxy in rotation when captures succeed", async () => {
    const { browser, proxies } = fakeBrowser("<html><h1>real page</h1></html>");

    for (let i = 0; i < 5; i++) {
      await fetchRenderedHtml("https://example.com", { browser, solveChallenge: false });
    }
    // Success never trips the breaker — the proxy is seeded on every fetch.
    expect(proxies).toEqual([
      { server: "http://a:1" },
      { server: "http://a:1" },
      { server: "http://a:1" },
      { server: "http://a:1" },
      { server: "http://a:1" },
    ]);
  });

  it("reports a navigation error as a proxy failure", async () => {
    const proxies: (unknown | undefined)[] = [];
    const newContext = vi.fn(async (opts?: { proxy?: unknown }) => {
      proxies.push(opts?.proxy);
      const page = {
        goto: vi.fn().mockRejectedValue(new Error("net::ERR_PROXY_CONNECTION_FAILED")),
        content: vi.fn().mockResolvedValue(""),
        waitForTimeout: vi.fn().mockResolvedValue(undefined),
      };
      return {
        newPage: vi.fn().mockResolvedValue(page),
        addInitScript: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
      };
    });
    const browser = { newContext, newPage: vi.fn(), close: vi.fn() } as unknown as Browser;

    // Three failing navigations trip the proxy (the fetch itself rejects each time).
    for (let i = 0; i < 3; i++) {
      await expect(
        fetchRenderedHtml("https://example.com", { browser, solveChallenge: false }),
      ).rejects.toThrow(/ERR_PROXY_CONNECTION_FAILED/);
    }
    // 4th fetch: the breaker has tripped, so no proxy is resolved.
    await expect(
      fetchRenderedHtml("https://example.com", { browser, solveChallenge: false }),
    ).rejects.toThrow();
    expect(proxies[3]).toBeUndefined();
  });

  it("closes a context acquired after the caller already aborted", async () => {
    const controller = new AbortController();
    const close = vi.fn().mockResolvedValue(undefined);
    let releaseContext!: () => void;
    const contextReady = new Promise<void>((resolve) => { releaseContext = resolve; });
    const context = {
      newPage: vi.fn().mockResolvedValue({
        goto: vi.fn().mockResolvedValue(undefined),
        content: vi.fn().mockResolvedValue("<html>late</html>"),
        waitForTimeout: vi.fn().mockResolvedValue(undefined),
      }),
      addInitScript: vi.fn().mockResolvedValue(undefined),
      close,
    };
    const browser = {
      newContext: vi.fn(async () => {
        await contextReady;
        return context;
      }),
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
    expect(context.newPage).not.toHaveBeenCalled();
  });

  it("does not penalize a healthy proxy when the caller aborts", async () => {
    for (let i = 0; i < 3; i += 1) {
      const controller = new AbortController();
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      const page = {
        goto: vi.fn(async () => {
          markStarted();
          await new Promise<never>((_resolve, reject) => {
            controller.signal.addEventListener(
              "abort",
              () => reject(controller.signal.reason),
              { once: true },
            );
          });
        }),
        content: vi.fn().mockResolvedValue(""),
        waitForTimeout: vi.fn().mockResolvedValue(undefined),
      };
      const browser = {
        newContext: vi.fn().mockResolvedValue({
          newPage: vi.fn().mockResolvedValue(page),
          addInitScript: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
        }),
        newPage: vi.fn(),
        close: vi.fn(),
      } as unknown as Browser;
      const pending = fetchRenderedHtml("https://example.com", {
        browser,
        solveChallenge: false,
        signal: controller.signal,
      });
      await started;
      controller.abort(new Error("caller stopped"));
      await expect(pending).rejects.toThrow("caller stopped");
    }

    const { browser, proxies } = fakeBrowser("<html><h1>still healthy</h1></html>");
    await fetchRenderedHtml("https://example.com", { browser, solveChallenge: false });
    expect(proxies).toEqual([{ server: "http://a:1" }]);
  });
});
