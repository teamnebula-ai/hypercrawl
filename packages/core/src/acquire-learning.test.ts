/**
 * @hypercrawl/core — acquire-learning.test.ts
 *
 * The learning-loop pieces of acquire(): path-template normalization (the
 * capability-memory key), start-rung selection, the startTier slice, single-pass
 * learning hooks on a win, and the artifact verdict folded with the intent check.
 */
import { describe, it, expect, vi } from "vitest";
import {
  acquire,
  capabilityKeyOf,
  pathTemplateOf,
  resolvePathTemplate,
  selectStartTier,
  type LadderRung,
  type RungResult,
} from "./acquire.js";
import type { CapturedResponse } from "./network.js";

const cap = (body: unknown): CapturedResponse => ({
  url: "https://api.shop.test/v1/p/1", method: "GET", status: 200, contentType: "application/json", resourceType: "fetch", body,
});

describe("pathTemplateOf", () => {
  it.each([
    ["/p/123", "/p/:id"],
    ["/p/456/", "/p/:id"],
    ["/products/B07XYZ1234", "/products/:id"],
    ["/u/3f2b9c1e-1111-4a2b-9c3d-123456789abc/settings", "/u/:id/settings"],
    ["/commit/9fceb02d0ae598e95dc970b74767f19372d61af8", "/commit/:id"],
    ["/products/blue-widget", "/products/:slug"],
    ["/recipes/smoky-black-bean-chili", "/recipes/:slug"],
    ["/blog/2026/05/harbor-festival-returns", "/blog/:id/:id/:slug"],
    ["/store/12/item/9901.html", "/store/:id/item/:id.html"],
    ["/about-us", "/about-us"],
    ["/v2/products", "/v2/products"],
    ["/", "/"],
    ["", "/"],
  ])("%s -> %s", (input, want) => {
    expect(pathTemplateOf(input)).toBe(want);
  });

  it("accepts a full URL and ignores query/fragment", () => {
    expect(pathTemplateOf("https://shop.test/p/123?ref=x#top")).toBe("/p/:id");
    expect(pathTemplateOf("/p/123?ref=x")).toBe("/p/:id");
  });

  it("sibling pages share one capability key", () => {
    const a = capabilityKeyOf("https://www.Shop.test/p/1");
    const b = capabilityKeyOf("https://shop.test/p/2");
    expect(a).toEqual({ host: "shop.test", pathTemplate: "/p/:id", path: "/p/1" });
    expect(b?.pathTemplate).toBe(a?.pathTemplate);
    expect(capabilityKeyOf("not a url")).toBeNull();
  });
});

describe("pathTemplateOf: single-word slugs (P7.2)", () => {
  it.each([
    // A single word under a known collection is an entity slug, like its multi-word siblings.
    ["/products/shirt", "/products/:slug"],
    ["/products/mojave", "/products/:slug"],
    ["/collections/summer/products/mojave", "/collections/summer/products/:slug"],
    ["/wiki/Paris", "/wiki/:slug"],
    ["/story/hello", "/story/:slug"],
    ["/jobs/engineer", "/jobs/:slug"],
    ["/recipes/chili.html", "/recipes/:slug.html"],
    // Fixed routes stay literal: top level, under a non-collection, or a known route word.
    ["/about", "/about"],
    ["/pricing", "/pricing"],
    ["/docs/pricing", "/docs/pricing"],
    ["/company/about", "/company/about"],
    ["/products/new", "/products/new"],
    ["/products/search", "/products/search"],
    ["/blog/archive", "/blog/archive"],
    ["/v2/products", "/v2/products"],
    ["/products", "/products"],
  ])("%s -> %s", (input, want) => {
    expect(pathTemplateOf(input)).toBe(want);
  });

  it.each([
    // Fixed section, facet and account pages under a collection word are routes, not entities.
    "/company/careers",
    "/company/team",
    "/company/press",
    "/events/calendar",
    "/jobs/remote",
    "/products/sale",
    "/products/men",
    "/products/women",
    "/products/clearance",
    "/user/profile",
    "/users/settings",
    "/articles/latest",
  ])("%s stays literal (review: distinct fixed routes must not collapse)", (input) => {
    expect(pathTemplateOf(input)).toBe(input);
  });

  it("single-word and multi-word slugs under one collection share a capability key", () => {
    expect(capabilityKeyOf("https://shop.test/products/mojave")?.pathTemplate).toBe(
      capabilityKeyOf("https://shop.test/products/red-shirt")?.pathTemplate,
    );
  });
});

