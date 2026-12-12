import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  currentProxyWorkload,
  logProxyBodyUsage,
  meterProxiedPage,
  parseProxyUsageLine,
  rollupProxyUsage,
  runWithProxyWorkload,
  setProxyReason,
  type ProxyUsageLine,
  type ProxyWorkload,
} from "./proxy-usage.js";
import { fetchRenderedHtml, withDrivablePage } from "./browser.js";
import { fetchWithEscalation } from "./escalate.js";
import { robotsTextFetchFromEnv } from "./robots-delay.js";
import { __resetEnvProxyPool } from "./proxy.js";

const METERED = "http://u:p@geo.metered-proxy.test:12321";
const METERED_HOSTS = "metered-proxy.test";

beforeEach(() => {
  vi.stubEnv("HYPERCRAWL_METERED_PROXY_HOSTS", METERED_HOSTS);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

type Listener = (e: Record<string, unknown>) => void;

/** A stand-in for Chrome's CDP session: the test plays the network events. */
function fakeCdp() {
  const listeners = new Map<string, Listener[]>();
  const sent: string[] = [];
  let detached = false;
  return {
    session: {
      send: async (method: string) => { sent.push(method); return {}; },
      on: (event: string, fn: Listener) => { listeners.set(event, [...(listeners.get(event) ?? []), fn]); },
      detach: async () => { detached = true; },
    },
    emit: (event: string, e: Record<string, unknown>) => { for (const fn of listeners.get(event) ?? []) fn(e); },
    sent,
    get detached() { return detached; },
  };
}

function capture(): { lines: ProxyUsageLine[]; log: (l: ProxyUsageLine) => void } {
  const lines: ProxyUsageLine[] = [];
  return { lines, log: (l) => lines.push(l) };
}

describe("meterProxiedPage", () => {
  it("logs one line with the workload, host and the bytes Chrome received through the metered proxy", async () => {
    const cdp = fakeCdp();
    const page = { createCDPSession: async () => cdp.session };
    const { lines, log } = capture();
    const finish = await runWithProxyWorkload({ tenant: "hyperscale", tool: "hypercrawl_crawl" }, () =>
      runWithProxyWorkload({ feature: "residential_rung", route: "residential" }, async () => {
        setProxyReason("gate_protected");
        return meterProxiedPage(page, { proxyUrl: METERED, url: "https://www.zillow.com/homes", log });
      }));
    cdp.emit("Network.requestWillBeSent", { requestId: "1", request: { url: "https://www.zillow.com/homes", headers: { a: "b" } } });
    cdp.emit("Network.dataReceived", { requestId: "1", encodedDataLength: 400 });
    cdp.emit("Network.loadingFinished", { requestId: "1", encodedDataLength: 1000 });
    cdp.emit("Network.requestWillBeSent", { requestId: "2", request: { url: "https://cdn.example/x.js", headers: {}, postData: "abcd" } });
    cdp.emit("Network.dataReceived", { requestId: "2", encodedDataLength: 300 });
    // Request 2 never finishes (page closed mid-download): its observed bytes still count.
    await finish();
    await finish(); // idempotent

    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).toMatchObject({
      event: "proxy_bytes",
      tenant: "hyperscale",
      tool: "hypercrawl_crawl",
      feature: "residential_rung",
      route: "residential",
      reason: "gate_protected",
      host: "www.zillow.com",
      bytesDown: 1300,
      requests: 2,
      measured: "cdp",
    });
    expect(line.bytesUpEstimate).toBeGreaterThan(0);
    expect(cdp.sent).toContain("Network.enable");
    expect(cdp.detached).toBe(true);
  });

  it("counts each redirect hop once", async () => {
    const cdp = fakeCdp();
    const { lines, log } = capture();
    const finish = await meterProxiedPage({ createCDPSession: async () => cdp.session }, { proxyUrl: METERED, url: "https://a.example/", log });
    cdp.emit("Network.requestWillBeSent", { requestId: "1", request: { url: "https://a.example/", headers: {} } });
    cdp.emit("Network.dataReceived", { requestId: "1", encodedDataLength: 50 });
    cdp.emit("Network.requestWillBeSent", {
      requestId: "1", request: { url: "https://b.example/", headers: {} }, redirectResponse: { encodedDataLength: 200 },
    });
    cdp.emit("Network.loadingFinished", { requestId: "1", encodedDataLength: 700 });
    await finish();
    expect(lines[0]).toMatchObject({ bytesDown: 900, requests: 2 });
  });

  it("does nothing for a page that is not on the metered proxy", async () => {
    const cdp = fakeCdp();
    const { lines, log } = capture();
    const finish = await meterProxiedPage({ createCDPSession: async () => cdp.session }, { proxyUrl: "http://u:p@other.proxy:8080", url: "https://a.example/", log });
    await finish();
    expect(lines).toHaveLength(0);
    expect(cdp.sent).toHaveLength(0);
  });

  it("still logs the workload when the page cannot be metered (non-Chromium or no CDP)", async () => {
    const { lines, log } = capture();
    const finish = await runWithProxyWorkload({ tenant: "t1", tool: "hypercrawl_agent" }, () =>
      meterProxiedPage({}, { proxyUrl: METERED, url: "https://a.example/", log }));
    await finish();
    expect(lines).toEqual([expect.objectContaining({ tenant: "t1", tool: "hypercrawl_agent", measured: "none", bytesDown: 0 })]);
  });

  it("uses Playwright's context.newCDPSession when the page has no createCDPSession", async () => {
    const cdp = fakeCdp();
    const page = { context: () => ({ newCDPSession: async () => cdp.session }) };
    const { lines, log } = capture();
    const finish = await meterProxiedPage(page, { proxyUrl: METERED, url: "https://a.example/", log });
    cdp.emit("Network.loadingFinished", { requestId: "9", encodedDataLength: 42 });
    await finish();
    expect(lines[0]).toMatchObject({ measured: "cdp", bytesDown: 42 });
  });
});

describe("proxy workload context", () => {
  it("keeps each concurrent fetch's reason to itself", async () => {
    const seen: Array<string | undefined> = [];
    await runWithProxyWorkload({ tenant: "t" }, async () => {
      await Promise.all(["a", "b"].map((r) => runWithProxyWorkload({ feature: "residential_rung" }, async () => {
        setProxyReason(r);
        await new Promise((res) => setTimeout(res, r === "a" ? 5 : 0));
        seen.push(currentProxyWorkload().reason);
      })));
      seen.push(currentProxyWorkload().reason);
    });
    expect(seen.sort()).toEqual(["a", "b", undefined].sort());
  });
});

describe("logProxyBodyUsage", () => {
  it("logs a body-size estimate for plain HTTP fetches through the metered proxy", () => {
    const { lines, log } = capture();
    runWithProxyWorkload({ tenant: "t", tool: "hypercrawl_crawl", feature: "robots" }, () =>
      logProxyBodyUsage({ proxyUrl: METERED, url: "https://a.example/robots.txt", body: "User-agent: *\n", log }));
    expect(lines[0]).toMatchObject({ feature: "robots", host: "a.example", bytesDown: 14, measured: "body_estimate" });
  });

  it("skips unmetered exits", () => {
    const { lines, log } = capture();
    logProxyBodyUsage({ proxyUrl: "http://other:1", url: "https://a.example/robots.txt", body: "x", log });
    expect(lines).toHaveLength(0);
  });
});

describe("rollupProxyUsage", () => {
  it("sums bytes per day and workload, largest first, from raw log text", () => {
    const text = [
      `[hypercrawl:proxy-bytes] {"event":"proxy_bytes","at":"2026-11-27T03:00:00.000Z","tenant":"b","tool":"hypercrawl_linkedin_read","feature":"native_capture","host":"www.linkedin.com","bytesDown":50,"bytesUpEstimate":1,"requests":1,"measured":"none"}`,
      `2026-11-27T01:00:00Z [hypercrawl:proxy-bytes] {"event":"proxy_bytes","at":"2026-11-27T01:00:00.000Z","tenant":"a","tool":"hypercrawl_crawl","feature":"residential_rung","host":"x.com","bytesDown":100,"bytesUpEstimate":5,"requests":1,"measured":"cdp"}`,
      `noise line`,
      `[hypercrawl:proxy-bytes] {"event":"proxy_bytes","at":"2026-11-27T02:00:00.000Z","tenant":"a","tool":"hypercrawl_crawl","feature":"residential_rung","host":"y.com","bytesDown":300,"bytesUpEstimate":5,"requests":2,"measured":"cdp"}`,
    ].join("\n");
    const lines = text.split("\n").map(parseProxyUsageLine).filter((l): l is ProxyUsageLine => l !== undefined);
    const rows = rollupProxyUsage(lines);
    expect(rows[0]).toMatchObject({ day: "2026-11-27", tenant: "a", tool: "hypercrawl_crawl", feature: "residential_rung", bytesDown: 400, pages: 2, unmeasured: 0 });
    expect(rows[1]).toMatchObject({ tenant: "b", bytesDown: 50, pages: 1, unmeasured: 1 });
  });
});

const METERED_EXIT = "http://user:password@geo.metered-proxy.test:12321";

/** console.error lines tagged [hypercrawl:proxy-bytes], parsed. */
function proxyLines(spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
  return spy.mock.calls
    .map((c: unknown[]) => String(c[0]))
    .filter((s: string) => s.startsWith("[hypercrawl:proxy-bytes] "))
    .map((s: string) => JSON.parse(s.slice("[hypercrawl:proxy-bytes] ".length)) as Record<string, unknown>);
}

/** A Chromium-like page whose CDP session reports one 2048-byte response. */
function meteredBrowser() {
  const listeners = new Map<string, (e: unknown) => void>();
  const session = {
    send: async () => ({}),
    on: (event: string, fn: (e: unknown) => void) => { listeners.set(event, fn); },
    detach: async () => {},
  };
  const page = {
    createCDPSession: async () => session,
    goto: async () => {
      listeners.get("Network.requestWillBeSent")?.({ requestId: "1", request: { url: "https://shop.example/", headers: {} } });
      listeners.get("Network.loadingFinished")?.({ requestId: "1", encodedDataLength: 2048 });
    },
    content: async () => "<html><body><h1>ok</h1></body></html>",
    url: () => "https://shop.example/",
    route: async () => {},
  };
  const browser = {
    newContext: vi.fn(async () => ({ addInitScript: async () => {}, newPage: async () => page, close: async () => {} })),
  };
  return { browser: browser as never, page };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __resetEnvProxyPool();
});

