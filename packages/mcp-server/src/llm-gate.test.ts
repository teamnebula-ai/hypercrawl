import { describe, expect, it } from "vitest";
import { loadLlmRungs, type LlmRungs } from "./llm-gate.js";

// The gate names what is actually missing: the LLM code ships with every build
// (source checkout, serve chunks, the hypercrawl-mcp bin), so a module-not-found
// at load is the optional model SDK, which the user installs.
function notFound(specifier: string): Error {
  return Object.assign(new Error(`Cannot find module '${specifier}'`), { code: "MODULE_NOT_FOUND" });
}

describe("loadLlmRungs", () => {
  it("returns undefined with HYPERCRAWL_LLM off, without importing", () => {
    let imported = false;
    expect(loadLlmRungs({}, async () => { imported = true; return {} as LlmRungs; })).toBeUndefined();
    expect(imported).toBe(false);
  });

  it("names the missing model SDK and how to install it", async () => {
    const p = loadLlmRungs({ HYPERCRAWL_LLM: "1" }, async () => { throw notFound("@anthropic-ai/sdk"); });
    await expect(p).rejects.toThrow(/@anthropic-ai\/sdk/);
    await expect(loadLlmRungs({ HYPERCRAWL_LLM: "1" }, async () => { throw notFound("@anthropic-ai/sdk"); }))
      .rejects.toThrow(/npm install @anthropic-ai\/sdk/);
  });

  it("does not blame the private workspace packages for an unrelated missing module", async () => {
    const p = loadLlmRungs({ HYPERCRAWL_LLM: "1" }, async () => { throw notFound("./some-chunk.cjs"); });
    await expect(p).rejects.toThrow(/some-chunk\.cjs/);
    await expect(loadLlmRungs({ HYPERCRAWL_LLM: "1" }, async () => { throw notFound("./some-chunk.cjs"); }))
      .rejects.not.toThrow(/@hypercrawl\/agent, @hypercrawl\/toolgen\) are not installed/);
  });

  it("returns the loaded module when the import succeeds", async () => {
    const mod = { createGenerate: () => undefined } as unknown as LlmRungs;
    await expect(loadLlmRungs({ HYPERCRAWL_LLM: "1" }, async () => mod)).resolves.toBe(mod);
  });
});
