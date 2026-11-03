import { describe, it, expect } from "vitest";
import { envProxyPoolUrls, serverBrowserArgs } from "@hypercrawl/core";
import { resolveCapabilities, formatCapabilities, type CapabilityReport } from "./capabilities.js";

function stateOf(report: CapabilityReport, id: string): string | undefined {
  return report.capabilities.find((c) => c.id === id)?.state;
}
function detailOf(report: CapabilityReport, id: string): string | undefined {
  return report.capabilities.find((c) => c.id === id)?.detail;
}

describe("resolveCapabilities", () => {
  it("reports everything inert on an empty environment", () => {
    const report = resolveCapabilities({});
    expect(report.capabilities.every((c) => c.state === "inert")).toBe(true);
    // Every inert row must name at least one env key, or the hint line is useless.
    expect(report.capabilities.every((c) => c.armedBy.length > 0)).toBe(true);
  });

  it("reports pool-only native capture", () => {
    const report = resolveCapabilities({
      HYPERCRAWL_PROXIES: "http://u:p@a.example:1,http://u:p@b.example:2",
    });
    expect(stateOf(report, "rotation-pool")).toBe("armed");
    expect(stateOf(report, "native-capture")).toBe("armed");
    expect(detailOf(report, "native-capture")).toBe("via HYPERCRAWL_PROXIES");
  });

  it("reports a dedicated native proxy: a native proxy with no rotation pool", () => {
    const report = resolveCapabilities({ HYPERCRAWL_NATIVE_PROXY: "http://u:p@c.example:3" });
    expect(stateOf(report, "native-capture")).toBe("armed");
    expect(stateOf(report, "rotation-pool")).toBe("inert");
  });

  it("arms native capture from HYPERCRAWL_PROXY and names which key did it", () => {
    expect(detailOf(resolveCapabilities({ HYPERCRAWL_PROXY: "http://x" }), "native-capture"))
      .toBe("via HYPERCRAWL_PROXY");
    // Dedicated native configuration takes precedence over the general proxy.
    expect(
      detailOf(
        resolveCapabilities({ HYPERCRAWL_NATIVE_PROXY: "http://n", HYPERCRAWL_PROXY: "http://x" }),
        "native-capture",
      ),
    ).toBe("via HYPERCRAWL_NATIVE_PROXY");
  });

  it("counts rotation-pool members and ignores blank list entries", () => {
    expect(detailOf(resolveCapabilities({ HYPERCRAWL_PROXIES: "http://a,http://b,http://c" }), "rotation-pool"))
      .toBe("3 exits");
    // A trailing comma or padded entry must not inflate the count.
    expect(detailOf(resolveCapabilities({ HYPERCRAWL_PROXIES: "http://a, ,http://b," }), "rotation-pool"))
      .toBe("2 exits");
    expect(detailOf(resolveCapabilities({ HYPERCRAWL_PROXIES: "http://a" }), "rotation-pool"))
      .toBe("1 exit");
  });

  it.each([
    {},
    { HYPERCRAWL_PROXY_TEMPLATE: "http://s-{session}@p" },
    { HYPERCRAWL_PROXY_TEMPLATE: "http://s-{session}@p", HYPERCRAWL_PROXY_POOL_SIZE: "4" },
    { HYPERCRAWL_PROXY_TEMPLATE: "http://p", HYPERCRAWL_PROXY_POOL_SIZE: "4" },
    ...["abc", "", "0", "-1", "0.5", "2.9", "Infinity", "NaN"].map(size => ({ HYPERCRAWL_PROXY_TEMPLATE: "http://s-{session}@p", HYPERCRAWL_PROXY_POOL_SIZE: size })),
    { HYPERCRAWL_PROXIES: " , ", HYPERCRAWL_PROXY_TEMPLATE: "http://s-{session}@p" },
    { HYPERCRAWL_PROXIES: "   ", HYPERCRAWL_PROXY_TEMPLATE: "http://s-{session}@p", HYPERCRAWL_PROXY_POOL_SIZE: "2" },
    { HYPERCRAWL_PROXIES: "http://a,,http://b,", HYPERCRAWL_PROXY_TEMPLATE: "http://p" },
  ])("matches the runtime pool cardinality for %j", env => {
    const configured: Record<string, string | undefined> = env;
    const count = envProxyPoolUrls(configured).length;
    const report = resolveCapabilities(configured);
    expect(stateOf(report, "rotation-pool")).toBe(count ? "armed" : "inert");
    expect(detailOf(report, "rotation-pool")).toBe(count ? `${count} exit${count === 1 ? "" : "s"}` : undefined);
    expect(stateOf(report, "native-capture")).toBe(count ? "armed" : "inert");
    if (count) expect(detailOf(report, "native-capture")).toBe(`via ${configured.HYPERCRAWL_PROXIES?.trim() ? "HYPERCRAWL_PROXIES" : "HYPERCRAWL_PROXY_TEMPLATE"}`);
  });

  it("prefers an explicit HYPERCRAWL_PROXIES list over a template, as core does", () => {
    const report = resolveCapabilities({
      HYPERCRAWL_PROXIES: "http://a,http://b",
      HYPERCRAWL_PROXY_TEMPLATE: "http://p",
      HYPERCRAWL_PROXY_POOL_SIZE: "50",
    });
    expect(detailOf(report, "rotation-pool")).toBe("2 exits");
  });

  it("treats a whitespace-only value as unset", () => {
    const report = resolveCapabilities({ HYPERCRAWL_NATIVE_PROXY: "   ", DATABASE_URL: "" });
    expect(stateOf(report, "native-capture")).toBe("inert");
    expect(stateOf(report, "account-pool")).toBe("inert");
  });

  it("arms the captcha solver, residential escalation and account pool from their keys", () => {
    const report = resolveCapabilities({
      HYPERCRAWL_CAPTCHA_API_KEY: "cap-secret",
      HYPERCRAWL_RESIDENTIAL_PROXY: "http://res",
      DATABASE_URL: "postgres://user:pw@host/db",
    });
    expect(stateOf(report, "captcha-solver")).toBe("armed");
    expect(stateOf(report, "residential-escalation")).toBe("armed");
    expect(stateOf(report, "account-pool")).toBe("armed");
  });

  it("arms managed-unblocker for brightdata only when zone is set", () => {
    expect(stateOf(resolveCapabilities({ HYPERCRAWL_UNBLOCKER_API_KEY: "k" }), "managed-unblocker")).toBe("armed");
    expect(
      stateOf(
        resolveCapabilities({
          HYPERCRAWL_UNBLOCKER_API_KEY: "k",
          HYPERCRAWL_UNBLOCKER_PROVIDER: "brightdata",
        }),
        "managed-unblocker",
      ),
    ).toBe("inert");
    expect(
      stateOf(
        resolveCapabilities({
          HYPERCRAWL_UNBLOCKER_API_KEY: "k",
          HYPERCRAWL_UNBLOCKER_PROVIDER: "brightdata",
          HYPERCRAWL_UNBLOCKER_ZONE: "hypercrawl_unlocker",
        }),
        "managed-unblocker",
      ),
    ).toBe("armed");
  });

  it("reports the browser sandbox flag, the other half of the SRC outage", () => {
    expect(stateOf(resolveCapabilities({}), "browser-sandbox-relaxed")).toBe("inert");
    expect(stateOf(resolveCapabilities({ HYPERCRAWL_BROWSER_NOSANDBOX: "1" }), "browser-sandbox-relaxed"))
      .toBe("armed");
  });

  it.each([undefined, "", "1", "true", "0", "   "])("matches browser sandbox launch flags for %j", value => {
    const env = { HYPERCRAWL_BROWSER_NOSANDBOX: value };
    const relaxed = serverBrowserArgs(env).includes("--no-sandbox");
    expect(stateOf(resolveCapabilities(env), "browser-sandbox-relaxed")).toBe(relaxed ? "armed" : "inert");
  });

  it("names pool fallback in the native capture hint", () => {
    const hint = formatCapabilities(resolveCapabilities({})).find(line => line.includes("native-capture is inert"));
    expect(hint).toContain("HYPERCRAWL_PROXIES");
    expect(hint).toContain("HYPERCRAWL_PROXY_TEMPLATE");
  });

  it("reports retained sandbox without suggesting it should be disabled", () => {
    const hint = formatCapabilities(resolveCapabilities({})).find(line => line.includes("browser-sandbox-relaxed is inert"));
    expect(hint).toContain("sandbox remains enabled");
    expect(hint).not.toContain("set HYPERCRAWL_BROWSER_NOSANDBOX");
  });

  // The report is printed to logs and returned by an ops tool, so a secret
  // leaking into it would be published. Pin that with real-shaped credentials.
  it("never carries a secret value into the report", () => {
    const secrets = {
      HYPERCRAWL_NATIVE_PROXY: "http://user:tOpS3cret@residential.example:8080",
      HYPERCRAWL_PROXIES: "http://user:pw1@a.example:1,http://user:pw2@b.example:2",
      HYPERCRAWL_CAPTCHA_API_KEY: "cap-fixture",
      HYPERCRAWL_RESIDENTIAL_PROXY: "http://user:resPass@res.example:9",
      DATABASE_URL: "postgres://dbuser:dbPassw0rd@db.example/hypercrawl",
    };
    const rendered = JSON.stringify(resolveCapabilities(secrets)) + formatCapabilities(resolveCapabilities(secrets)).join("\n");
    for (const leak of ["tOpS3cret", "pw1", "pw2", "cap-fixture", "resPass", "dbPassw0rd", "db.example"]) {
      expect(rendered).not.toContain(leak);
    }
  });
});