describe("metered pages log their bytes", () => {
  it("a rendered fetch through the metered proxy logs the workload and the bytes", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { browser } = meteredBrowser();
    await runWithProxyWorkload({ tenant: "hyperscale", tool: "hypercrawl_crawl" }, () =>
      fetchRenderedHtml("https://shop.example/", { browser, proxy: METERED_EXIT, solveChallenge: false }));
    expect(proxyLines(err)).toEqual([
      expect.objectContaining({ tenant: "hyperscale", tool: "hypercrawl_crawl", route: "pinned", host: "shop.example", bytesDown: 2048, measured: "cdp" }),
    ]);
  });

  it("a fetch with no proxy logs nothing", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { browser } = meteredBrowser();
    await fetchRenderedHtml("https://shop.example/", { browser, proxy: "", solveChallenge: false });
    expect(proxyLines(err)).toEqual([]);
  });

  it("a drivable page through the metered proxy logs when it closes", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { browser, page } = meteredBrowser();
    const drivable = await runWithProxyWorkload({ tenant: "t", tool: "hypercrawl_browser_open" }, () =>
      withDrivablePage({ proxy: METERED_EXIT, browser, blockResources: [] }));
    await (page.goto as () => Promise<void>)();
    expect(proxyLines(err)).toEqual([]);
    await drivable.close();
    expect(proxyLines(err)).toEqual([
      expect.objectContaining({ tenant: "t", tool: "hypercrawl_browser_open", feature: "browser_page", bytesDown: 2048 }),
    ]);
  });

  it("a caller's feature label wins over the page default", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { browser } = meteredBrowser();
    const drivable = await runWithProxyWorkload({ feature: "native_capture", reason: "native_proxy" }, () =>
      withDrivablePage({ proxy: METERED_EXIT, browser, blockResources: [] }));
    await drivable.close();
    expect(proxyLines(err)[0]).toMatchObject({ feature: "native_capture", reason: "native_proxy", route: "pinned" });
  });
});

