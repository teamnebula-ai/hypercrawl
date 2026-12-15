import { describe, it, expect } from "vitest";
import { anthropicUsdCost, createAnthropicClient } from "./anthropic.js";

describe("createAnthropicClient", () => {
  it("returns an LlmClient with a complete() method", () => {
    const c = createAnthropicClient("sk-test");
    expect(typeof c.complete).toBe("function");
  });

  it("meters usage: completeWithUsage reports USD for the tokens used", () => {
    const c = createAnthropicClient("sk-test");
    expect(typeof c.completeWithUsage).toBe("function");
    // $3 / MTok in, $15 / MTok out (the default Sonnet price the agent uses too).
    expect(anthropicUsdCost({ input_tokens: 1_000_000, output_tokens: 0 })).toBeCloseTo(3);
    expect(anthropicUsdCost({ input_tokens: 10_000, output_tokens: 2_000 })).toBeCloseTo(0.06);
    expect(anthropicUsdCost(undefined)).toBe(0);
  });
});
