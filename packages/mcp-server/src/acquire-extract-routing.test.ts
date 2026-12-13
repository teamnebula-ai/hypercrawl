import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AcquireOutcome, RungResult } from "@hypercrawl/core";
import type { Registry } from "@hypercrawl/registry";
import type { Template, ToolDef } from "@hypercrawl/shared";
import type { DataAcquireDeps } from "./acquire-tool.js";
import { buildAcquireRunner, type ServerDeps } from "./index.js";

// Replace only the ladder seam: it calls the real extract rung (runExtract)
// and records what it returned.
const seams = vi.hoisted(() => ({ runDataAcquire: vi.fn() }));
vi.mock("./acquire-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./acquire-tool.js")>();
  return { ...actual, runDataAcquire: seams.runDataAcquire };
});

const outcome: AcquireOutcome = { tier: 2, via: "none", costUsd: 0, slotSeconds: 0, blocked: true, attempts: [] };

function tool(name: string, urlPattern: string, selectors: Record<string, string>): ToolDef {
  return {
    name,
    description: name,
    inputSchema: { type: "object", properties: {}, required: [] },
    _ghost_meta: {
      domain: "shop.test", url_pattern: urlPattern, type: "extract", version: 1,
      generated_at: "2026-12-01T00:00:00.000Z",
      selectors: Object.fromEntries(Object.entries(selectors).map(([f, s]) => [
        f, { primary: { method: "by_context", selector: s, confidence: 0.9 }, fallbacks: [] },
      ])),
    },
  };
}

function template(urlPattern: string, tools: ToolDef[]): Template {
  return {
    domain: "shop.test", url_pattern: urlPattern, template_version: "1.0.0", version: 1, hit_count: 0,
    created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z", tools,
  } as Template;
}

async function runExtractRung(templates: Template[], url: string, html: string): Promise<{ r: RungResult | null; fetches: number }> {
  let seen: RungResult | null | undefined;
  seams.runDataAcquire.mockImplementation(async (...args: unknown[]) => {
    const [u, , deps] = args as [string, unknown, DataAcquireDeps | undefined];
    if (!deps) return outcome;
    seen = await deps.runExtract!(u);
    return outcome;
  });
  let fetches = 0;
  const deps = {
    registry: { findApiTemplate: vi.fn(async () => null), findByDomain: vi.fn(async () => templates) } as unknown as Registry,
    tenantId: "t", version: "test", emitAcquireMetric: vi.fn(),
    fetchHtml: async () => { fetches++; return html; },
  } as unknown as ServerDeps;
  await buildAcquireRunner(deps)(url);
  return { r: seen ?? null, fetches };
}

const DETAIL = `<main><h1 class="name">Blue Widget</h1><span class="price">$5</span></main>`;

describe("acquire extract rung: tool selection", () => {
  beforeEach(() => seams.runDataAcquire.mockReset());

  it("prefers the template whose url_pattern matches the path over the first domain tool", async () => {
    const list = tool("list", "shop.test/search", { results: "li.result" });
    const detail = tool("detail", "shop.test/item/123", { name: "h1.name", price: "span.price" });
    const { r, fetches } = await runExtractRung(
      [template("shop.test/search", [list]), template("shop.test/item/123", [detail])],
      "https://shop.test/item/987", DETAIL,
    );
    expect(r?.data).toEqual({ name: ["Blue Widget"], price: ["$5"] });
    expect(fetches).toBe(1);
  });

  it("falls back to the next tool when the best one mostly fails, fetching the page once", async () => {
    const stale = tool("stale", "shop.test/item/1", { name: "h1.title", price: "b.cost", sku: "i.sku" });
    const other = tool("other", "shop.test/elsewhere", { name: "h1.name", price: "span.price" });
    const { r, fetches } = await runExtractRung(
      [template("shop.test/item/1", [stale]), template("shop.test/elsewhere", [other])],
      "https://shop.test/item/2", DETAIL,
    );
    expect(r?.data).toEqual({ name: ["Blue Widget"], price: ["$5"] });
    expect(fetches).toBe(1);
  });

  it("skips the rung when no tool resolves most of its fields", async () => {
    const stale = tool("stale", "shop.test/item/1", { a: "b.x", b: "i.y", c: "h1.name" });
    const { r } = await runExtractRung([template("shop.test/item/1", [stale])], "https://shop.test/item/2", DETAIL);
    expect(r).toBeNull();
  });

  it("skips the rung when the domain has no extract tool", async () => {
    const { r, fetches } = await runExtractRung([], "https://shop.test/item/2", DETAIL);
    expect(r).toBeNull();
    expect(fetches).toBe(0);
  });
});
