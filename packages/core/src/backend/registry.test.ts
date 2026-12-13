import { describe, it, expect } from "vitest";
import { resolveBackend, getBackend } from "./registry.js";

/**
 * resolveBackend is the single precedence point a job's backend is chosen at, mirroring
 * stealthEnabled / resolveProxyUrl: an explicit option wins, else HYPERCRAWL_BACKEND env,
 * else the unchanged default "playwright". We pass an injected `env` (the function's second
 * arg) rather than mutating process.env so the tests stay pure and order-independent.
 */
describe("resolveBackend", () => {
  it("returns the explicit option when given (highest precedence)", () => {
    // Explicit beats env: even with the env asking for playwright, an explicit puppeteer wins.
    expect(resolveBackend("puppeteer", { HYPERCRAWL_BACKEND: "playwright" })).toBe("puppeteer");
    expect(resolveBackend("playwright", { HYPERCRAWL_BACKEND: "puppeteer" })).toBe("playwright");
  });

  it("reads HYPERCRAWL_BACKEND=playwright when no option is given", () => {
    expect(resolveBackend(undefined, { HYPERCRAWL_BACKEND: "playwright" })).toBe("playwright");
  });

  it("refuses HYPERCRAWL_BACKEND=puppeteer loudly instead of routing crawls onto it", () => {
    expect(() => resolveBackend(undefined, { HYPERCRAWL_BACKEND: "puppeteer" })).toThrow(/no longer supported/);
  });

  it("defaults to playwright when neither option nor env is set", () => {
    expect(resolveBackend(undefined, {})).toBe("playwright");
    // Calling with no args at all also defaults (reads process.env, which lacks the var here).
    const prior = process.env.HYPERCRAWL_BACKEND;
    delete process.env.HYPERCRAWL_BACKEND;
    try {
      expect(resolveBackend()).toBe("playwright");
    } finally {
      if (prior !== undefined) process.env.HYPERCRAWL_BACKEND = prior;
    }
  });

  it("ignores an unrecognized HYPERCRAWL_BACKEND value and uses the default", () => {
    // Only "puppeteer"/"playwright" are honored; anything else (typo, "chromium", "") is ignored
    // rather than throwing, so a bad deploy env can never silently route onto a phantom backend.
    expect(resolveBackend(undefined, { HYPERCRAWL_BACKEND: "selenium" })).toBe("playwright");
    expect(resolveBackend(undefined, { HYPERCRAWL_BACKEND: "" })).toBe("playwright");
    expect(resolveBackend(undefined, { HYPERCRAWL_BACKEND: "Puppeteer" })).toBe("playwright"); // case-sensitive
  });
});

/**
 * getBackend maps a resolved id to a singleton backend instance whose `id` matches the
 * lookup key. Both real backends are constructed at module load (stateless singletons), so
 * this asserts the wiring without launching anything.
 */
describe("getBackend", () => {
  it("returns the backend whose id matches the requested id", () => {
    expect(getBackend("playwright").id).toBe("playwright");
    expect(getBackend("puppeteer").id).toBe("puppeteer");
  });

  it("returns the same singleton instance across calls (reused per id)", () => {
    expect(getBackend("playwright")).toBe(getBackend("playwright"));
    expect(getBackend("puppeteer")).toBe(getBackend("puppeteer"));
    // Different ids resolve to different instances.
    expect(getBackend("playwright")).not.toBe(getBackend("puppeteer"));
  });

  it("exposes the BrowserBackend contract surface on each instance", () => {
    for (const id of ["playwright", "puppeteer"] as const) {
      const backend = getBackend(id);
      expect(typeof backend.open).toBe("function");
      expect(typeof backend.executablePath).toBe("function");
    }
  });
});
