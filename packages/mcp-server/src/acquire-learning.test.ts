/**
 * @hypercrawl/mcp-server — acquire-learning.test.ts
 *
 * The learning loop in the data front door (runDataAcquire) with fake rungs and
 * the in-memory capability store: run 1 learns, run 2 starts at the learned rung,
 * a stale artifact is demoted and the ladder climbs (never a silent wrong answer),
 * and the extractor validator refuses tools that extract something else.
 */
import { describe, it, expect, vi } from "vitest";
import type { AcquireResult, CapturedResponse, RungResult } from "@hypercrawl/core";
import { InMemoryCapabilityMemory, newArtifact } from "@hypercrawl/registry";
import type { ToolDef } from "@hypercrawl/shared";
import {
  capabilityStoreFor,
  createPageMemo,
  fieldHints,
  runDataAcquire,
  shapeMatches,
  shapeOf,
  validateLearnedExtractor,
  type DataAcquireDeps,
} from "./acquire-tool.js";

const NOW = new Date("2026-06-01T00:00:00.000Z");

function xhr(url: string, body: unknown): CapturedResponse {
  return { url, method: "GET", status: 200, contentType: "application/json", resourceType: "fetch", body };
}

function tool(selectors: Record<string, string>): ToolDef {
  return {
    name: "extract_product",
    description: "d",
    inputSchema: {},
    _ghost_meta: {
      domain: "shop.test",
      url_pattern: "shop.test/p/1",
      type: "extract",
      version: 1,
      generated_at: NOW.toISOString(),
      selectors: Object.fromEntries(
        Object.entries(selectors).map(([f, s]) => [f, { primary: { method: "by_context", selector: s, confidence: 0.9 }, fallbacks: [] }]),
      ),
    },
  } as ToolDef;
}

const page = (title: string, price: string) =>
  `<html><body><div class="pdp"><h1 class="title">${title}</h1><span class="price">${price}</span></div></body></html>`;

/** A fake site: SPA shell (no hydration), XHR per product, an agent that reads the page. */
function site(opts: {
  products: Record<string, { name: string; price: number }>;
  api?: (url: string) => { ok: boolean; status: number; data: unknown };
  html?: (id: string) => string;
}) {
  const calls = { replay: 0, agent: 0, render: 0, generate: 0 };
  const deps = (memory: InMemoryCapabilityMemory, url: string, extra: Partial<DataAcquireDeps> = {}): DataAcquireDeps => {
    const id = url.split("/").pop()!;
    const product = opts.products[id];
    return {
      runWaterfall: async (u, _n, learned): Promise<AcquireResult> => {
        if (learned?.api) {
          calls.replay++;
          const r = opts.api ? opts.api(learned.api.url) : { ok: false, status: 404, data: null };
          if (r.ok && r.data) return { source: "api-replay", data: r.data };
        }
        calls.render++;
        return {
          source: "markdown",
          markdown: "Loading…",
          embedded: [],
          ...(learned?.api ? { replayFailed: true } : {}),
          captured: product ? [xhr(`https://api.shop.test/v1/products/${id}`, product)] : [],
        };
      },
      runSpecialist: async () => null,
      runAgent: async (): Promise<RungResult> => {
        calls.agent++;
        return product
          ? { via: "agent", data: { name: product.name, price: product.price }, costUsd: 0.04 }
          : { via: "agent", costUsd: 0.04, blocked: true, reason: "max_steps" };
      },
      pageHtml: async () => (opts.html ? opts.html(id) : null),
      now: () => NOW,
      memory: { store: memory, tenantId: "t", domain: "shop.test", pageType: "/p/:id" },
      ...extra,
    };
  };
  return { calls, deps };
}

