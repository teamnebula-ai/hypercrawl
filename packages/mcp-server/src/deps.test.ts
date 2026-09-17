import { describe, it, expect, vi } from "vitest";
import { Registry } from "@hypercrawl/registry";
import { buildServerDeps } from "./deps.js";
import { runWithTenant } from "./tenant-context.js";

describe("buildServerDeps", () => {
  it("builds crawl pacing from the injected environment", () => {
    const deps = buildServerDeps(
      { HYPERCRAWL_CRAWL_DELAY_MS: "250", HYPERCRAWL_CRAWL_JITTER_MS: "0" },
      { version: "test" }
    );

    expect(deps.crawlThrottle).toBeDefined();
  });

  it("paces by default, so an unconfigured deployment is still polite", () => {
    // The whole point of the PR is that the crawler can hammer one host. Left
    // opt-in that stayed true everywhere unless someone set an env var.
    expect(buildServerDeps({}, { version: "test" }).crawlThrottle).toBeDefined();
  });

  it("lets a deployment turn pacing off explicitly", () => {
    expect(
      buildServerDeps({ HYPERCRAWL_CRAWL_DELAY_MS: "0" }, { version: "test" }).crawlThrottle,
    ).toBeUndefined();
  });

  it("keeps a session-aware renderer inside the recovery pipeline", async () => {
    const renderHtml = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("navigation timeout"), { name: "TimeoutError" }))
      .mockResolvedValueOnce("<html><h1>Company</h1></html>");
    const deps = buildServerDeps({ HYPERCRAWL_RESIDENTIAL_PROXY: "http://proxy.example:8080" }, {
      version: "1", renderHtml,
    });
    const result = await deps.fetchPage!("https://example.com", { backend: "puppeteer", headless: true });
    expect(result).toEqual({ html: "<html><h1>Company</h1></html>", blocked: false, via: "residential" });
    expect(renderHtml).toHaveBeenNthCalledWith(1, "https://example.com", { backend: "puppeteer", headless: true });
    expect(renderHtml).toHaveBeenNthCalledWith(2, "https://example.com", {
      backend: "puppeteer", headless: true, proxy: "http://proxy.example:8080",
    });
  });
  it("resolves the request tenant from the ALS context, else the process default", async () => {
    const deps = buildServerDeps({ HYPERCRAWL_TENANT_ID: "default-t" }, { version: "1" });
    expect(deps.tenantId).toBe("default-t"); // no request context
    await runWithTenant("req-tenant", async () => {
      expect(deps.tenantId).toBe("req-tenant"); // per-request override
    });
    expect(deps.tenantId).toBe("default-t"); // cleared after the request
  });

  it("builds the default deps: registry + fetchHtml + version + tenant, generate gated on the API key", () => {
    // No DATABASE_URL needed — the default Registry() binds the db lazily.
    const deps = buildServerDeps({}, { version: "1.2.3" });
    expect(deps.version).toBe("1.2.3");
    expect(deps.registry).toBeInstanceOf(Registry);
    expect(typeof deps.fetchHtml).toBe("function");
    // P0: tenant defaults to 'local' at the boundary.
    expect(deps.tenantId).toBe("local");
    // No ANTHROPIC_API_KEY in this env -> generate omitted.
    expect(deps.generate).toBeUndefined();
  });

  it("defaults tenant from HYPERCRAWL_TENANT_ID when set", () => {
    const deps = buildServerDeps({ HYPERCRAWL_TENANT_ID: "acme" }, { version: "1.0.0" });
    expect(deps.tenantId).toBe("acme");
  });

  it("wires generate when ANTHROPIC_API_KEY is present", () => {
    const deps = buildServerDeps({ ANTHROPIC_API_KEY: "sk-test" }, { version: "1.0.0" });
    expect(typeof deps.generate).toBe("function");
  });

  it("honors injected overrides (registry / tenantId / fetchHtml / generate / getCookies / runAgent)", () => {
    const registry = new Registry();
    const fetchHtml = async () => "<html></html>";
    const generate = async () => ({}) as never;
    const getCookies = async () => [];
    const runAgent = async () => ({}) as never;
    const deps = buildServerDeps(
      {},
      { version: "9.9.9", registry, tenantId: "injected", fetchHtml, generate, getCookies, runAgent },
    );
    expect(deps.registry).toBe(registry);
    expect(deps.tenantId).toBe("injected");
    expect(deps.fetchHtml).toBe(fetchHtml);
    expect(deps.generate).toBe(generate);
    expect(deps.getCookies).toBe(getCookies);
    expect(deps.runAgent).toBe(runAgent);
  });

  it("omits optional deps that were not provided", () => {
    const deps = buildServerDeps({}, { version: "1.0.0" });
    expect("getCookies" in deps).toBe(false);
    expect("runAgent" in deps).toBe(false);
  });
});
