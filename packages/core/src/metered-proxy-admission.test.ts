import { describe, expect, it, vi } from "vitest";
import {
  isMeteredProxy,
  admitMeteredProxy,
  runWithMeteredProxyJob,
  requiresResidentialProxy,
  mayRouteAroundMeteredProxy,
} from "./metered-proxy-admission.js";
import { withDrivablePage, fetchRenderedHtml } from "./browser.js";
import { __resetEnvProxyPool } from "./proxy.js";

const proxy = "http://user:password@geo.metered-proxy.test:12321";
const HOSTS = "metered-proxy.test";

describe("residential required hosts", () => {
  it("keeps Instagram, X, Reddit, and LinkedIn on the metered exit", () => {
    expect(requiresResidentialProxy("https://www.instagram.com/ada/")).toBe(true);
    expect(requiresResidentialProxy("https://x.com/ada")).toBe(true);
    expect(requiresResidentialProxy("https://twitter.com/ada")).toBe(true);
    expect(requiresResidentialProxy("https://www.reddit.com/r/test")).toBe(true);
    expect(requiresResidentialProxy("https://www.linkedin.com/in/ada")).toBe(true);
    expect(requiresResidentialProxy("https://example.com/")).toBe(false);
    expect(requiresResidentialProxy("https://instagram.com.evil.test/")).toBe(false);
  });

  it("never routes around a pinned exit, and keeps social hosts on the residential exit", () => {
    expect(mayRouteAroundMeteredProxy({ explicitProxy: proxy })).toBe(false);
    expect(mayRouteAroundMeteredProxy({ url: "https://www.instagram.com/ada/" })).toBe(false);
    expect(mayRouteAroundMeteredProxy({ url: "https://example.com/" })).toBe(true);
    expect(mayRouteAroundMeteredProxy({})).toBe(true);
  });
});

