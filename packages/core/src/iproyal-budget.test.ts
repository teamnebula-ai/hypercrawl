import { describe, expect, it, vi } from "vitest";
import {
  createIpRoyalBudget,
  isIpRoyalProxy,
  admitIpRoyalProxy,
  runWithIpRoyalJob,
  requiresIpRoyalProxy,
  mayRouteAroundIpRoyal,
} from "./iproyal-budget.js";
import { withDrivablePage, fetchRenderedHtml } from "./browser.js";
import { __resetEnvProxyPool } from "./proxy.js";

const proxy = "http://user:password@geo.iproyal.com:12321";

describe("IPRoyal required hosts", () => {
  it("keeps Instagram, X, Reddit, and LinkedIn on the metered exit", () => {
    expect(requiresIpRoyalProxy("https://www.instagram.com/ada/")).toBe(true);
    expect(requiresIpRoyalProxy("https://x.com/ada")).toBe(true);
    expect(requiresIpRoyalProxy("https://twitter.com/ada")).toBe(true);
    expect(requiresIpRoyalProxy("https://www.reddit.com/r/test")).toBe(true);
    expect(requiresIpRoyalProxy("https://www.linkedin.com/in/ada")).toBe(true);
    expect(requiresIpRoyalProxy("https://example.com/")).toBe(false);
    expect(requiresIpRoyalProxy("https://instagram.com.evil.test/")).toBe(false);
  });

  it("never routes around a pinned exit, and keeps social hosts on IPRoyal", () => {
    expect(mayRouteAroundIpRoyal({ explicitProxy: proxy })).toBe(false);
    expect(mayRouteAroundIpRoyal({ url: "https://www.instagram.com/ada/" })).toBe(false);
    expect(mayRouteAroundIpRoyal({ url: "https://example.com/" })).toBe(true);
    expect(mayRouteAroundIpRoyal({})).toBe(true);
  });
});

describe("IPRoyal admission", () => {
  it("detects the IPRoyal gateway without matching credentials or lookalike hosts", () => {
    expect(isIpRoyalProxy(proxy)).toBe(true);
    expect(isIpRoyalProxy("http://geo.iproyal.com.attacker.test:12321")).toBe(false);
    expect(isIpRoyalProxy("http://iproyal.com@example.test")).toBe(false);
  });

  it("pauses before opening a new pinned browser, while a direct browser can still open", async () => {
    vi.stubEnv("HYPERCRAWL_IPROYAL_PAUSED", "1");
    const newContext = vi.fn().mockRejectedValue(new Error("fixture context"));
    const browser = { newContext } as never;
    try {
      await expect(withDrivablePage({ proxy, browser })).rejects.toThrow(/IPRoyal.*paused/);
      expect(newContext).not.toHaveBeenCalled();
      await expect(withDrivablePage({ proxy: "", browser })).rejects.toThrow("fixture context");
      expect(newContext).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("routes an ordinary host around a paused IPRoyal env proxy", async () => {
    vi.stubEnv("HYPERCRAWL_IPROYAL_PAUSED", "1");
    vi.stubEnv("HYPERCRAWL_PROXY", proxy);
    __resetEnvProxyPool();
    const goto = vi.fn(async () => {});
    const content = vi.fn(async () => "<html><body><h1>ok</h1></body></html>");
    const close = vi.fn(async () => {});
    const newContext = vi.fn(async (opts: { proxy?: unknown }) => {
      expect(opts.proxy).toBeUndefined();
      return {
        addInitScript: async () => {},
        newPage: async () => ({ goto, content, url: () => "https://example.com/" }),
        close,
      };
    });
    const browser = { newContext } as never;
    try {
      const html = await fetchRenderedHtml("https://example.com/", { browser, solveChallenge: false });
      expect(html).toContain("<h1>ok</h1>");
      expect(newContext).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
      __resetEnvProxyPool();
    }
  });

  it("still refuses Instagram when the env IPRoyal exit is paused", async () => {
    vi.stubEnv("HYPERCRAWL_IPROYAL_PAUSED", "1");
    vi.stubEnv("HYPERCRAWL_PROXY", proxy);
    __resetEnvProxyPool();
    const newContext = vi.fn();
    const browser = { newContext } as never;
    try {
      await expect(
        fetchRenderedHtml("https://www.instagram.com/ada/", { browser, solveChallenge: false }),
      ).rejects.toThrow(/IPRoyal.*paused/);
      expect(newContext).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      __resetEnvProxyPool();
    }
  });

  it("lets an already-open browser finish when new work is paused", async () => {
    vi.stubEnv("HYPERCRAWL_IPROYAL_PAUSED", "0");
    const close = vi.fn(async () => {});
    const newContext = vi.fn().mockResolvedValue({
      addInitScript: async () => {},
      newPage: async () => ({}),
      close,
    });
    const browser = { newContext } as never;
    try {
      const active = await withDrivablePage({ proxy, browser, blockResources: [] });
      vi.stubEnv("HYPERCRAWL_IPROYAL_PAUSED", "1");
      await expect(withDrivablePage({ proxy, browser })).rejects.toThrow(/paused/);
      expect(close).not.toHaveBeenCalled();
      expect(newContext).toHaveBeenCalledOnce();
      await active.close();
      expect(close).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("preserves admission across pages within the same job", async () => {
    const env = { HYPERCRAWL_IPROYAL_PAUSED: "0" };
    await runWithIpRoyalJob(async () => {
      await admitIpRoyalProxy(proxy, env);
      env.HYPERCRAWL_IPROYAL_PAUSED = "1";
      await expect(runWithIpRoyalJob(() => admitIpRoyalProxy(proxy, env))).rejects.toThrow(/paused/);
      await expect(admitIpRoyalProxy(proxy, env)).resolves.toBeUndefined();
    });
    await expect(admitIpRoyalProxy(proxy, env)).rejects.toThrow(/paused/);
  });

  it("consults the read-only balance once for concurrent admissions", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({ available_traffic: 0.22 }));
    const budget = createIpRoyalBudget({ fetchImpl });
    const env = { HYPERCRAWL_IPROYAL_API_TOKEN: "fixture", HYPERCRAWL_IPROYAL_RESERVE_GB: "0.25" };
    const results = await Promise.allSettled([
      admitIpRoyalProxy(proxy, env, budget),
      admitIpRoyalProxy(proxy, env, budget),
    ]);
    expect(results).toEqual([
      expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ message: expect.stringMatching(/reserve/) }) }),
      expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ message: expect.stringMatching(/reserve/) }) }),
    ]);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledWith("https://resi-api.iproyal.com/v1/me", expect.objectContaining({
      headers: { Authorization: "Bearer fixture" }, redirect: "error",
    }));
  });

  it("fails closed for unavailable balance, then admits when the refreshed balance is sufficient", async () => {
    let now = 0;
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ available_traffic: null }))
      .mockResolvedValueOnce(Response.json({ available_traffic: 1 }));
    const budget = createIpRoyalBudget({ fetchImpl, now: () => now });
    const env = { HYPERCRAWL_IPROYAL_API_TOKEN: "fixture" };
    await expect(admitIpRoyalProxy(proxy, env, budget)).rejects.toThrow(/balance unavailable/);
    await expect(admitIpRoyalProxy("http://another.test:8080", env, budget)).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledOnce();
    now = 30_000;
    await expect(admitIpRoyalProxy(proxy, env, budget)).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