describe("runDataAcquire learning loop", () => {
  it("run 1 (agent) learns a path-template replay; run 2 on a sibling page is a browserless replay", async () => {
    const products = { "1001": { name: "Blue Widget", price: 19.99 }, "2002": { name: "Red Gadget", price: 24.5 } };
    const s = site({
      products,
      api: (u) => {
        const id = u.split("/").pop()!;
        return id in products ? { ok: true, status: 200, data: products[id as keyof typeof products] } : { ok: false, status: 404, data: null };
      },
    });
    const memory = new InMemoryCapabilityMemory();
    const r1 = await runDataAcquire("https://shop.test/p/1001", {}, s.deps(memory, "https://shop.test/p/1001"));
    expect(r1).toMatchObject({ via: "agent", learned: { api: true } });
    const [api] = await memory.getArtifacts("t", "shop.test", "/p/:id");
    expect(api).toMatchObject({ kind: "api", tier: 1, payload: { request: { url: "https://api.shop.test/v1/products/{{p0}}" } } });

    const r2 = await runDataAcquire("https://shop.test/p/2002", {}, s.deps(memory, "https://shop.test/p/2002"));
    expect(r2).toMatchObject({ via: "api-replay", data: { name: "Red Gadget" } });
    expect(s.calls.agent).toBe(1);
    expect((await memory.getArtifacts("t", "shop.test", "/p/:id"))[0]).toMatchObject({ demoted: false, lastVerifyOk: true });
  });

  it("a stale replay (error envelope with 200) is demoted, never returned, and the ladder climbs", async () => {
    const products = { "1": { name: "Desk Lamp", price: 45 }, "2": { name: "Floor Lamp", price: 120 } };
    const s = site({ products, api: () => ({ ok: true, status: 200, data: { error: "retired", code: 410 } }) });
    const memory = new InMemoryCapabilityMemory();
    await memory.putArtifact("t", "shop.test", "/p/:id", newArtifact("api", {
      request: { url: "https://api.shop.test/v1/products/{{p0}}", method: "GET", headers: {} },
      shape: shapeOf({ name: "x", price: 1 }),
    }, NOW.getTime()));
    const r = await runDataAcquire("https://shop.test/p/2", {}, s.deps(memory, "https://shop.test/p/2"));
    expect(r).toMatchObject({ via: "agent", data: { name: "Floor Lamp" } });
    expect(r.attempts[0]).toMatchObject({ tier: 1, artifact: { kind: "api", ok: false } });
    // demoted, then re-learned from this run's capture (a fresh, usable artifact)
    const [api] = await memory.getArtifacts("t", "shop.test", "/p/:id");
    expect(api).toMatchObject({ demoted: false, lastVerifyOk: true });
  });

  it("a replay pinned to another exact path is not used on a sibling page", async () => {
    const products = { a: { name: "A", price: 1 }, b: { name: "Bee Product", price: 2 } };
    const api = vi.fn(() => ({ ok: true, status: 200, data: { name: "WRONG" } }));
    const s = site({ products, api });
    const memory = new InMemoryCapabilityMemory();
    await memory.putArtifact("t", "shop.test", "/p/:id", newArtifact("api", {
      request: { url: "https://shop.test/graphql", method: "POST", headers: {}, body: "{\"id\":\"X1\"}" },
      shape: [],
    }, NOW.getTime(), { exactPath: "/p/a" }));
    const r = await runDataAcquire("https://shop.test/p/b", {}, s.deps(memory, "https://shop.test/p/b"));
    expect(api).not.toHaveBeenCalled();
    expect(r.data).toMatchObject({ name: "Bee Product" });
  });

  it("learns an extractor after an agent win; run 2 starts at the extract rung; a redesign demotes it", async () => {
    const products = { "1": { name: "Orbit Lamp", price: 79 }, "2": { name: "Orion Lamp", price: 49 }, "3": { name: "Nova Lamp", price: 19 } };
    const html: Record<string, string> = {
      "1": page("Orbit Lamp", "$79.00"),
      "2": page("Orion Lamp", "$49.00"),
      "3": "<html><body><section><h2 class='pdp-name'>Nova Lamp</h2></section></body></html>",
    };
    const s = site({ products: {}, html: (id) => html[id]! });
    const memory = new InMemoryCapabilityMemory();
    const agentFor = (id: string) => async (): Promise<RungResult> => ({
      via: "agent", data: { name: products[id as "1"].name, price: products[id as "1"].price }, costUsd: 0.04,
    });
    const generateExtractor = vi.fn(async () => [tool({ name: "h1.title", price: "span.price" })]);

    const r1 = await runDataAcquire("https://shop.test/p/1", {}, s.deps(memory, "https://shop.test/p/1", { runAgent: agentFor("1"), generateExtractor }));
    expect(r1).toMatchObject({ via: "agent", learned: { extractor: true } });
    expect(generateExtractor).toHaveBeenCalledWith("https://shop.test/p/1", html["1"], ["name", "price"]);

    const agent2 = vi.fn(agentFor("2"));
    const r2 = await runDataAcquire("https://shop.test/p/2", {}, s.deps(memory, "https://shop.test/p/2", { runAgent: agent2, generateExtractor }));
    expect(r2).toMatchObject({ via: "extract", data: { name: ["Orion Lamp"] } });
    expect(agent2).not.toHaveBeenCalled();

    const r3 = await runDataAcquire("https://shop.test/p/3", {}, s.deps(memory, "https://shop.test/p/3", { runAgent: agentFor("3") }));
    expect(r3).toMatchObject({ via: "agent", data: { name: "Nova Lamp" } });
    expect(r3.attempts.find((a) => a.tier === 2)).toMatchObject({ ok: false, artifact: { kind: "extractor", ok: false } });
    expect((await memory.getArtifacts("t", "shop.test", "/p/:id"))[0]).toMatchObject({ kind: "extractor", demoted: true });
  });

  it("start rung: a learned artifact pulls the start below capability memory's remembered rung", async () => {
    const memory = new InMemoryCapabilityMemory();
    for (let i = 0; i < 3; i++) await memory.record("t", "shop.test", "/p/:id", 3, { kind: "success", costUsd: 0.04 });
    const waterfall = vi.fn(async (): Promise<AcquireResult> => ({ source: "markdown", markdown: "x", embedded: [] }));
    const base: DataAcquireDeps = {
      runWaterfall: waterfall,
      runSpecialist: async () => null,
      runAgent: async () => ({ via: "agent", data: { name: "ok" }, costUsd: 0.04 }),
      now: () => NOW,
      memory: { store: memory, tenantId: "t", domain: "shop.test", pageType: "/p/:id" },
    };
    await runDataAcquire("https://shop.test/p/1", {}, base);
    expect(waterfall).not.toHaveBeenCalled(); // memory says the agent is the cheapest good rung

    await memory.putArtifact("t", "shop.test", "/p/:id", newArtifact("api", { request: { url: "https://api.shop.test/{{p0}}", method: "GET", headers: {} }, shape: [] }, NOW.getTime()));
    await runDataAcquire("https://shop.test/p/1", {}, base);
    expect(waterfall).toHaveBeenCalledTimes(1);
  });
});

