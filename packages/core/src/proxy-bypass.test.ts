import { describe, it, expect } from "vitest";
import {
  classifyTunnelFailure,
  DEFAULT_PROXY_BYPASS,
  hostMatchesBypass,
  parseProxyUrl,
  proxyBypassList,
  shouldBypassProxy,
} from "./proxy.js";

/**
 * Regression cover for the .gov outage of 2026-09-14.
 *
 * Every lease in the residential pool answers `CONNECT <host>.gov:443` with
 * `HTTP/1.1 403 Forbidden` (verified against all four exits), which Chromium reports
 * as `net::ERR_TUNNEL_CONNECTION_FAILED`. Because it is vendor policy rather than a
 * dead exit, rotation cannot recover it — so the pool must not be asked at all for
 * those hosts.
 */
describe("proxy bypass", () => {
  it("bypasses .gov and .mil by default", () => {
    expect(shouldBypassProxy("https://www.sbir.gov/awards")).toBe(true);
    expect(shouldBypassProxy("https://api.usaspending.gov/api/v2/references/agency/456/")).toBe(
      true,
    );
    expect(shouldBypassProxy("https://www.darpa.mil/")).toBe(true);
  });

  it("still proxies ordinary commercial hosts", () => {
    expect(shouldBypassProxy("https://example.com")).toBe(false);
    expect(shouldBypassProxy("https://www.dice.com/jobs")).toBe(false);
    // A host that merely CONTAINS ".gov" mid-name is not a government host.
    expect(shouldBypassProxy("https://www.govtech.com/events")).toBe(false);
    expect(shouldBypassProxy("https://notgov.example.com")).toBe(false);
  });

  it("matches a bare apex domain as well as its subdomains", () => {
    // `sbir.gov` and `api.www.sbir.gov` must both bypass: the failing session hit both.
    expect(hostMatchesBypass("sbir.gov", ".gov")).toBe(true);
    expect(hostMatchesBypass("api.www.sbir.gov", ".gov")).toBe(true);
    expect(hostMatchesBypass("gov", ".gov")).toBe(true);
  });

  it("supports *. and exact-host entries", () => {
    expect(hostMatchesBypass("api.internal.test", "*.internal.test")).toBe(true);
    expect(hostMatchesBypass("pinned.host", "pinned.host")).toBe(true);
    expect(hostMatchesBypass("other.host", "pinned.host")).toBe(false);
  });

  it("is case-insensitive and tolerates whitespace in the list", () => {
    expect(hostMatchesBypass("WWW.SBIR.GOV", " .gov , .mil ")).toBe(true);
  });

  it("honours HYPERCRAWL_PROXY_BYPASS, including disabling bypass entirely", () => {
    expect(proxyBypassList({ HYPERCRAWL_PROXY_BYPASS: ".test" })).toBe(".test");
    expect(shouldBypassProxy("https://a.test", { HYPERCRAWL_PROXY_BYPASS: ".test" })).toBe(true);
    // Empty string is a deliberate "proxy everything", not "fall back to the default".
    expect(shouldBypassProxy("https://www.sbir.gov", { HYPERCRAWL_PROXY_BYPASS: "" })).toBe(false);
    expect(proxyBypassList({})).toBe(DEFAULT_PROXY_BYPASS);
  });

  it("fails closed onto the proxy for unparseable input", () => {
    expect(shouldBypassProxy("not a url")).toBe(false);
    expect(hostMatchesBypass("", ".gov")).toBe(false);
  });

  it("hands Chromium the bypass list on the parsed proxy", () => {
    // This is what actually reaches the browser: Playwright passes `bypass` through to
    // Chromium's --proxy-bypass-list, so .gov never becomes a CONNECT at all.
    expect(parseProxyUrl("http://u:p@gw.proxy.io:8080")?.bypass).toBe(DEFAULT_PROXY_BYPASS);
    expect(
      parseProxyUrl("http://u:p@gw.proxy.io:8080", undefined, { HYPERCRAWL_PROXY_BYPASS: "" })
        ?.bypass,
    ).toBeUndefined();
  });
});

/**
 * A refused tunnel only ends the acquire ladder when no later rung can draw a different
 * exit. Getting this wrong in the strict direction turns one dead exit in a healthy pool
 * into a failed acquisition; in the loose direction it burns the slot budget on a host the
 * vendor refuses everywhere.
 */
describe("classifyTunnelFailure", () => {
  const pool = { HYPERCRAWL_PROXIES: "http://a.proxy:1,http://b.proxy:2,http://c.proxy:3" };

  it("treats a bypass-listed host as terminal even with a pool configured", () => {
    expect(classifyTunnelFailure("https://www.sbir.gov/awards", pool)).toBe("bypass_listed");
    expect(
      classifyTunnelFailure("https://intranet.example.internal/", {
        ...pool,
        HYPERCRAWL_PROXY_BYPASS: ".example.internal",
      }),
    ).toBe("bypass_listed");
  });

  it("lets a multi-exit pool rotate past an ordinary host", () => {
    expect(classifyTunnelFailure("https://www.dice.com/jobs", pool)).toBe("rotatable");
    expect(
      classifyTunnelFailure("https://www.dice.com/jobs", {
        HYPERCRAWL_PROXY_TEMPLATE: "http://user-{session}:p@gw.proxy.io:8080",
        HYPERCRAWL_PROXY_POOL_SIZE: "4",
      }),
    ).toBe("rotatable");
  });

  it("treats one exit, or none from the env, as terminal", () => {
    expect(classifyTunnelFailure("https://www.dice.com/jobs", {})).toBe("single_exit");
    expect(
      classifyTunnelFailure("https://www.dice.com/jobs", { HYPERCRAWL_PROXIES: "http://a.proxy:1" }),
    ).toBe("single_exit");
    // A single HYPERCRAWL_PROXY wins over the pool in nextEnvProxy, so nothing rotates.
    expect(
      classifyTunnelFailure("https://www.dice.com/jobs", { ...pool, HYPERCRAWL_PROXY: "http://x.proxy:9" }),
    ).toBe("single_exit");
  });

  it("lets ordinary hosts climb past a single dead metered exit", () => {
    const metered = { HYPERCRAWL_PROXY: "http://user:pass@geo.metered-proxy.test:12321", HYPERCRAWL_METERED_PROXY_HOSTS: "metered-proxy.test" };
    expect(classifyTunnelFailure("https://www.dice.com/jobs", metered)).toBe("rotatable");
    expect(classifyTunnelFailure("https://www.instagram.com/ada/", metered)).toBe("single_exit");
    expect(classifyTunnelFailure("https://x.com/ada", metered)).toBe("single_exit");
    expect(classifyTunnelFailure("https://www.reddit.com/r/test", metered)).toBe("single_exit");
    expect(classifyTunnelFailure("https://www.linkedin.com/in/ada", metered)).toBe("single_exit");
  });

  it("stops treating .gov as terminal once bypassing is disabled", () => {
    expect(
      classifyTunnelFailure("https://www.sbir.gov/awards", { ...pool, HYPERCRAWL_PROXY_BYPASS: "" }),
    ).toBe("rotatable");
  });
});
