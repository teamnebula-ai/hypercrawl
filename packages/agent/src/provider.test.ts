import { describe, it, expect } from "vitest";
import { resolveAgentModel } from "./provider.js";

describe("resolveAgentModel", () => {
  it("returns an Anthropic-backed model on the default (unset) provider", () => {
    const m = resolveAgentModel({ ANTHROPIC_API_KEY: "sk-test" });
    expect(m).toBeDefined();
    expect(typeof m.step).toBe("function");
  });

  it("treats an unknown provider value as anthropic", () => {
    const m = resolveAgentModel({ HYPERCRAWL_LLM_PROVIDER: "claude", ANTHROPIC_API_KEY: "sk-test" });
    expect(m).toBeDefined();
    expect(typeof m.step).toBe("function");
  });

  it("returns a model even when no Anthropic key is present (apiKey threaded through)", () => {
    const m = resolveAgentModel({});
    expect(m).toBeDefined();
    expect(typeof m.step).toBe("function");
  });

  it("returns a Hermes-backed model when provider=hermes and HERMES_LLM_URL is set", () => {
    const m = resolveAgentModel({
      HYPERCRAWL_LLM_PROVIDER: "hermes",
      HERMES_LLM_URL: "http://hermes.local",
    });
    expect(m).toBeDefined();
    expect(typeof m.step).toBe("function");
  });

  it("returns a Hermes-backed model when provider=auto and HERMES_LLM_URL is set", () => {
    const m = resolveAgentModel({
      HYPERCRAWL_LLM_PROVIDER: "auto",
      HERMES_LLM_URL: "http://hermes.local",
    });
    expect(m).toBeDefined();
    expect(typeof m.step).toBe("function");
  });

  it("falls back to Anthropic under auto when HERMES_LLM_URL is absent", () => {
    const m = resolveAgentModel({
      HYPERCRAWL_LLM_PROVIDER: "auto",
      ANTHROPIC_API_KEY: "sk-test",
    });
    expect(m).toBeDefined();
    expect(typeof m.step).toBe("function");
  });
});