/**
 * Cloud Run's pool held one IPRoyal ISP exit written as a bare IP. It did not
 * match *.iproyal.com, so the pause check never applied and every "direct"
 * browser load sat on the dead exit for 30s (2026-11-26).
 */
describe("IPRoyal exits written as an IP or custom host", () => {
  const ipExit = "http://user:password@86.109.84.32:12323";

  it("are not IPRoyal unless listed in HYPERCRAWL_IPROYAL_HOSTS", () => {
    expect(isIpRoyalProxy(ipExit, {})).toBe(false);
    expect(isIpRoyalProxy(ipExit, { HYPERCRAWL_IPROYAL_HOSTS: "10.0.0.1, 86.109.84.32" })).toBe(true);
    expect(isIpRoyalProxy("http://u:p@86.109.84.320:1", { HYPERCRAWL_IPROYAL_HOSTS: "86.109.84.32" })).toBe(false);
    expect(isIpRoyalProxy(proxy, { HYPERCRAWL_IPROYAL_HOSTS: "86.109.84.32" })).toBe(true);
  });

  it("a listed exit is refused while IPRoyal is paused", async () => {
    const env = { HYPERCRAWL_IPROYAL_PAUSED: "1", HYPERCRAWL_IPROYAL_HOSTS: "86.109.84.32" };
    await expect(admitIpRoyalProxy(ipExit, env)).rejects.toThrow(/paused/);
    await expect(admitIpRoyalProxy(ipExit, { HYPERCRAWL_IPROYAL_PAUSED: "1" })).resolves.toBeUndefined();
  });

  it("a pool of listed exits counts as IPRoyal egress, so ordinary reads route around it", async () => {
    const { configuredEgressIsIpRoyal } = await import("./proxy.js");
    expect(configuredEgressIsIpRoyal({ HYPERCRAWL_PROXIES: ipExit })).toBe(false);
    expect(configuredEgressIsIpRoyal({ HYPERCRAWL_PROXIES: ipExit, HYPERCRAWL_IPROYAL_HOSTS: "86.109.84.32" })).toBe(true);
  });
});
