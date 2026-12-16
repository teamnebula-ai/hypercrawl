import { describe, expect, it } from "vitest";
import { hostAllowed, hostHeaderName, isHealthProbe, isJsonContentType, loadHostGuardConfig, originAllowed } from "./http-guard.js";

const req = (headers: Record<string, string>) => ({ headers }) as never;

describe("Host allowlist (DNS rebinding)", () => {
  const cfg = loadHostGuardConfig({ HYPERCRAWL_PUBLIC_URL: "https://crawl.example.com", HYPERCRAWL_ALLOWED_HOSTS: "api.example.org, https://other.example.net:8443" }, "0.0.0.0");

  it.each(["localhost:8080", "127.0.0.1:8080", "[::1]:8080", "localhost", "crawl.example.com", "CRAWL.example.com:443", "api.example.org", "other.example.net"])(
    "accepts Host %s", (host) => { expect(hostAllowed(req({ host }), cfg)).toBe(true); });

  it.each(["attacker.example:8080", "127.0.0.1.nip.io", "0.0.0.0:8080", "crawl.example.com.attacker.example", "localhost@evil", ""])(
    "refuses Host %s", (host) => { expect(hostAllowed(req(host ? { host } : {}), cfg)).toBe(false); });

  it("adds a specific bind host but never a wildcard", () => {
    expect(hostAllowed(req({ host: "10.0.0.5:8080" }), loadHostGuardConfig({}, "10.0.0.5"))).toBe(true);
    expect(hostAllowed(req({ host: "0.0.0.0:8080" }), loadHostGuardConfig({}, "0.0.0.0"))).toBe(false);
  });

  it("HYPERCRAWL_ALLOWED_HOSTS=* opts out of the Host check", () => {
    expect(hostAllowed(req({ host: "anything.example" }), loadHostGuardConfig({ HYPERCRAWL_ALLOWED_HOSTS: "*" }))).toBe(true);
  });

  it("parses Host header names", () => {
    expect(hostHeaderName("[::1]:3000")).toBe("::1");
    expect(hostHeaderName("Example.COM.")).toBe("example.com");
    expect(hostHeaderName("a/b")).toBeNull();
  });
});

describe("Origin allowlist (cross-site requests)", () => {
  const cfg = loadHostGuardConfig({ HYPERCRAWL_PUBLIC_URL: "https://crawl.example.com" });

  it("accepts non-browser requests without Origin", () => {
    expect(originAllowed(req({ host: "localhost" }), cfg)).toBe(true);
  });

  it.each(["http://localhost:3000", "http://127.0.0.1:8080", "https://crawl.example.com"])("accepts Origin %s", (origin) => {
    expect(originAllowed(req({ origin }), cfg)).toBe(true);
  });

  it.each(["https://evil.example", "null", "chrome-extension://abc", "file://", "http://localhost.evil.example"])("refuses Origin %s", (origin) => {
    expect(originAllowed(req({ origin }), cfg)).toBe(false);
  });

  it("with the Host check off still requires same-origin", () => {
    const any = loadHostGuardConfig({ HYPERCRAWL_ALLOWED_HOSTS: "*" });
    expect(originAllowed(req({ host: "box.example:8080", origin: "http://box.example:8080" }), any)).toBe(true);
    expect(originAllowed(req({ host: "box.example:8080", origin: "https://evil.example" }), any)).toBe(false);
  });
});

describe("Collector extension origin", () => {
  const origin = "chrome-extension://pfkfbmkdpjfaeeleebiggmainkhijdlb";
  const save = (headers: Record<string, string> = {}, url = "/v1/sessions") => ({ url, headers: { host: "crawl.example.com", origin, authorization: "Bearer hc_fixture", ...headers } }) as never;
  const cfg = loadHostGuardConfig({ HYPERCRAWL_PUBLIC_URL: "https://crawl.example.com" });

  it("reaches the /v1/ API with a key, also with the Host check off", () => {
    expect(originAllowed(save(), cfg)).toBe(true);
    expect(originAllowed(save({}, "/v1/datasets"), loadHostGuardConfig({ HYPERCRAWL_ALLOWED_HOSTS: "*" }))).toBe(true);
  });

  it("is refused without a key, outside /v1/, or when the origin is not an extension's", () => {
    expect(originAllowed(save({ authorization: "" }), cfg)).toBe(false);
    for (const url of ["/mcp", "/crawl", "/live/x", "/v1", "/"]) expect(originAllowed(save({}, url), cfg), url).toBe(false);
    for (const bad of ["chrome-extension://abc", `${origin}.evil.example`, `${origin}/x`, "https://pfkfbmkdpjfaeeleebiggmainkhijdlb", "moz-extension://pfkfbmkdpjfaeeleebiggmainkhijdlb"]) {
      expect(originAllowed(save({ origin: bad }), cfg), bad).toBe(false);
    }
  });

  it("must be listed when ids are configured, and always when keys are not checked", () => {
    const listed = { HYPERCRAWL_EXTENSION_IDS: "abcdefghijklmnopabcdefghijklmnop, pfkfbmkdpjfaeeleebiggmainkhijdlb" };
    expect(originAllowed(save(), loadHostGuardConfig(listed))).toBe(true);
    expect(originAllowed(save(), loadHostGuardConfig({ HYPERCRAWL_EXTENSION_IDS: "abcdefghijklmnopabcdefghijklmnop" }))).toBe(false);
    expect(originAllowed(save(), loadHostGuardConfig({ HYPERCRAWL_AUTH_DISABLED: "1" }))).toBe(false);
    expect(originAllowed(save(), loadHostGuardConfig({ ...listed, HYPERCRAWL_AUTH_DISABLED: "1" }))).toBe(true);
  });
});

describe("Content-Type and health probes", () => {
  it("recognizes JSON content types", () => {
    expect(isJsonContentType("application/json")).toBe(true);
    expect(isJsonContentType("Application/JSON; charset=utf-8")).toBe(true);
    expect(isJsonContentType("text/plain")).toBe(false);
    expect(isJsonContentType(undefined)).toBe(false);
  });

  it("exempts only GET/HEAD health probes from the Host check", () => {
    expect(isHealthProbe({ method: "GET", url: "/health" } as never)).toBe(true);
    expect(isHealthProbe({ method: "GET", url: "/v1/healthz?x=1" } as never)).toBe(true);
    expect(isHealthProbe({ method: "POST", url: "/health" } as never)).toBe(false);
    expect(isHealthProbe({ method: "GET", url: "/mcp" } as never)).toBe(false);
  });
});
