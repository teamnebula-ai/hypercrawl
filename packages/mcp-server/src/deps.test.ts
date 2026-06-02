import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, Registry } from "@hypercrawl/registry";
import { buildServerDeps } from "./deps.js";

const dir = mkdtempSync(join(tmpdir(), "hc-deps-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("buildServerDeps", () => {
  it("builds the default deps: registry + fetchHtml + version, generate gated on the API key", () => {
    const deps = buildServerDeps({ HYPERCRAWL_DATA_DIR: join(dir, "d1") }, { version: "1.2.3" });
    expect(deps.version).toBe("1.2.3");
    expect(deps.registry).toBeInstanceOf(Registry);
    expect(typeof deps.fetchHtml).toBe("function");
    // No ANTHROPIC_API_KEY in this env -> generate omitted.
    expect(deps.generate).toBeUndefined();
  });

  it("wires generate when ANTHROPIC_API_KEY is present", () => {
    const deps = buildServerDeps(
      { HYPERCRAWL_DATA_DIR: join(dir, "d2"), ANTHROPIC_API_KEY: "sk-test" },
      { version: "1.0.0" },
    );
    expect(typeof deps.generate).toBe("function");
  });

  it("honors injected overrides (registry / fetchHtml / generate / getCookies / runAgent)", () => {
    const registry = new Registry(openDb(":memory:"));
    const fetchHtml = async () => "<html></html>";
    const generate = async () => ({}) as never;
    const getCookies = async () => [];
    const runAgent = async () => ({}) as never;
    const deps = buildServerDeps(
      {},
      { version: "9.9.9", registry, fetchHtml, generate, getCookies, runAgent },
    );
    expect(deps.registry).toBe(registry);
    expect(deps.fetchHtml).toBe(fetchHtml);
    expect(deps.generate).toBe(generate);
    expect(deps.getCookies).toBe(getCookies);
    expect(deps.runAgent).toBe(runAgent);
  });

  it("omits optional deps that were not provided", () => {
    const deps = buildServerDeps({ HYPERCRAWL_DATA_DIR: join(dir, "d3") }, { version: "1.0.0" });
    expect("getCookies" in deps).toBe(false);
    expect("runAgent" in deps).toBe(false);
  });
});
