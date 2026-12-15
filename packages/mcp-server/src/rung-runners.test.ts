/**
 * @hypercrawl/mcp-server — rung-runners.test.ts
 *
 * Pure normalization + classification (no browser/LLM/DB). Covers each rung's
 * native result → RungResult mapping and classifyOutcome's F3 flake rule + F5
 * intent-aware success/failure split.
 */

import { describe, it, expect } from "vitest";
import type { AcquireResult, ExtractResult } from "@hypercrawl/core";
import type { AgentResult, VisionLoopResult } from "@hypercrawl/agent";
import {
  normalizeWaterfall,
  normalizeExtract,
  normalizeAgent,
  normalizeVision,
  normalizePlatform,
  normalizeSomRung,
  classifyOutcome,
  isTransientAgentStop,
} from "./rung-runners.js";

describe("normalizeWaterfall", () => {
  it("maps a text-verified result through with its confidence", () => {
    const r: AcquireResult = { source: "text-verified", data: { match: "Acme" }, confidence: 0.6, markdown: "# p" };
    const out = normalizeWaterfall(r, {});
    expect(out.via).toBe("text-verified");
    expect(out.data).toEqual({ match: "Acme" });
    expect(out.confidence).toBe(0.6);
  });

  it("maps api-replay data through with source as via", () => {
    const r: AcquireResult = { source: "api-replay", data: { price: 9 } };
    expect(normalizeWaterfall(r)).toEqual({
      via: "api-replay",
      data: { price: 9 },
      markdown: undefined,
      costUsd: 0,
      slotSeconds: 0,
    });
  });

  // W4: this used to pass a content-free `{a:1}` record through as data. Only
  // RELEVANT embedded records become data now.
  it("uses only relevant embedded records as data when there is no top-level data", () => {
    const product = { "@type": "Product", name: "Red Widget", sku: "RW-1", offers: { price: 9.5 } };
    const r: AcquireResult = {
      source: "hydration",
      embedded: [
        { source: "json-ld", data: { "@type": "BreadcrumbList", itemListElement: [] } },
        { source: "json-ld", data: { "@type": "WebSite", name: "Shop", url: "https://shop.test" } },
        { source: "json-ld", data: product },
      ],
      markdown: "# page",
    };
    const out = normalizeWaterfall(r, {});
    expect(out.via).toBe("hydration");
    expect(out.data).toEqual([{ source: "json-ld", data: product }]);
    expect(out.markdown).toBe("# page");
  });

  it("prefers the waterfall's own `relevant` list", () => {
    const rel = [{ source: "json-ld", data: { "@type": "Event", name: "Gig" } }];
    const r: AcquireResult = { source: "hydration", embedded: [...rel, { source: "inline-json", data: { a: 1 } }], relevant: rel };
    expect(normalizeWaterfall(r, {}).data).toEqual(rel);
  });

  it("boilerplate-only embedded records yield no data, so a data intent does not succeed", () => {
    const r: AcquireResult = {
      source: "hydration",
      embedded: [
        { source: "json-ld", data: { "@type": "Organization", name: "Shop", url: "https://shop.test", logo: "https://shop.test/l.png" } },
        { source: "inline-json", data: { a: 1 } },
      ],
      markdown: "# page",
    };
    const out = normalizeWaterfall(r, {});
    expect(out.data).toBeUndefined();
    expect(classifyOutcome({ kind: "data" }, out).kind).toBe("failure");
  });

  it("HYPERCRAWL_DATA_RELEVANCE=0 restores all-records data", () => {
    const embedded = [{ source: "inline-json", data: { a: 1 } }];
    const r: AcquireResult = { source: "hydration", embedded };
    expect(normalizeWaterfall(r, { HYPERCRAWL_DATA_RELEVANCE: "0" }).data).toEqual(embedded);
  });

  it("carries the markdown floor (which succeeded() rejects for a data intent)", () => {
    const r: AcquireResult = { source: "markdown", markdown: "boilerplate", embedded: [] };
    const out = normalizeWaterfall(r);
    expect(out.via).toBe("markdown");
    expect(out.data).toBeUndefined();
    expect(out.markdown).toBe("boilerplate");
  });
});

