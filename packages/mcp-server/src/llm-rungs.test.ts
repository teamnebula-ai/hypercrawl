import { describe, expect, it } from "vitest";
import { resolveToolgenClient } from "@hypercrawl/toolgen";
import { buildServerDeps, toolgenConfigured } from "./deps.js";

const matrix: Record<string, string | undefined>[] = [
  {},
  { ANTHROPIC_API_KEY: "k" },
  { HYPERCRAWL_LLM_PROVIDER: "anthropic" },
  { HYPERCRAWL_LLM_PROVIDER: "hermes" },
  { HYPERCRAWL_LLM_PROVIDER: "hermes", HERMES_LLM_URL: "http://shim.invalid" },
  { HYPERCRAWL_LLM_PROVIDER: "auto", HERMES_LLM_URL: "http://shim.invalid" },
  { HYPERCRAWL_LLM_PROVIDER: "auto" },
  { HYPERCRAWL_LLM_PROVIDER: "cursor" },
  { HYPERCRAWL_LLM_PROVIDER: "typo", ANTHROPIC_API_KEY: "k" },
  { HERMES_LLM_URL: "http://shim.invalid" },
];

describe("tool generation is an opt-in LLM rung", () => {
  it("is not wired with HYPERCRAWL_LLM off, even with a key", () => {
    expect(buildServerDeps({ ANTHROPIC_API_KEY: "k" }, { version: "test" }).generate).toBeUndefined();
    expect(buildServerDeps({ HYPERCRAWL_LLM: "0", ANTHROPIC_API_KEY: "k" }, { version: "test" }).generate).toBeUndefined();
  });

  it("is wired with HYPERCRAWL_LLM=1 and a backend, and not without one", () => {
    expect(buildServerDeps({ HYPERCRAWL_LLM: "1", ANTHROPIC_API_KEY: "k" }, { version: "test" }).generate).toBeTypeOf("function");
    expect(buildServerDeps({ HYPERCRAWL_LLM: "1" }, { version: "test" }).generate).toBeUndefined();
  });

  it("an injected generate always wins", () => {
    const generate = async () => ({ domain: "x", tools: [] }) as never;
    expect(buildServerDeps({}, { version: "test", generate }).generate).toBe(generate);
  });

  it.each(matrix)("decides 'configured' exactly like resolveToolgenClient (%o)", (env) => {
    expect(toolgenConfigured(env)).toBe(Boolean(resolveToolgenClient(env)));
  });
});