describe("validateLearnedExtractor", () => {
  const html = page("Orbit Lamp Classic", "$79.00");
  it("accepts a tool whose values are backed by the returned data", () => {
    expect(validateLearnedExtractor(tool({ name: "h1.title", price: "span.price" }), html, { title: "Orbit Lamp Classic", price: 79 })).toBe(true);
  });
  it("rejects a tool that extracts something else, misses fields, or lacks the needle", () => {
    expect(validateLearnedExtractor(tool({ name: "span.price" }), html, { title: "Orbit Lamp Classic" })).toBe(false);
    expect(validateLearnedExtractor(tool({ name: ".nope", price: ".nada", x: "h1.title" }), html, { title: "Orbit Lamp Classic" })).toBe(false);
    expect(validateLearnedExtractor(tool({ name: "h1.title" }), html, { title: "Orbit Lamp Classic" }, "Nova")).toBe(false);
  });
});

describe("helpers", () => {
  it("shapeOf / shapeMatches compare document structure", () => {
    expect(shapeOf({ data: { product: { title: "x" } }, list: [{ a: 1 }] }).sort()).toEqual(
      ["data", "data.product", "data.product.title", "list", "list.[].a"].sort(),
    );
    expect(shapeMatches(shapeOf({ name: "a", price: 1 }), { name: "b", price: 2, extra: true })).toBe(true);
    expect(shapeMatches(shapeOf({ name: "a", price: 1 }), { error: "gone", code: 410 })).toBe(false);
    expect(shapeMatches([], "anything")).toBe(true);
  });

  it("fieldHints reads record keys", () => {
    expect(fieldHints({ name: "a", price: 1 })).toEqual(["name", "price"]);
    expect(fieldHints([{ title: "t" }])).toEqual(["title"]);
    expect(fieldHints("text")).toBeUndefined();
  });

  it("capabilityStoreFor: in-memory without a DB, Postgres with one, routing-only when learning is off", () => {
    const db = { startRung: async () => 0, record: async () => {} };
    expect(capabilityStoreFor({ DATABASE_URL: "postgres://x" }, () => db)).toBe(db);
    const local = capabilityStoreFor({}, () => db);
    expect(local).toBeInstanceOf(InMemoryCapabilityMemory);
    expect(capabilityStoreFor({}, () => db)).toBe(local); // one process-wide store
    const off = capabilityStoreFor({ HYPERCRAWL_LEARNING: "0" }, () => db);
    expect(off.getArtifacts).toBeUndefined();
    expect(typeof off.startRung).toBe("function");
  });

  it("createPageMemo renders once per URL and keeps the captured traffic", async () => {
    const fetch = vi.fn(async (u: string, onApi: (c: CapturedResponse[]) => void) => {
      onApi([xhr(`${u}/api`, { a: 1 })]);
      return `<p>${u}</p>`;
    });
    const memo = createPageMemo(fetch);
    expect(await memo.render("https://a.test/1")).toBe("<p>https://a.test/1</p>");
    expect(await memo.pageHtml("https://a.test/1")).toBe("<p>https://a.test/1</p>");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(memo.captured("https://a.test/1")).toHaveLength(1);
    const failing = createPageMemo(async () => { throw new Error("down"); });
    expect(await failing.pageHtml("https://a.test/2")).toBeNull();
  });
});

