import { describe, it, expect } from "vitest";
import { createAnthropicClient } from "./anthropic.js";

describe("createAnthropicClient", () => {
  it("returns an LlmClient with a complete() method", () => {
    const c = createAnthropicClient("sk-test");
    expect(typeof c.complete).toBe("function");
  });
});