describe("metered proxy admission", () => {
  it("detects a listed gateway without matching credentials or lookalike hosts", () => {
    const env = { HYPERCRAWL_METERED_PROXY_HOSTS: HOSTS };
    expect(isMeteredProxy(proxy, env)).toBe(true);
    expect(isMeteredProxy(proxy, {})).toBe(false);
    expect(isMeteredProxy("http://geo.metered-proxy.test.attacker.test:12321", env)).toBe(false);
    expect(isMeteredProxy("http://metered-proxy.test@example.test", env)).toBe(false);
  });

  it("pauses before opening a new pinned browser, while a direct browser can still open", async () => {
    vi.stubEnv("HYPERCRAWL_METERED_PROXY_HOSTS", HOSTS);
    vi.stubEnv("HYPERCRAWL_METERED_PROXY_PAUSED", "1");
    const newContext = vi.fn().mockRejectedValue(new Error("fixture context"));
    const browser = { newContext } as never;
    try {
      await expect(withDrivablePage({ proxy, browser })).rejects.toThrow(/metered proxy.*paused/);
      expect(newContext).not.toHaveBeenCalled();
      await expect(withDrivablePage({ proxy: "", browser })).rejects.toThrow("fixture context");
      expect(newContext).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("routes an ordinary host around a paused metered env proxy", async () => {
    vi.stubEnv("HYPERCRAWL_METERED_PROXY_HOSTS", HOSTS);
    vi.stubEnv("HYPERCRAWL_METERED_PROXY_PAUSED", "1");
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

  it("still refuses Instagram when the env metered exit is paused", async () => {
    vi.stubEnv("HYPERCRAWL_METERED_PROXY_HOSTS", HOSTS);
    vi.stubEnv("HYPERCRAWL_METERED_PROXY_PAUSED", "1");
    vi.stubEnv("HYPERCRAWL_PROXY", proxy);
    __resetEnvProxyPool();
    const newContext = vi.fn();
    const browser = { newContext } as never;
    try {
      await expect(
        fetchRenderedHtml("https://www.instagram.com/ada/", { browser, solveChallenge: false }),
      ).rejects.toThrow(/metered proxy.*paused/);
      expect(newContext).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      __resetEnvProxyPool();
    }
  });

  it("lets an already-open browser finish when new work is paused", async () => {
    vi.stubEnv("HYPERCRAWL_METERED_PROXY_HOSTS", HOSTS);
    vi.stubEnv("HYPERCRAWL_METERED_PROXY_PAUSED", "0");
    const close = vi.fn(async () => {});
    const newContext = vi.fn().mockResolvedValue({
      addInitScript: async () => {},
      newPage: async () => ({}),
      close,
    });
    const browser = { newContext } as never;
    try {
      const active = await withDrivablePage({ proxy, browser, blockResources: [] });
      vi.stubEnv("HYPERCRAWL_METERED_PROXY_PAUSED", "1");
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
    const env = { HYPERCRAWL_METERED_PROXY_HOSTS: HOSTS, HYPERCRAWL_METERED_PROXY_PAUSED: "0" };
    await runWithMeteredProxyJob(async () => {
      await admitMeteredProxy(proxy, env);
      env.HYPERCRAWL_METERED_PROXY_PAUSED = "1";
      await expect(runWithMeteredProxyJob(() => admitMeteredProxy(proxy, env))).rejects.toThrow(/paused/);
      await expect(admitMeteredProxy(proxy, env)).resolves.toBeUndefined();
    });
    await expect(admitMeteredProxy(proxy, env)).rejects.toThrow(/paused/);
  });

  it("accepts an injected budget, so a deployment can add its own balance check", async () => {
    const budget = vi.fn(async () => ({ status: "degraded" as const, detail: "balance below reserve" }));
    const env = { HYPERCRAWL_METERED_PROXY_HOSTS: HOSTS };
    await expect(admitMeteredProxy(proxy, env, budget)).rejects.toThrow(/reserve/);
    await expect(admitMeteredProxy("http://another.test:8080", env, budget)).resolves.toBeUndefined();
    expect(budget).toHaveBeenCalledOnce();
  });
});

/** Metered exits handed out as a bare IP have no hostname; list the IP itself. */
describe("metered exits written as an IP", () => {
  const ipExit = "http://user:password@203.0.113.32:12323";

  it("are not metered unless listed in HYPERCRAWL_METERED_PROXY_HOSTS", () => {
    expect(isMeteredProxy(ipExit, {})).toBe(false);
    expect(isMeteredProxy(ipExit, { HYPERCRAWL_METERED_PROXY_HOSTS: "10.0.0.1, 203.0.113.32" })).toBe(true);
    expect(isMeteredProxy("http://u:p@203.0.113.320:1", { HYPERCRAWL_METERED_PROXY_HOSTS: "203.0.113.32" })).toBe(false);
    expect(isMeteredProxy(proxy, { HYPERCRAWL_METERED_PROXY_HOSTS: "203.0.113.32" })).toBe(false);
  });

  it("a listed exit is refused while paused", async () => {
    const env = { HYPERCRAWL_METERED_PROXY_PAUSED: "1", HYPERCRAWL_METERED_PROXY_HOSTS: "203.0.113.32" };
    await expect(admitMeteredProxy(ipExit, env)).rejects.toThrow(/paused/);
    await expect(admitMeteredProxy(ipExit, { HYPERCRAWL_METERED_PROXY_PAUSED: "1" })).resolves.toBeUndefined();
  });

  it("a pool of listed exits counts as metered egress, so ordinary reads route around it", async () => {
    const { configuredEgressIsMetered } = await import("./proxy.js");
    expect(configuredEgressIsMetered({ HYPERCRAWL_PROXIES: ipExit })).toBe(false);
    expect(configuredEgressIsMetered({ HYPERCRAWL_PROXIES: ipExit, HYPERCRAWL_METERED_PROXY_HOSTS: "203.0.113.32" })).toBe(true);
  });
});