describe("stale replay never falls back to a stored copy", () => {
  it("passes noReplay on the rerun after a shape mismatch, and while the replay stays demoted", async () => {
    const memory = new InMemoryCapabilityMemory();
    await memory.putArtifact("t", "shop.test", "/p/:id", newArtifact("api", {
      request: { url: "https://api.shop.test/v1/products/{{p0}}", method: "GET", headers: {} },
      shape: shapeOf({ name: "x", price: 1 }),
    }, NOW.getTime()));
    const seen: unknown[] = [];
    const deps: DataAcquireDeps = {
      runWaterfall: async (_u, _n, learned) => {
        seen.push(learned);
        return learned?.api ? { source: "api-replay", data: { error: "gone", code: 410 } } : { source: "markdown", markdown: "x", embedded: [] };
      },
      runSpecialist: async () => null,
      runAgent: async () => ({ via: "agent", data: { name: "Right" }, costUsd: 0.04 }),
      now: () => NOW,
      memory: { store: memory, tenantId: "t", domain: "shop.test", pageType: "/p/:id" },
    };
    const r = await runDataAcquire("https://shop.test/p/1", {}, deps);
    expect(r.data).toEqual({ name: "Right" });
    expect(seen[1]).toEqual({ noReplay: true });
    seen.length = 0;
    await runDataAcquire("https://shop.test/p/2", {}, deps);
    expect(seen[0]).toEqual({ noReplay: true });
  });
});

