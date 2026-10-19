import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Browser } from "playwright";
import { fetchRenderedHtml } from "./browser.js";
import { __resetEnvProxyPool, DEFAULT_PROXY_BYPASS } from "./proxy.js";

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
      { server: "http://a:1", bypass: DEFAULT_PROXY_BYPASS },
      { server: "http://a:1", bypass: DEFAULT_PROXY_BYPASS },
      { server: "http://a:1", bypass: DEFAULT_PROXY_BYPASS },
    ]);

    // Exhaustion must stop before a browser context can expose the host IP.
    await expect(fetchRenderedHtml("https://example.com", { browser, solveChallenge: false }))
      .rejects.toThrow("No healthy proxy available");
    expect(proxies).toHaveLength(3);
  });

  it("keeps a healthy proxy in rotation when captures succeed", async () => {
    const { browser, proxies } = fakeBrowser("<html><h1>real page</h1></html>");

    for (let i = 0; i < 5; i++) {
      await fetchRenderedHtml("https://example.com", { browser, solveChallenge: false });
    }
    // Success never trips the breaker — the proxy is seeded on every fetch.
    expect(proxies).toEqual([
      { server: "http://a:1", bypass: DEFAULT_PROXY_BYPASS },
      { server: "http://a:1", bypass: DEFAULT_PROXY_BYPASS },
      { server: "http://a:1", bypass: DEFAULT_PROXY_BYPASS },
      { server: "http://a:1", bypass: DEFAULT_PROXY_BYPASS },
      { server: "http://a:1", bypass: DEFAULT_PROXY_BYPASS },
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
    // 4th fetch: stop before opening another browser context.
    await expect(
      fetchRenderedHtml("https://example.com", { browser, solveChallenge: false }),
    ).rejects.toThrow("No healthy proxy available");
    expect(proxies).toHaveLength(3);
  });
  it("does not penalize a proxy when navigation is cancelled", async () => {
    const controller = new AbortController();
    let started!: () => void;
    const page = {
      goto: vi.fn(async () => {
        started();
        await new Promise<never>((_resolve, reject) => {
          controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
        });
      }),
      content: vi.fn(),
      waitForTimeout: vi.fn(),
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
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const pending = fetchRenderedHtml("https://example.com", {
      browser,
      solveChallenge: false,
      signal: controller.signal,
    });
    await startedPromise;
    controller.abort(new Error("caller stopped"));
    await expect(pending).rejects.toThrow("caller stopped");

    const { browser: healthy, proxies } = fakeBrowser("<html>still healthy</html>");
    await fetchRenderedHtml("https://example.com", { browser: healthy, solveChallenge: false });
    expect(proxies).toHaveLength(1);
  });

});
