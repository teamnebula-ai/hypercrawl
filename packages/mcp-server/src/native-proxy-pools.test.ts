import { beforeEach, describe, expect, it, vi } from "vitest";
import { nextEnvProxy, reportEnvProxyResult } from "@hypercrawl/core";
import { buildBrowserCapture, buildBrowserCaptureAll, buildBrowserRenderHtml } from "./browser-capture.js";
import { buildAccountCaptures } from "./account-capture.js";
import { probeAccount } from "./account-probe.js";

const io = vi.hoisted(() => ({ open: vi.fn(), acquire: vi.fn(), release: vi.fn(), close: vi.fn() }));
vi.mock("@hypercrawl/core", async (original) => ({
  ...(await original<typeof import("@hypercrawl/core")>()), withDrivablePage: io.open,
}));
vi.mock("@hypercrawl/platforms", async (original) => ({
  ...(await original<typeof import("@hypercrawl/platforms")>()),
  captureJsonAfterNavigate: async () => ({ captured: true }),
  captureAllJsonAfterNavigate: async () => [{ captured: true }],
  platformFetchDefault: async () => ({ engine: "native", records: [{}] }),
}));
vi.mock("./account-session.js", () => ({ acquireAccountSession: io.acquire, releaseAccountSession: io.release }));
const url = "https://www.instagram.com/sample/";
const list = { HYPERCRAWL_PROXIES: "http://pool-a.test:80,http://pool-b.test:80" };
const template = { HYPERCRAWL_PROXY_TEMPLATE: "http://user-{session}:pass@pool-template.test:80", HYPERCRAWL_PROXY_POOL_SIZE: "2" };
const builders = [buildBrowserCapture, buildBrowserCaptureAll, buildBrowserRenderHtml] as const;
beforeEach(() => {
  vi.clearAllMocks();
  io.open.mockResolvedValue({ page: { goto: async () => undefined, content: async () => "<html>sample</html>" }, close: io.close });
  io.acquire.mockResolvedValue({ account: { id: "synthetic" }, storageState: { cookies: [], origins: [] } });
  io.release.mockResolvedValue(undefined);
});

describe("shared pools at native capture boundaries", () => {
  for (const [index, build] of builders.entries()) {
    it.each([list, template])(`arms and resolves supplied env at anonymous seam ${index}`, async (env) => {
      const capture = build(env);
      expect(capture).toBeTypeOf("function");
      await capture!(url, "api");
      const options = io.open.mock.calls[0]![0];
      expect(options.proxy).toMatch(/pool-/);
      expect(options.proxy).not.toContain("{session}");
      expect(options).toMatchObject({ backend: "puppeteer", headless: true, blockResources: ["image", "font", "media"] });
      expect(io.close).toHaveBeenCalledOnce();
    });
    it(`stays inert without a configured exit at anonymous seam ${index}`, () => {
      expect(build({})).toBeUndefined();
      expect(build({ HYPERCRAWL_PROXIES: " , " })).toBeUndefined();
      expect(io.open).not.toHaveBeenCalled();
    });
    it(`selects pool per capture at anonymous seam ${index}`, async () => {
      const env = { HYPERCRAWL_PROXIES: `http://rotation-${index}-a.test:80,http://rotation-${index}-b.test:80` };
      const capture = build(env)!;
      await capture(url, "api"); await capture(url, "api");
      expect(io.open.mock.calls.map(([opts]) => opts.proxy)).toEqual(env.HYPERCRAWL_PROXIES.split(","));
    });
    it.each(["HYPERCRAWL_NATIVE_PROXY", "HYPERCRAWL_PROXIES", "HYPERCRAWL_PROXY_TEMPLATE"])(`rejects removed %s at anonymous seam ${index}`, async (setting) => {
      const env: Record<string, string | undefined> = { [setting]: setting.endsWith("TEMPLATE") ? "http://removed-{session}.test:80" : "http://removed.test:80" };
      const capture = build(env)!;
      delete env[setting];
      await expect(capture(url, "api")).rejects.toThrow(/proxy.*configured/);
      expect(io.open).not.toHaveBeenCalled();
    });
    it(`preserves native and single precedence at anonymous seam ${index}`, async () => {
      await build({ ...list, HYPERCRAWL_NATIVE_PROXY: "http://native.test:80", HYPERCRAWL_PROXY: "http://single.test:80" })!(url, "api");
      await build({ ...list, HYPERCRAWL_PROXY: "http://single.test:80" })!(url, "api");
      expect(io.open.mock.calls.map(([opts]) => opts.proxy)).toEqual(["http://native.test:80", "http://single.test:80"]);
    });
  }
  it("does not open a browser when the configured pool is cooling down", async () => {
    const env = { HYPERCRAWL_PROXIES: "http://cooling-native.test:80" };
    const proxy = nextEnvProxy(env)!;
    for (let i = 0; i < 10; i++) reportEnvProxyResult(proxy, false);
    const capture = buildBrowserRenderHtml(env)!;
    await expect(capture(url)).rejects.toThrow(/healthy proxy|cooling down/);
    expect(io.open).not.toHaveBeenCalled();
  });
  for (const seam of ["browserCapture", "browserCaptureAll", "browserRenderHtml"] as const) {
    it.each([list, template])(`honors supplied pools at account seam ${seam}`, async (env) => {
      const captures = buildAccountCaptures({ env, store: {} as never, tenantId: "tenant" }, {});
      await captures[seam](url, "api");
      expect(io.open.mock.calls[0]![0].proxy).toMatch(/pool-/);
      expect(io.open.mock.calls[0]![0].proxy).not.toContain("{session}");
      expect(io.release).toHaveBeenCalledOnce();
      expect(io.close).toHaveBeenCalledOnce();
    });
    it(`preserves the pinned account exit at ${seam}`, async () => {
      io.acquire.mockResolvedValue({ account: { id: "synthetic" }, storageState: { cookies: [], origins: [] }, proxyUrl: "http://pinned.test:80" });
      await buildAccountCaptures({ env: { ...list, HYPERCRAWL_NATIVE_PROXY: "http://native.test:80" }, store: {} as never, tenantId: "tenant" }, {})[seam](url, "api");
      expect(io.open.mock.calls[0]![0].proxy).toBe("http://pinned.test:80");
    });
  }
  it.each([list, template])("resolves supplied pools for account verification", async (env) => {
    expect(await probeAccount(env, "instagram", { cookies: [], origins: [] })).toBe(true);
    expect(io.open.mock.calls[0]![0].proxy).toMatch(/pool-/);
    expect(io.close).toHaveBeenCalledOnce();
  });
  it("preserves the pinned verification exit", async () => {
    expect(await probeAccount(list, "instagram", { cookies: [], origins: [] }, "http://pinned-probe.test:80")).toBe(true);
    expect(io.open.mock.calls[0]![0].proxy).toBe("http://pinned-probe.test:80");
  });
});
