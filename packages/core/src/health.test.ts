/**
 * health tests — the decision table a readiness probe lives or dies by.
 *
 * The bug these guard against is not a crash, it is a lie: a probe that reports
 * green while the product cannot serve a single request. So the assertions are
 * mostly about what must NOT be called `ok`.
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  summarizeHealth,
  recordDataPathResult,
  dataPathHealth,
  __resetDataPathObservations,
  probeProxyEgress,
  runHealthChecks,
  type ProxyConnectProbe,
} from "./health.js";

describe("summarizeHealth", () => {
  it("fails the report when a CRITICAL subsystem is down", () => {
    const out = summarizeHealth({ egress: { status: "down" }, searxng: { status: "ok" } }, ["egress"]);
    expect(out).toEqual({ ok: false, status: "down" });
  });

  it("reports degraded, not failed, when a NON-critical subsystem is down", () => {
    // SearXNG being unreachable costs speed; the public engines still exist.
    const out = summarizeHealth({ egress: { status: "ok" }, searxng: { status: "down" } }, ["egress"]);
    expect(out).toEqual({ ok: true, status: "degraded" });
  });

  it("says unknown — never ok — when nothing has actually been observed", () => {
    // The original defect in one line: absence of evidence reported as health.
    const out = summarizeHealth({ egress: { status: "unconfigured" }, search: { status: "unknown" } }, ["egress"]);
    expect(out).toEqual({ ok: true, status: "unknown" });
  });

  it("is ok when every check that ran passed", () => {
    expect(summarizeHealth({ egress: { status: "ok" }, search: { status: "ok" } }, ["egress"])).toEqual({
      ok: true,
      status: "ok",
    });
  });
});

describe("dataPathHealth", () => {
  beforeEach(__resetDataPathObservations);

  it("is unknown with no traffic, rather than ok", () => {
    expect(dataPathHealth("search").status).toBe("unknown");
  });

  it("is down when every recent request failed, and carries the reason", () => {
    recordDataPathResult("search", false, "blocked or unreachable: brave, duckduckgo, bing");
    recordDataPathResult("search", false, "blocked or unreachable: brave, duckduckgo, bing");
    const out = dataPathHealth("search");
    expect(out.status).toBe("down");
    expect(out.detail).toContain("brave, duckduckgo, bing");
  });

  it("is degraded on a mix", () => {
    recordDataPathResult("search", true);
    recordDataPathResult("search", false, "blocked");
    expect(dataPathHealth("search").status).toBe("degraded");
  });

  it("forgets failures older than the window", () => {
    recordDataPathResult("search", false, "old outage", 1_000);
    expect(dataPathHealth("search", { now: 1_000_000, windowMs: 60_000 }).status).toBe("unknown");
  });

  it("keeps the ring bounded under sustained traffic", () => {
    for (let i = 0; i < 500; i++) recordDataPathResult("crawl", true);
    // Bounded by MAX_OBSERVATIONS, so a busy server cannot grow it without limit.
    expect(dataPathHealth("crawl").detail).toBe("20 recent crawl request(s) succeeded");
  });
});

describe("probeProxyEgress", () => {
  const connect =
    (statusCode: number): ProxyConnectProbe =>
    async () => ({ statusCode });

  it("reports down and NAMES the 407 that took the production host out", async () => {
    // Measured 2026-09-10: all 19 metered exits answered CONNECT with 407, every
    // browser navigation hung to its 30s timeout, and /v1/health stayed green.
    const out = await probeProxyEgress("http://user:pass@203.0.113.34:12323", { connect: connect(407) });
    expect(out.status).toBe("down");
    expect(out.detail).toContain("407");
    expect(out.detail).toContain("203.0.113.34:12323");
  });

  it("never puts the proxy credentials in the detail line", async () => {
    // A health endpoint is the least private surface a server has.
    const out = await probeProxyEgress("http://secretuser:secretpass@203.0.113.34:12323", { connect: connect(407) });
    expect(out.detail).not.toContain("secretuser");
    expect(out.detail).not.toContain("secretpass");
  });

  it("probes with the session-pinned credentials browsers actually send", async () => {
    // Measured 2026-11-25: /v1/health reported the metered proxy tunnelling while every
    // browser session got 407. The probe sent the raw password; Chromium sent the
    // HYPERCRAWL_PROXY_SESSION-pinned one. A probe that tests different
    // credentials from real traffic cannot catch a credential failure.
    const seen: Array<{ username?: string; password?: string }> = [];
    await probeProxyEgress("http://user:pass_country-us@geo.metered-proxy.test:12321", {
      env: { HYPERCRAWL_PROXY_SESSION: "abcd1234" },
      connect: async (req) => {
        seen.push({ username: req.username, password: req.password });
        return { statusCode: 200 };
      },
    });
    expect(seen).toEqual([{ username: "user,session-abcd1234", password: "pass_country-us" }]);
  });

  it("is ok when the tunnel opens", async () => {
    const out = await probeProxyEgress("http://u:p@proxy.test:8080", { connect: connect(200) });
    expect(out.status).toBe("ok");
  });

  it("is down when the proxy is unreachable", async () => {
    const out = await probeProxyEgress("http://proxy.test:8080", {
      connect: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(out.status).toBe("down");
    expect(out.detail).toContain("ECONNREFUSED");
  });

  it("is unconfigured — not down — when no proxy is set", async () => {
    // Nobody should be paged because an operator chose not to use a proxy.
    const out = await probeProxyEgress(undefined, { env: {}, connect: connect(200) });
    expect(out.status).toBe("unconfigured");
  });

  it("reads the pool from the environment without advancing the rotation cursor", async () => {
    const seen: string[] = [];
    const probe: ProxyConnectProbe = async (spec) => {
      seen.push(spec.host);
      return { statusCode: 200 };
    };
    const env = { HYPERCRAWL_PROXIES: "http://a.test:1,http://b.test:2" };
    await probeProxyEgress(undefined, { env, connect: probe });
    await probeProxyEgress(undefined, { env, connect: probe });
    // Both polls read the same entry: a health check must not silently change
    // which exit real traffic gets next.
    expect(seen).toEqual(["a.test", "a.test"]);
  });

  it("declines to guess about a proxy it cannot speak CONNECT to", async () => {
    const out = await probeProxyEgress("socks5://proxy.test:1080", { connect: connect(200) });
    expect(out.status).toBe("unknown");
  });
});

describe("runHealthChecks", () => {
  it("bounds a check that hangs instead of holding the probe open", async () => {
    const out = await runHealthChecks(
      {
        fast: async () => ({ status: "ok" as const }),
        hung: () => new Promise(() => {}),
      },
      { budgetMs: 20 },
    );
    expect(out.fast!.status).toBe("ok");
    expect(out.hung!.status).toBe("degraded");
    expect(out.hung!.detail).toContain("did not finish");
  });

  it("turns a thrown check into a down status, not a failed report", async () => {
    const out = await runHealthChecks({
      boom: async () => {
        throw new Error("probe exploded");
      },
    });
    expect(out.boom).toEqual({ status: "down", detail: "probe exploded" });
  });
});