describe("the residential rung says why it spent the metered proxy", () => {
  async function residentialWorkload(url: string, gate?: () => Promise<boolean>): Promise<ProxyWorkload | undefined> {
    let seen: ProxyWorkload | undefined;
    await fetchWithEscalation(url, {
      env: { HYPERCRAWL_METERED_PROXY_HOSTS: METERED_HOSTS },
      residentialProxy: METERED_EXIT,
      ...(gate ? { residentialGate: gate } : {}),
      fetchHtml: async (_u, proxy) => {
        if (!proxy) return "<html><title>Access Denied</title>captcha</html>";
        seen = currentProxyWorkload();
        return "<html><body>" + "real page ".repeat(200) + "</body></html>";
      },
    });
    return seen;
  }

  it("marks Instagram, X, Reddit and LinkedIn as a required social host", async () => {
    expect(await residentialWorkload("https://www.reddit.com/r/test")).toMatchObject({
      feature: "residential_rung", route: "residential", reason: "required_social_host",
    });
  });

  it("marks a rung with no residential gate", async () => {
    expect(await residentialWorkload("https://shop.example/")).toMatchObject({ reason: "no_gate" });
  });

  it("keeps the reason the gate recorded", async () => {
    const { setProxyReason } = await import("./proxy-usage.js");
    const workload = await residentialWorkload("https://shop.example/", async () => {
      setProxyReason("gate_protected");
      return true;
    });
    expect(workload).toMatchObject({ reason: "gate_protected" });
  });
});

