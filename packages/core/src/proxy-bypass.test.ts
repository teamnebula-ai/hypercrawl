import { describe, it, expect } from "vitest";
import {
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
