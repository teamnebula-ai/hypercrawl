import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { TOOLSETS, routeToolCall } from "../../../packages/mcp-server/src/toolsets.js";
import { listSurface, parseArgs, routedTarget, scoreChoice, type Prompt } from "./score.js";
import { measureSurfaces } from "./schema-size.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const prompts = JSON.parse(fs.readFileSync(path.join(here, "prompts.json"), "utf8")) as { prompts: Prompt[] };

describe("tool-selection fixture", () => {
  it("has 50 prompts with unique ids", () => {
    expect(prompts.prompts).toHaveLength(50);
    expect(new Set(prompts.prompts.map((p) => p.id)).size).toBe(50);
  });

  it("every expected verb call is on the default surface and routes", () => {
    for (const p of prompts.prompts) {
      expect({ id: p.id, listed: TOOLSETS.verbs!.includes(p.verbs.tool) }).toEqual({ id: p.id, listed: true });
      const target = routedTarget(p.verbs.tool, p.verbs.args ?? {});
      expect({ id: p.id, target }).toEqual({ id: p.id, target: expect.stringMatching(/^hypercrawl_/) });
    }
  });

  it("every expected core call is on the core surface, routes to the same tool, or is null when core cannot reach it", () => {
    for (const p of prompts.prompts) {
      if (p.core === null) continue;
      expect({ id: p.id, listed: TOOLSETS.core!.includes(p.core.tool) }).toEqual({ id: p.id, listed: true });
      expect({ id: p.id, target: routedTarget(p.core.tool, p.core.args ?? {}) })
        .toEqual({ id: p.id, target: routedTarget(p.verbs.tool, p.verbs.args ?? {}) });
    }
  });

  it("covers all 8 verbs", () => {
    const verbs = new Set(prompts.prompts.map((p) => p.verbs.tool));
    for (const v of TOOLSETS.verbs!.filter((n) => n !== "hypercrawl_linkedin_read")) expect(verbs.has(v)).toBe(true);
  });
});

describe("scorer", () => {
  const p: Prompt = { id: "x", prompt: "", verbs: { tool: "hypercrawl_read", args: {} }, core: { tool: "hypercrawl_crawl", args: {} } };

  it("scores by routed legacy tool, so defaults and inferred kinds count", () => {
    expect(scoreChoice(p, "verbs", { name: "hypercrawl_read", input: { url: "https://e.test", mode: "page" } })).toEqual({ tool: true, target: true });
    expect(scoreChoice(p, "verbs", { name: "hypercrawl_read", input: { url: "https://e.test", mode: "site" } })).toEqual({ tool: true, target: false });
    expect(scoreChoice(p, "verbs", { name: "hypercrawl_data", input: {} })).toEqual({ tool: false, target: false });
    expect(scoreChoice(p, "core", { name: "hypercrawl_crawl", input: { url: "https://e.test" } })).toEqual({ tool: true, target: true });
    expect(scoreChoice(p, "verbs", undefined)).toEqual({ tool: false, target: false });
    expect(scoreChoice({ ...p, core: null }, "core", { name: "hypercrawl_crawl", input: {} })).toEqual({ tool: false, target: false });
  });

  it("routedTarget passes legacy names through and resolves facades", () => {
    expect(routedTarget("hypercrawl_map", {})).toBe("hypercrawl_map");
    expect(routedTarget("hypercrawl_session", { action: "list", kind: "account" })).toBe("hypercrawl_account_list");
    expect(routedTarget("hypercrawl_session", { action: "nope" })).toBeUndefined();
    expect(routeToolCall("hypercrawl_status", {})).toBeDefined();
  });

  it("refuses to spend without a budget or a key", () => {
    expect(parseArgs(["--surface", "verbs"], {})).toEqual({ error: expect.stringMatching(/--max-usd/) });
    expect(parseArgs(["--max-usd", "0.5"], {})).toEqual({ error: expect.stringMatching(/ANTHROPIC_API_KEY/) });
    expect(parseArgs(["--max-usd", "abc"], { ANTHROPIC_API_KEY: "k" })).toEqual({ error: expect.stringMatching(/--max-usd/) });
    expect(parseArgs(["--max-usd", "0.5", "--surface", "core"], { ANTHROPIC_API_KEY: "k" }))
      .toMatchObject({ maxUsd: 0.5, surfaces: ["core"] });
    expect(parseArgs(["--max-usd", "0.5"], { ANTHROPIC_API_KEY: "k" })).toMatchObject({ surfaces: ["core", "verbs"] });
  });

  it("lists a surface as tool definitions", async () => {
    const tools = await listSurface("verbs");
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOLSETS.verbs!].sort());
    expect(tools[0]).toHaveProperty("input_schema");
  });
});

describe("offline proxy metric", () => {
  it("reports tool count and approximate schema tokens per surface", async () => {
    const m = await measureSurfaces(["core", "verbs"]);
    expect(m.verbs!.tools).toBe(9);
    expect(m.verbs!.approxTokens).toBe(Math.ceil(m.verbs!.bytes / 4));
    expect(m.core!.tools).toBe(11);
    expect(m.verbs!.capabilities).toBeGreaterThan(m.core!.capabilities);
  });
});
