import { describe, expect, it, vi } from "vitest";
import { createIpRoyalBudget, isIpRoyalProxy, admitIpRoyalProxy, runWithIpRoyalJob } from "./iproyal-budget.js";
import { withDrivablePage } from "./browser.js";

const proxy = "http://user:password@geo.iproyal.com:12321";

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