describe("normalizeExtract", () => {
  it("maps fields to data", () => {
    const r: ExtractResult = { fields: { price: ["$9"] }, misses: [], healed: {} } as ExtractResult;
    expect(normalizeExtract(r)).toMatchObject({ via: "extract", data: { price: ["$9"] } });
  });
});

describe("normalizeAgent", () => {
  const base = { finalUrl: "u", finalMarkdown: "m", usdSpent: 0, transcript: [], steps: 1 } as unknown as AgentResult;

  it("finished → not blocked, data carried, slot-seconds passed through", () => {
    const r: AgentResult = { ...base, data: { ok: true }, stoppedReason: "finished" };
    const out = normalizeAgent(r, { slotSeconds: 12 });
    expect(out).toMatchObject({ via: "agent", data: { ok: true }, blocked: false, slotSeconds: 12 });
    expect(out.reason).toBeUndefined();
  });

  it("max_steps → blocked with the stopped-reason", () => {
    const r: AgentResult = { ...base, data: undefined, stoppedReason: "max_steps" };
    const out = normalizeAgent(r);
    expect(out.blocked).toBe(true);
    expect(out.reason).toBe("max_steps");
  });

  it("error → carries the agent's error message as detail", () => {
    const r: AgentResult = { ...base, data: undefined, stoppedReason: "error", error: "aborted due to timeout" };
    const out = normalizeAgent(r);
    expect(out.reason).toBe("error");
    expect(out.detail).toBe("aborted due to timeout");
  });

  it("honors a som via override for rung 4", () => {
    const r: AgentResult = { ...base, data: { ok: true }, stoppedReason: "finished" };
    expect(normalizeAgent(r, { via: "som" }).via).toBe("som");
  });
});

describe("normalizeVision", () => {
  const base = { transcript: [], steps: 1 } as unknown as VisionLoopResult;
  it("end_turn → not blocked, finalText as data", () => {
    const r: VisionLoopResult = { ...base, stoppedReason: "end_turn", finalText: "done" };
    const out = normalizeVision(r, { costUsd: 0.5, slotSeconds: 3 });
    expect(out).toMatchObject({ via: "vision", data: "done", blocked: false, costUsd: 0.5, slotSeconds: 3 });
  });
  it("max_steps → blocked", () => {
    const r: VisionLoopResult = { ...base, stoppedReason: "max_steps", finalText: "" };
    expect(normalizeVision(r, { costUsd: 1 }).blocked).toBe(true);
  });
});

describe("normalizePlatform", () => {
  it("returns null for an inapplicable provider (skip, not fail)", () => {
    expect(normalizePlatform(null)).toBeNull();
  });

  it("puts STRUCTURED records in data and html in markdown", () => {
    const r = normalizePlatform({
      kind: "profile",
      records: [{ id: "a", fields: { followers: 10 } }],
      html: "<h1>A</h1>",
      costUsd: 0.004,
      engine: "apify:x",
    });
    expect(r!.via).toBe("specialist");
    expect(r!.data).toEqual([{ id: "a", fields: { followers: 10 } }]);
    expect(r!.markdown).toBe("<h1>A</h1>");
    expect(r!.costUsd).toBe(0.004);
  });

  it("prefers the result's own costUsd over the fallback", () => {
    const r = normalizePlatform(
      { kind: "profile", records: [], costUsd: 0.02, engine: "native" },
      0.004,
    );
    expect(r!.costUsd).toBe(0.02);
  });

  it("falls back to the supplied cost when the result reports zero", () => {
    const r = normalizePlatform(
      { kind: "profile", records: [], costUsd: 0, engine: "native" },
      0.004,
    );
    expect(r!.costUsd).toBe(0.004);
  });

  it("leaves markdown undefined when the provider supplies no html", () => {
    const r = normalizePlatform({
      kind: "posts",
      records: [{ id: "p1", fields: { text: "hi" } }],
      costUsd: 0,
      engine: "native",
    });
    expect(r!.markdown).toBeUndefined();
    expect(r!.data).toHaveLength(1);
  });
});

