import { describe, it, expect } from "vitest";
import { getSerpProvider, searchBudgetFromEnv } from "./serp.js";

describe("provider lookup", () => {
  it("does not resolve inherited object names as providers", () => {
    // `constructor`, `toString` and `__proto__` are inherited from Object.prototype.
    // A lookup that followed the prototype chain returned a non-provider value.
    expect(getSerpProvider("constructor")).toBeUndefined();
    expect(getSerpProvider("toString")).toBeUndefined();
    expect(getSerpProvider("__proto__")).toBeUndefined();
  });

  it("still resolves the real providers", () => {
    expect(getSerpProvider("duckduckgo")?.id).toBe("duckduckgo");
  });
});

describe("search budget parsing", () => {
  it("rejects fractional values below one millisecond and keeps whole values", () => {
    const fallback = searchBudgetFromEnv({});
    expect(searchBudgetFromEnv({ HYPERCRAWL_SEARCH_BUDGET_MS: "0.5" }).totalMs).toBe(fallback.totalMs);
    expect(searchBudgetFromEnv({ HYPERCRAWL_SEARCH_BUDGET_MS: "2500.9" }).totalMs).toBe(2500);
  });
});