describe("resolvePathTemplate: sibling evidence", () => {
  it("templates a single-word last segment when the host already has the matching slug template", () => {
    expect(resolvePathTemplate("/shop/mojave", ["/shop/:slug"])).toBe("/shop/:slug");
    expect(resolvePathTemplate("https://x.test/shop/mojave?a=1", ["/other", "/shop/:slug"])).toBe("/shop/:slug");
    expect(resolvePathTemplate("/team/7/shop/mojave", ["/team/:id/shop/:slug"])).toBe("/team/:id/shop/:slug");
  });

  it("never collapses a fixed route", () => {
    // Top-level pages have no collection prefix to vouch for them.
    expect(resolvePathTemplate("/about", ["/:slug"])).toBe("/about");
    // A known route word stays literal even with a sibling slug template.
    expect(resolvePathTemplate("/shop/search", ["/shop/:slug"])).toBe("/shop/search");
    // Different prefix or depth: no evidence.
    expect(resolvePathTemplate("/docs/pricing", ["/shop/:slug"])).toBe("/docs/pricing");
    expect(resolvePathTemplate("/shop/mojave/reviews", ["/shop/:slug"])).toBe("/shop/mojave/reviews");
    // Middle segments are not rewritten from evidence.
    expect(resolvePathTemplate("/shop/mojave/x-y-z", ["/shop/:slug/:slug"])).toBe("/shop/mojave/:slug");
  });

  it("never collapses a section or facet page under a slug template (review: over-merging)", () => {
    for (const w of ["men", "sale", "women", "kids", "clearance", "deals"]) {
      expect(resolvePathTemplate(`/shop/${w}`, ["/shop/:slug"])).toBe(`/shop/${w}`);
    }
  });

  it("a path the host already keeps as its own literal template stays literal", () => {
    expect(resolvePathTemplate("/shop/lookbook", ["/shop/:slug", "/shop/lookbook"])).toBe("/shop/lookbook");
  });

  it("is pathTemplateOf when there is no evidence", () => {
    expect(resolvePathTemplate("/products/blue-widget", [])).toBe("/products/:slug");
    expect(resolvePathTemplate("/shop/mojave", [])).toBe("/shop/mojave");
  });
});

describe("selectStartTier", () => {
  const ladder = [1, 2, 3, 4, 5, 6];
  it("uses the remembered/cold tier when nothing is learned", () => {
    expect(selectStartTier(ladder, { remembered: 0 })).toBe(1);
    expect(selectStartTier(ladder, { remembered: 3 })).toBe(3);
    expect(selectStartTier(ladder, { remembered: 6 })).toBe(6);
  });
  it("a learned artifact pulls the start DOWN to its rung, never up", () => {
    expect(selectStartTier(ladder, { remembered: 3, learned: [2] })).toBe(2);
    expect(selectStartTier(ladder, { remembered: 6, learned: [1, 2] })).toBe(1);
    expect(selectStartTier(ladder, { remembered: 1, learned: [2] })).toBe(1);
  });
  it("ignores learned tiers the ladder does not have and snaps to an available rung", () => {
    expect(selectStartTier([1, 3, 6], { remembered: 3, learned: [2] })).toBe(3);
    expect(selectStartTier([1, 3, 6], { remembered: 4 })).toBe(6);
    expect(selectStartTier([1, 3], { remembered: 9 })).toBe(3);
  });
});

