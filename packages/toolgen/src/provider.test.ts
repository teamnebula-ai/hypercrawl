import { describe, it, expect } from "vitest";
import { resolveToolgenClient } from "./provider.js";

describe("resolveToolgenClient", () => {
  it("returns an Anthropic client on the default (unset) provider when a key is present", () => {
    const c = resolveToolgenClient({ ANTHROPIC_API_KEY: "sk-test" });
    expect(c).toBeDefined();
    expect(typeof c!.complete).toBe("function");
  });

  it("treats an unknown provider value as anthropic", () => {
    const c = resolveToolgenClient({ HYPERCRAWL_LLM_PROVIDER: "claude", ANTHROPIC_API_KEY: "sk-test" });
    expect(c).toBeDefined();
    expect(typeof c!.complete).toBe("function");
  });

  it("returns a Hermes client when provider=hermes and HERMES_LLM_URL is set", () => {
    const c = resolveToolgenClient({
      HYPERCRAWL_LLM_PROVIDER: "hermes",
      HERMES_LLM_URL: "http://hermes.local",
    });
    expect(c).toBeDefined();
    expect(typeof c!.complete).toBe("function");
  });

  it("returns a Hermes client when provider=auto and HERMES_LLM_URL is set", () => {
    const c = resolveToolgenClient({
      HYPERCRAWL_LLM_PROVIDER: "auto",
      HERMES_LLM_URL: "http://hermes.local",
    });
    expect(c).toBeDefined();
    expect(typeof c!.complete).toBe("function");
  });

  it("falls back to Anthropic under auto when HERMES_LLM_URL is absent", () => {
    const c = resolveToolgenClient({
      HYPERCRAWL_LLM_PROVIDER: "auto",
      ANTHROPIC_API_KEY: "sk-test",
    });
    expect(c).toBeDefined();
    expect(typeof c!.complete).toBe("function");
  });

  it("returns undefined when nothing is configured", () => {
    expect(resolveToolgenClient({})).toBeUndefined();
  });
});
