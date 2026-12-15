import { describe, it, expect } from "vitest";
import { describeConfig, loadEnvConfig, llmEnabled } from "./config.js";

describe("HYPERCRAWL_LLM (LLM rungs opt-in)", () => {
  it("is declared in the llm group and defaults to 0", () => {
    const entry = describeConfig().find((d) => d.name === "HYPERCRAWL_LLM");
    expect(entry).toMatchObject({ group: "llm", default: "0", secret: false });
    expect((loadEnvConfig({}).values as Record<string, unknown>).HYPERCRAWL_LLM).toBe(false);
  });

  it("is off unless explicitly turned on, whatever credentials are present", () => {
    expect(llmEnabled({})).toBe(false);
    expect(llmEnabled({ HYPERCRAWL_LLM: "0" })).toBe(false);
    expect(llmEnabled({ HYPERCRAWL_LLM: "" })).toBe(false);
    expect(llmEnabled({ ANTHROPIC_API_KEY: "sk-x", HYPERCRAWL_LLM_PROVIDER: "anthropic" })).toBe(false);
    expect(llmEnabled({ HYPERCRAWL_VISION_PROVIDER: "claude-cli" })).toBe(false);
    expect(llmEnabled({ HYPERCRAWL_LLM: "1" })).toBe(true);
    expect(llmEnabled({ HYPERCRAWL_LLM: " true " })).toBe(true);
  });

  it("treats an invalid value as off and reports it", () => {
    expect(llmEnabled({ HYPERCRAWL_LLM: "maybe" })).toBe(false);
    expect(loadEnvConfig({ HYPERCRAWL_LLM: "maybe" }).issues.map((i) => i.name)).toContain("HYPERCRAWL_LLM");
  });
});