describe("formatCapabilities", () => {
  it("summarises armed and inert on the first two lines", () => {
    const lines = formatCapabilities(resolveCapabilities({ HYPERCRAWL_NATIVE_PROXY: "http://n" }));
    expect(lines[0]).toContain("capabilities armed:");
    expect(lines[0]).toContain("native-capture");
    expect(lines[1]).toContain("capabilities inert:");
    expect(lines[1]).toContain("rotation-pool");
  });

  it("emits one actionable hint per inert capability, naming the env keys", () => {
    const lines = formatCapabilities(resolveCapabilities({}));
    const hint = lines.find((l) => l.includes("rotation-pool is inert"));
    expect(hint).toContain("HYPERCRAWL_PROXIES");
    expect(hint).toContain("HYPERCRAWL_PROXY_TEMPLATE");
    // One hint line per inert capability, after the two summary lines.
    expect(lines.length).toBe(2 + resolveCapabilities({}).capabilities.length);
  });

  it("says 'none' rather than an empty list when nothing is inert", () => {
    const everything = resolveCapabilities({
      HYPERCRAWL_NATIVE_PROXY: "http://n",
      HYPERCRAWL_PROXIES: "http://a",
      HYPERCRAWL_CAPTCHA_API_KEY: "k",
      HYPERCRAWL_RESIDENTIAL_PROXY: "http://r",
      HYPERCRAWL_UNBLOCKER_API_KEY: "k",
      HYPERCRAWL_UNBLOCKER_PROVIDER: "brightdata",
      HYPERCRAWL_UNBLOCKER_ZONE: "hypercrawl_unlocker",
      DATABASE_URL: "postgres://d",
      HYPERCRAWL_BROWSER_NOSANDBOX: "1",
    });
    const lines = formatCapabilities(everything);
    expect(lines[1]).toBe("capabilities inert: none");
    expect(lines.length).toBe(2);
  });
});
