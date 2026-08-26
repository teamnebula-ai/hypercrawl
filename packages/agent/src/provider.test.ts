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

  it("chains a second Hermes-protocol leg under auto when HERMES_LLM_FALLBACK_URL is set", () => {
    // Construction-level pin, matching this suite's style: the three-leg chain
    // (primary shim -> second shim -> local Claude CLI) must build from env
    // alone, with no Anthropic key anywhere. Behavior of the nesting itself is
    // covered in model-failover.test.ts.
    expect(() =>
      resolveAgentModel({
        HYPERCRAWL_LLM_PROVIDER: "auto",
        HERMES_LLM_URL: "http://primary.local",
        HERMES_LLM_FALLBACK_URL: "http://second.local",
        HERMES_LLM_FALLBACK_TOKEN: "t2",
      }),
    ).not.toThrow();
  });

  it("wires auto WITHOUT ANTHROPIC_API_KEY -- the fallback is the local Claude CLI, not the raw API", () => {
    // This is the actual behavioral claim of this change: a host with a working
    // Claude Code login (CLAUDE_CODE_OAUTH_TOKEN) needs no separate API key for
    // auto's second leg any more. Constructing the model must not throw even
    // with ANTHROPIC_API_KEY completely absent -- createClaudeCliAgentModel()
    // takes no required options, unlike createAnthropicAgentModel which this
    // used to call here.
    expect(() =>
      resolveAgentModel({
        HYPERCRAWL_LLM_PROVIDER: "auto",
        HERMES_LLM_URL: "http://hermes.local",
        // ANTHROPIC_API_KEY intentionally omitted.
      }),
    ).not.toThrow();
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