describe("record identity (stale wrong record without a needle)", () => {
  it("learns id relations with a replay and demotes a well-shaped record for a different id", async () => {
    const products = { "1001": { id: 1001, name: "Blue Widget", price: 19.99 }, "2002": { id: 2002, name: "Red Gadget", price: 24.5 } };
    // A coarse cache: every id answers with product 1001.
    const s = site({ products: products as never, api: () => ({ ok: true, status: 200, data: products["1001"] }) });
    const memory = new InMemoryCapabilityMemory();
    await runDataAcquire("https://shop.test/p/1001", {}, s.deps(memory, "https://shop.test/p/1001"));
    const [api] = await memory.getArtifacts("t", "shop.test", "/p/:id");
    expect(api!.identity).toEqual([{ field: "id", anchor: { kind: "urlVar", index: 0 }, match: "exact" }]);

    const r2 = await runDataAcquire("https://shop.test/p/2002", {}, s.deps(memory, "https://shop.test/p/2002"));
    expect(r2).toMatchObject({ via: "agent", data: { name: "Red Gadget" } });
    expect(r2.attempts[0]).toMatchObject({ tier: 1, artifact: { kind: "api", ok: false }, reason: "learned_replay_wrong_record" });
  });

  it("a record without ids (or ids in another scheme) learns no relation and still replays", async () => {
    const products = { "1001": { uuid: "a-1", name: "Blue Widget", price: 19.99 }, "2002": { uuid: "b-2", name: "Red Gadget", price: 24.5 } };
    const s = site({
      products: products as never,
      api: (u) => ({ ok: true, status: 200, data: products[u.split("/").pop() as keyof typeof products] }),
    });
    const memory = new InMemoryCapabilityMemory();
    await runDataAcquire("https://shop.test/p/1001", {}, s.deps(memory, "https://shop.test/p/1001"));
    expect((await memory.getArtifacts("t", "shop.test", "/p/:id"))[0]!.identity).toBeUndefined();
    const r2 = await runDataAcquire("https://shop.test/p/2002", {}, s.deps(memory, "https://shop.test/p/2002"));
    expect(r2).toMatchObject({ via: "api-replay", data: { name: "Red Gadget" } });
  });

  it("never renders for a name-only (fuzzy) relation on the replay path", async () => {
    const products = { "1001": { name: "Blue Widget", price: 19.99 }, "2002": { name: "Red Gadget", price: 24.5 } };
    const pageHtml = vi.fn(async () => "<html><head><title>Red Gadget</title></head><body><h1>Red Gadget</h1></body></html>");
    const s = site({ products, api: () => ({ ok: true, status: 200, data: products["2002"] }) });
    const memory = new InMemoryCapabilityMemory();
    await memory.putArtifact("t", "shop.test", "/p/:id", newArtifact("api", {
      request: { url: "https://api.shop.test/v1/products/{{p0}}", method: "GET", headers: {} },
      shape: shapeOf(products["1001"]),
    }, NOW.getTime(), { identity: [{ field: "name", anchor: { kind: "title" }, match: "fuzzy" }] }));
    const r = await runDataAcquire("https://shop.test/p/2002", {}, s.deps(memory, "https://shop.test/p/2002", { pageHtml }));
    expect(r.via).toBe("api-replay");
    expect(pageHtml).not.toHaveBeenCalled();
  });

  it("a learned extractor whose title stops tracking the page slug/title is demoted (no needle)", async () => {
    const products = { "lamp-arc-floor": { name: "Arc Floor", price: 1 }, "lamp-orion-desk": { name: "Orion Desk", price: 2 } };
    const html: Record<string, string> = {
      "lamp-arc-floor": `<html><head><title>Lamp Arc Floor | Shop</title></head><body><h1 class="title">Lamp Arc Floor</h1><span class="price">$129</span></body></html>`,
      "lamp-orion-desk": `<html><head><title>Lamp Orion Desk | Shop</title></head><body><h2>Lamp Orion Desk</h2><aside><h1 class="title">Nova Pendant</h1><span class="price">$89</span></aside></body></html>`,
    };
    const s = site({ products, html: (id) => html[id]! });
    const memory = new InMemoryCapabilityMemory();
    const t = tool({ title: "h1.title", price: "span.price" });
    await memory.putArtifact("t", "shop.test", "/p/:id", newArtifact("extractor", t, NOW.getTime(), {
      identity: [
        { field: "title", anchor: { kind: "urlVar", index: 0 }, match: "fuzzy" },
        { field: "title", anchor: { kind: "title" }, match: "fuzzy" },
      ],
    }));
    const ok = await runDataAcquire("https://shop.test/p/lamp-arc-floor", {}, s.deps(memory, "https://shop.test/p/lamp-arc-floor"));
    expect(ok).toMatchObject({ via: "extract" });
    const r = await runDataAcquire("https://shop.test/p/lamp-orion-desk", {}, s.deps(memory, "https://shop.test/p/lamp-orion-desk"));
    expect(r).toMatchObject({ via: "agent", data: { name: "Orion Desk" } });
    expect(r.attempts.find((a) => a.tier === 2)).toMatchObject({ artifact: { kind: "extractor", ok: false } });
  });
});
