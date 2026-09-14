import { describe, it, expect, vi } from "vitest";
import { Registry } from "@hypercrawl/registry";
import { buildServerDeps } from "./deps.js";
import { runWithTenant } from "./tenant-context.js";

describe("buildServerDeps", () => {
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

  it("honors injected overrides (registry / tenantId / fetchHtml / generate / auth / runAgent)", () => {
    const registry = new Registry();
    const fetchHtml = async () => "<html></html>";
    const generate = async () => ({}) as never;
    const getCookies = async () => [];
    const resolveStorageState = async () => ({ cookies: [], origins: [] });
    const runAgent = async () => ({}) as never;
    const deps = buildServerDeps(
      {},
      {
        version: "9.9.9",
        registry,
        tenantId: "injected",
        fetchHtml,
        generate,
        getCookies,
        resolveStorageState,
        runAgent,
      },
    );
    expect(deps.registry).toBe(registry);
    expect(deps.tenantId).toBe("injected");
    expect(deps.fetchHtml).toBe(fetchHtml);
    expect(deps.generate).toBe(generate);
    expect(deps.getCookies).toBe(getCookies);
    expect(deps.resolveStorageState).toBe(resolveStorageState);
    expect(deps.runAgent).toBe(runAgent);
  });

  it("omits optional deps that were not provided", () => {
    const deps = buildServerDeps({}, { version: "1.0.0" });
    expect("getCookies" in deps).toBe(false);
    expect("resolveStorageState" in deps).toBe(false);
    expect("runAgent" in deps).toBe(false);
  });
});
