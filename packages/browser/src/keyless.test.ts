import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as browser from "@hypercrawl/browser";
import * as agent from "@hypercrawl/agent";

const SRC = dirname(fileURLToPath(import.meta.url));

describe("@hypercrawl/browser is the keyless act core", () => {
  it("exports the driver, tool contract, guard and application filler", () => {
    for (const name of [
      "createDriver",
      "createPlaywrightDriver",
      "createPlaywrightDriverPage",
      "createPuppeteerDriver",
      "createGuard",
      "isToolType",
      "ALL_TOOL_TYPES",
      "defaultAllowActions",
      "executeApplication",
      "detectFormActionViaPage",
    ]) {
      expect(typeof (browser as Record<string, unknown>)[name], name).not.toBe("undefined");
    }
  });

  it("never imports a model SDK or the LLM package", () => {
    const files = readdirSync(SRC).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const text = readFileSync(join(SRC, f), "utf8");
      expect(text, f).not.toMatch(/from "@anthropic-ai\/sdk"|from "@hypercrawl\/(agent|toolgen)"/);
    }
  });

  it("is re-exported unchanged by @hypercrawl/agent", () => {
    expect(agent.createDriver).toBe(browser.createDriver);
    expect(agent.executeApplication).toBe(browser.executeApplication);
    expect(agent.ALL_TOOL_TYPES).toBe(browser.ALL_TOOL_TYPES);
  });
});