describe("isTransientAgentStop", () => {
  it("error/timeout are transient; finished/max_steps/max_usd/schema_invalid are not", () => {
    expect(isTransientAgentStop("error")).toBe(true);
    expect(isTransientAgentStop("timeout")).toBe(true);
    expect(isTransientAgentStop("finished")).toBe(false);
    expect(isTransientAgentStop("max_steps")).toBe(false);
    expect(isTransientAgentStop("max_usd")).toBe(false);
    expect(isTransientAgentStop("schema_invalid")).toBe(false);
  });
});

describe("classifyOutcome (F3 flake + F5 success)", () => {
  it("transient → flake, never recorded, regardless of intent", () => {
    const r = { via: "agent" as const, data: undefined, costUsd: 0, slotSeconds: 5, blocked: true };
    expect(classifyOutcome({ kind: "interact", goal: "x" }, r, true)).toEqual({ kind: "flake" });
  });

  it("intent satisfied → success with cost", () => {
    const r = { via: "hydration" as const, data: { price: 9 }, costUsd: 0.01, slotSeconds: 0 };
    expect(classifyOutcome({ kind: "data" }, r)).toEqual({ kind: "success", costUsd: 0.01 });
  });

  it("the markdown floor for a data intent → real failure (not flake)", () => {
    const r = { via: "markdown" as const, markdown: "boilerplate", costUsd: 0, slotSeconds: 0 };
    expect(classifyOutcome({ kind: "data" }, r)).toEqual({ kind: "failure", costUsd: 0 });
  });

  it("a blocked agent for an interact intent → real failure", () => {
    const r = { via: "agent" as const, data: undefined, costUsd: 0, slotSeconds: 8, blocked: true, reason: "max_steps" };
    expect(classifyOutcome({ kind: "interact", goal: "x" }, r)).toEqual({ kind: "failure", costUsd: 0 });
  });
});

describe("normalizeAgent prose-only answers", () => {
  const base = { finalUrl: "u", finalMarkdown: "m", usdSpent: 0, transcript: [], steps: 1 } as unknown as AgentResult;

  it("marks a run that ended on prose instead of a finish call", () => {
    const text = "I'll look up the browser tools and read the page.";
    const r = { ...base, data: text, finalText: text, stoppedReason: "finished" } as AgentResult;
    expect(normalizeAgent(r).prose).toBe(true);
  });

  it("does not mark a real finish call", () => {
    const r = { ...base, data: { titles: ["a"] }, stoppedReason: "finished" } as AgentResult;
    expect(normalizeAgent(r).prose).toBeUndefined();
  });
});

describe("normalizeSomRung — cost (W4)", () => {
  it("records the rung's own usdSpent", () => {
    const out = normalizeSomRung({ kind: "finished", data: { price: 9 }, steps: 2, usdSpent: 0.07 }, { slotSeconds: 3 });
    expect(out).toMatchObject({ via: "som", costUsd: 0.07, slotSeconds: 3, blocked: false });
  });

  it("a max_usd block carries its spend", () => {
    const out = normalizeSomRung({ kind: "blocked", reason: "max_usd", steps: 4, usdSpent: 0.5 });
    expect(out).toMatchObject({ blocked: true, reason: "max_usd", costUsd: 0.5 });
  });

  it("a free fallthrough is a skip; a fallthrough that spent money is a charged failure", () => {
    expect(normalizeSomRung({ kind: "fallthrough", reason: "no_markable_elements", steps: 1, usdSpent: 0 })).toBeNull();
    const out = normalizeSomRung({ kind: "fallthrough", reason: "loop_error", steps: 0, usdSpent: 0.03 });
    expect(out).toMatchObject({ via: "som", blocked: true, reason: "loop_error", costUsd: 0.03 });
  });
});