function rung(tier: 1 | 2 | 3, r: RungResult | null, spy?: () => void): LadderRung {
  return { tier, run: async () => { spy?.(); return r; } };
}

describe("acquire() start tier + learning", () => {
  const md: RungResult = { via: "markdown", markdown: "floor", costUsd: 0 };
  const agentWin: RungResult = { via: "agent", data: { name: "Blue Widget" }, costUsd: 0.04 };

  it("startTier skips cheaper rungs; a too-high start runs the most capable rung alone", async () => {
    const cheap = vi.fn();
    const out = await acquire("https://shop.test/p/1", { kind: "data" }, {
      ladder: [rung(1, md, cheap), rung(3, agentWin)],
      startTier: 2,
    });
    expect(cheap).not.toHaveBeenCalled();
    expect(out).toMatchObject({ via: "agent", tier: 3 });
    const out2 = await acquire("https://shop.test/p/1", { kind: "data" }, { ladder: [rung(1, md), rung(3, agentWin)], startTier: 9 });
    expect(out2.attempts.map((a) => a.tier)).toEqual([3]);
  });

  it("learns a replay from network pooled across attempts and an extractor after a model win", async () => {
    const learnApi = vi.fn(async () => true);
    const learnExtractor = vi.fn(async () => true);
    const pageHtml = vi.fn(async () => "<h1>Blue Widget</h1>");
    const out = await acquire("https://shop.test/p/1", { kind: "data" }, {
      ladder: [rung(1, { ...md, captured: [cap({ name: "Blue Widget" })] }), rung(3, agentWin)],
      learning: { learnApi, learnExtractor, pageHtml },
    });
    expect(out.learned).toEqual({ api: true, extractor: true });
    expect(learnApi).toHaveBeenCalledWith("https://shop.test/p/1", [cap({ name: "Blue Widget" })], { kind: "data" }, agentWin.data);
    expect(learnExtractor).toHaveBeenCalledWith("https://shop.test/p/1", "<h1>Blue Widget</h1>", agentWin.data, { kind: "data" });
  });

  it("does not learn from a replay/extract win, a markdown intent, or a blocked run; hook errors are non-fatal", async () => {
    const learnApi = vi.fn(async () => true);
    const replayWin: RungResult = { via: "api-replay", data: { a: "b c" }, costUsd: 0, captured: [cap({ a: "b c" })] };
    const out = await acquire("https://x.test/a", { kind: "data" }, { ladder: [rung(1, replayWin)], learning: { learnApi } });
    expect(learnApi).not.toHaveBeenCalled();
    expect(out.learned).toEqual({ api: false, extractor: false });

    const throwing = await acquire("https://x.test/a", { kind: "data" }, {
      ladder: [rung(1, { ...md, captured: [cap({})] }), rung(3, agentWin)],
      learning: { learnApi: async () => { throw new Error("boom"); }, learnExtractor: async () => { throw new Error("boom"); }, pageHtml: async () => "<p/>" },
    });
    expect(throwing).toMatchObject({ blocked: false, via: "agent", learned: { api: false, extractor: false } });

    const blocked = await acquire("https://x.test/a", { kind: "data" }, { ladder: [rung(1, md)], learning: { learnApi } });
    expect(blocked.blocked).toBe(true);
    expect(blocked.learned).toBeUndefined();
  });

  it("an artifact is only ok when it produced data the intent accepted", async () => {
    const out = await acquire("https://shop.test/p/1", { kind: "data", needle: "Red" }, {
      ladder: [
        rung(1, { via: "api-replay", data: { name: "Blue" }, costUsd: 0, artifact: { kind: "api", ok: true } }),
        rung(3, { via: "agent", data: { name: "Red" }, costUsd: 0.04 }),
      ],
    });
    expect(out.attempts[0]).toMatchObject({ ok: false, artifact: { kind: "api", ok: false } });
    expect(out.via).toBe("agent");
  });
});
