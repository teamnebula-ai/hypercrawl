import { describe, it, expect, vi, beforeEach } from "vitest";
import { withDrivablePage } from "@hypercrawl/core";
import {
  buildAccountBrowserCapture,
  buildAccountBrowserCaptureAll,
  buildAccountBrowserRenderHtml,
} from "./account-capture.js";
import { buildBrowserCaptureAll } from "./browser-capture.js";

// The browser is the outside world; the pool, session and capture code stay real.
vi.mock("@hypercrawl/core", async (original) => ({
  ...(await original<typeof import("@hypercrawl/core")>()),
  withDrivablePage: vi.fn(),
}));

const PROXY_REFUSED = "net::ERR_TUNNEL_CONNECTION_FAILED at https://x.com/ada";

function pool(health: "healthy" | "cooling" = "healthy") {
  const markHealth = vi.fn(async () => {});
  const account = {
    id: "acct-1", platform: "x", label: "one", health, banCount: 0, lastUsedAt: 0, cooldownUntil: 0,
    proxyUrl: "http://u:p@exit.example:1",
  };
  return {
    markHealth,
    opts: {
      env: {},
      tenantId: "t1",
      now: () => 1_000_000,
      store: { listMeta: async () => [account], getState: async () => ({ cookies: [] }), markHealth },
    } as never,
  };
}

function pageFailingWith(message: string) {
  const page = {
    on: () => {},
    goto: async () => { throw new Error(message); },
    content: async () => "<html>chrome error page</html>",
    mouse: { wheel: async () => {} },
  };
  vi.mocked(withDrivablePage).mockResolvedValue({ page, close: async () => {} } as never);
}

beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));

describe("a proxy outage is not the account's fault", () => {
  it("leaves the account's health alone when the proxy refuses a capture", async () => {
    pageFailingWith(PROXY_REFUSED);
    const { opts, markHealth } = pool();
    await buildAccountBrowserCapture(opts)("https://x.com/ada", "UserTweets");
    expect(markHealth).not.toHaveBeenCalled();
  });

  it("does not ban an account that is cooling down when the proxy refuses again", async () => {
    pageFailingWith(PROXY_REFUSED);
    const { opts, markHealth } = pool("cooling");
    await buildAccountBrowserCaptureAll(opts)("https://x.com/ada", "UserTweets", 1);
    expect(markHealth).not.toHaveBeenCalled();
  });

  it("gives up at once instead of polling a page that never loaded", async () => {
    pageFailingWith(PROXY_REFUSED);
    const { opts } = pool();
    const started = Date.now();
    await buildAccountBrowserCaptureAll(opts)("https://x.com/ada", "UserTweets", 1);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("does not pass Chrome's error page off as the rendered page", async () => {
    pageFailingWith(PROXY_REFUSED);
    const { opts, markHealth } = pool();
    expect(await buildAccountBrowserRenderHtml(opts)("https://x.com/ada")).toBeNull();
    expect(markHealth).not.toHaveBeenCalled();
  });

  it("says so in the logs", async () => {
    pageFailingWith(PROXY_REFUSED);
    await buildAccountBrowserCapture(pool().opts)("https://x.com/ada", "UserTweets");
    expect(vi.mocked(console.warn).mock.calls.flat().join(" ")).toMatch(/proxy refused/i);
  });

  it("still cools the account when the read fails for another reason", async () => {
    vi.useFakeTimers();
    pageFailingWith("net::ERR_TIMED_OUT");
    const { opts, markHealth } = pool();
    const read = buildAccountBrowserCapture(opts)("https://x.com/ada", "UserTweets");
    await vi.runAllTimersAsync();
    await read;
    vi.useRealTimers();
    expect(markHealth).toHaveBeenCalledWith("t1", "acct-1", expect.objectContaining({ health: "cooling" }));
  });
});

describe("a proxy that rejects its login", () => {
  it("counts as a proxy problem, not the account's", async () => {
    const page = {
      on: () => {},
      goto: async () => ({ status: () => 407 }),
      content: async () => "<html></html>",
      mouse: { wheel: async () => {} },
    };
    vi.mocked(withDrivablePage).mockResolvedValue({ page, close: async () => {} } as never);
    const { opts, markHealth } = pool();
    await buildAccountBrowserCaptureAll(opts)("https://x.com/ada", "UserTweets", 1);
    expect(markHealth).not.toHaveBeenCalled();
  });
});

describe("logged-out captures on a dead proxy", () => {
  it("give up at once too", async () => {
    pageFailingWith(PROXY_REFUSED);
    const started = Date.now();
    const capture = buildBrowserCaptureAll({ HYPERCRAWL_NATIVE_PROXY: "http://u:p@exit.example:1" })!;
    await capture("https://www.tiktok.com/@ada", "item_list", 1);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