describe("robots.txt through the metered proxy", () => {
  it("still records a robots attempt that failed through the metered proxy", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchRobots = robotsTextFetchFromEnv({ HYPERCRAWL_PROXY: METERED_EXIT, HYPERCRAWL_METERED_PROXY_HOSTS: METERED_HOSTS }, {
      resolveProxy: () => METERED_EXIT,
      viaProxy: async () => { throw new Error("socket hang up"); },
    });
    await expect(fetchRobots("https://shop.example/robots.txt")).rejects.toThrow("socket hang up");
    expect(proxyLines(err)).toEqual([expect.objectContaining({ feature: "robots", host: "shop.example", bytesDown: 0, requests: 1 })]);
  });

  it("names only the host when a page cannot be metered", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const finish = await meterProxiedPage({ createCDPSession: async () => { throw new Error("no cdp"); } },
      { proxyUrl: METERED_EXIT, url: "https://shop.example/p?token=secret", log: () => {} });
    await finish();
    expect(String(warn.mock.calls[0]?.[0])).toContain("shop.example");
    expect(String(warn.mock.calls[0]?.[0])).not.toContain("secret");
  });

  it("logs the body size as a robots line", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchRobots = robotsTextFetchFromEnv({ HYPERCRAWL_PROXY: METERED_EXIT, HYPERCRAWL_METERED_PROXY_HOSTS: METERED_HOSTS }, {
      resolveProxy: () => METERED_EXIT,
      viaProxy: async () => "User-agent: *\nCrawl-delay: 1\n",
    });
    await runWithProxyWorkload({ tenant: "t", tool: "hypercrawl_crawl_site" }, () => fetchRobots("https://shop.example/robots.txt"));
    expect(proxyLines(err)).toEqual([
      expect.objectContaining({ tool: "hypercrawl_crawl_site", feature: "robots", host: "shop.example", bytesDown: 29, measured: "body_estimate" }),
    ]);
  });
});
