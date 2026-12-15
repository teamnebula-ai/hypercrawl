/**
 * Phase 8 C1: the single-page read, single action script and find -> read -> data -> act
 * templates, the filter op, `$item: "."` (the item itself, for lists of strings such as
 * map's urls) and chaining templates into one plan.
 */
import { describe, expect, it } from "vitest";
import { PLAN_TEMPLATES, buildPlan, chainPlans, filterItems, itemAt, validatePlan, type Plan } from "./index.js";

const ids = (p: Plan) => p.steps.map((s) => s.id);
const step = (p: Plan, id: string) => {
  const s = p.steps.find((x) => x.id === id);
  if (!s) throw new Error(`no step ${id}`);
  // Loosely typed on purpose: a test reads verb fields (args, forEach) and compute fields (input, where) alike.
  return s as unknown as Record<string, unknown> & { args: Record<string, unknown>; forEach?: unknown; input?: unknown; where?: unknown };
};

describe("single_page_read", () => {
  it("reads a page and its data by default; the router picks the mode and data action", () => {
    const p = buildPlan("single_page_read", { url: "https://a.test/p/1", needle: "Widget" });
    expect(ids(p)).toEqual(["read", "data"]);
    expect(step(p, "read").args).toEqual({ url: "https://a.test/p/1" });
    expect(step(p, "data").args).toEqual({ url: "https://a.test/p/1", needle: "Widget" });
    expect(validatePlan(p).ok).toBe(true);
  });

  it("want=read or want=data keeps one step; public applies to the read", () => {
    expect(ids(buildPlan("single_page_read", { url: "https://a.test/", want: "read" }))).toEqual(["read"]);
    expect(ids(buildPlan("single_page_read", { url: "https://a.test/", want: "data" }))).toEqual(["data"]);
    expect(step(buildPlan("single_page_read", { url: "https://a.test/", want: "read", public: true }), "read").args)
      .toEqual({ url: "https://a.test/", public: true });
  });

  it("rejects a missing or bad url and unknown params", () => {
    expect(() => buildPlan("single_page_read", {})).toThrow(/url/);
    expect(() => buildPlan("single_page_read", { url: "not a url" })).toThrow();
    expect(() => buildPlan("single_page_read", { url: "https://a.test/", mode: "site" })).toThrow();
  });
});

describe("action_script", () => {
  const base = { siteUrl: "http://127.0.0.1:9/", scriptId: "x.post", inputs: { text: "hello" } };

  it("opens a browser, authors, dry-runs and closes; the session id comes from the caller", () => {
    const p = buildPlan("action_script", base);
    expect(ids(p)).toEqual(["open", "session", "author", "dry", "close"]);
    expect(step(p, "open").args).toEqual({ action: "open", url: "http://127.0.0.1:9/" });
    expect(p.steps[1]).toMatchObject({ kind: "caller_input", name: "sessionId" });
    expect(step(p, "author").args).toMatchObject({ action: "script", scriptId: "x.post", author: true, sessionId: { $input: "sessionId" } });
    expect(step(p, "dry").args).toEqual({ action: "script", sessionId: { $input: "sessionId" }, scriptId: "x.post", inputs: { text: "hello" } });
    expect(step(p, "dry").args.confirm).toBeUndefined();
    expect(validatePlan(p).ok).toBe(true);
  });

  it("confirm:true adds one commit after the dry run, and needs an idempotencyKey", () => {
    expect(() => buildPlan("action_script", { ...base, confirm: true })).toThrow(/idempotencyKey/);
    const p = buildPlan("action_script", { ...base, confirm: true, idempotencyKey: "k1" });
    expect(ids(p)).toEqual(["open", "session", "author", "dry", "commit", "close"]);
    expect(step(p, "commit").args).toMatchObject({ action: "script", confirm: true, idempotencyKey: "k1", inputs: { text: "hello" } });
  });

  it("author:false runs a script authored earlier; authorInputs reach the author step", () => {
    expect(ids(buildPlan("action_script", { ...base, author: false }))).toEqual(["open", "session", "dry", "close"]);
    const p = buildPlan("action_script", { ...base, authorInputs: { statusUrl: "http://127.0.0.1:9/s/1" } });
    expect(step(p, "author").args.inputs).toEqual({ statusUrl: "http://127.0.0.1:9/s/1" });
  });

  it("draftInput puts the caller's draft into that input, after a caller_input step", () => {
    const p = buildPlan("action_script", { ...base, inputs: {}, draftInput: "text", confirm: true, idempotencyKey: "k" });
    expect(ids(p)).toEqual(["draft", "open", "session", "author", "dry", "commit", "close"]);
    expect(step(p, "commit").args.inputs).toEqual({ text: { $input: "draft" } });
  });

  it("refuses references smuggled through inputs", () => {
    expect(() => buildPlan("action_script", { ...base, inputs: { text: { $ref: "read.markdown" } } })).toThrow();
    expect(() => buildPlan("action_script", { ...base, inputs: { text: { $input: "other" } } })).toThrow();
  });
});

describe("find_read_data_act", () => {
  const params = {
    find: { action: "map", url: "http://127.0.0.1:7/", includePaths: ["/products/*"], maxPages: 10 },
    act: { siteUrl: "http://127.0.0.1:8/", scriptId: "x.post", inputs: {}, draftInput: "text" },
    confirm: true, idempotencyKey: "k",
  };

  it("find -> filter (not the seed, first 1) -> read -> data -> [caller draft] -> script", () => {
    const p = buildPlan("find_read_data_act", params);
    expect(ids(p)).toEqual(["find", "target", "read", "data", "draft", "open", "session", "author", "dry", "commit", "close"]);
    const target = step(p, "target");
    expect(target).toMatchObject({ kind: "compute", op: "filter", input: { $ref: "find.urls" }, where: [{ notUrl: "http://127.0.0.1:7/" }], limit: 1 });
    // map lists plain URL strings: the target is the item itself.
    expect(step(p, "read").args).toEqual({ url: { $ref: "target.0" } });
    expect(step(p, "data").args).toEqual({ url: { $ref: "target.0" } });
    expect(step(p, "commit").args.inputs).toEqual({ text: { $input: "draft" } });
    expect(validatePlan(p).ok).toBe(true);
  });

  it("search and platform list objects: the target's url field is read", () => {
    const s = buildPlan("find_read_data_act", { ...params, find: { action: "search", query: "lantern" } });
    expect(step(s, "target").input).toEqual({ $ref: "find.results" });
    expect(step(s, "read").args).toEqual({ url: { $ref: "target.0.url" } });
    const pl = buildPlan("find_read_data_act", { ...params, find: { action: "platform", platform: "reddit", query: "tents" } });
    expect(step(pl, "target").input).toEqual({ $ref: "find.records" });
  });

  it("takes extra filter predicates and a pick count", () => {
    const p = buildPlan("find_read_data_act", { ...params, where: [{ contains: "lantern" }], pick: 2 });
    expect(step(p, "target")).toMatchObject({ where: [{ notUrl: "http://127.0.0.1:7/" }, { contains: "lantern" }], limit: 2 });
  });
});

describe("site_records on map's string items", () => {
  it("reads each URL with $item \".\" (the item itself), skipping the seed when includePaths is given", () => {
    const p = buildPlan("site_records", { url: "https://shop.test/", includePaths: ["/p/*"] });
    expect(ids(p)).toEqual(["map", "pages", "data", "collect"]);
    expect(step(p, "pages")).toMatchObject({ op: "filter", input: { $ref: "map.urls" }, where: [{ notUrl: "https://shop.test/" }] });
    expect(step(p, "data")).toMatchObject({ forEach: { $ref: "pages" }, args: { action: "get", url: { $item: "." } } });
    const all = buildPlan("site_records", { url: "https://shop.test/" });
    expect(ids(all)).toEqual(["map", "data", "collect"]);
    expect(step(all, "data").args.url).toEqual({ $item: "." });
  });
});

describe("niche_top_posts_to_post reads platform records", () => {
  it("iterates find.records (hypercrawl_find action=platform returns {records})", () => {
    const p = buildPlan("niche_top_posts_to_post", { niche: "x", platform: "reddit", composeUrl: "https://forum.test/submit" });
    expect(step(p, "read").forEach).toEqual({ $ref: "find.records" });
  });
});

describe("filter op", () => {
  const urls = ["https://shop.test", "https://shop.test/p/a", "https://shop.test/p/b", "https://shop.test/about"];
  const posts = [
    { url: "https://f.test/1", title: "Best Lantern", score: 3, meta: { sub: "camping" } },
    { url: "https://f.test/2", title: "Mugs", score: 9, meta: { sub: "kitchen" } },
    { url: "https://f.test/3", title: "lantern repair", score: 1, meta: { sub: "camping" } },
  ];

  it("notUrl drops the seed however its URL is spelled (trailing slash, case of host, fragment)", () => {
    expect(filterItems(urls, [{ notUrl: "https://SHOP.test/#top" }])).toEqual(urls.slice(1));
  });

  it("equals / notEquals / contains / matches on a field path, or on the item itself", () => {
    expect(filterItems(posts, [{ field: "meta.sub", equals: "camping" }]).map((p) => p.url)).toEqual(["https://f.test/1", "https://f.test/3"]);
    expect(filterItems(posts, [{ field: "score", notEquals: 9 }]).length).toBe(2);
    expect(filterItems(posts, [{ field: "title", contains: "lantern" }]).map((p) => p.url)).toEqual(["https://f.test/1", "https://f.test/3"]);
    expect(filterItems(urls, [{ matches: "*/p/*" }])).toEqual(["https://shop.test/p/a", "https://shop.test/p/b"]);
    expect(filterItems(urls, [{ contains: "about" }])).toEqual(["https://shop.test/about"]);
  });

  it("all predicates must hold; limit keeps the first N; a missing field fails the predicate", () => {
    expect(filterItems(posts, [{ field: "meta.sub", equals: "camping" }, { field: "title", contains: "repair" }]).map((p) => p.url)).toEqual(["https://f.test/3"]);
    expect(filterItems(urls, [], 2)).toEqual(urls.slice(0, 2));
    expect(filterItems(posts, [{ field: "nope", equals: "x" }])).toEqual([]);
  });

  it("matches is a glob, not a regular expression (no code, no catastrophic backtracking)", () => {
    expect(filterItems(["a.b", "axb"], [{ matches: "a.b" }])).toEqual(["a.b"]);
    const evil = "a".repeat(5000) + "!";
    const t0 = Date.now();
    expect(filterItems([evil], [{ matches: "*a*a*a*a*a*a*a*a*b" }])).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("validatePlan accepts a filter step and refuses one with no predicate and no limit, or an unknown predicate", () => {
    const mk = (extra: Record<string, unknown>) => ({
      template: "t", version: 1, steps: [
        { id: "find", kind: "verb", verb: "hypercrawl_find", description: "d", args: { action: "map", url: "https://a.test/" } },
        { id: "keep", kind: "compute", op: "filter", description: "d", input: { $ref: "find.urls" }, ...extra },
      ],
    });
    expect(validatePlan(mk({ where: [{ notUrl: "https://a.test/" }], limit: 1 })).ok).toBe(true);
    expect(validatePlan(mk({ limit: 3 })).ok).toBe(true);
    const none = validatePlan(mk({}));
    expect(none.ok).toBe(false);
    expect(validatePlan(mk({ where: [{ field: "x", run: "process.exit()" }] })).ok).toBe(false);
    expect(validatePlan(mk({ where: [{ equals: { $ref: "find.urls" } }] })).ok).toBe(false);
  });
});

describe("itemAt: $item paths", () => {
  it("\".\" is the item itself (a string or an object); other paths walk an object", () => {
    expect(itemAt("https://a.test/1", ".")).toBe("https://a.test/1");
    expect(itemAt({ url: "u" }, ".")).toEqual({ url: "u" });
    expect(itemAt({ a: { b: 2 } }, "a.b")).toBe(2);
    expect(itemAt("https://a.test/1", "url")).toBeUndefined();
  });
});

describe("chainPlans", () => {
  it("joins template plans into one validated plan, and refuses duplicate step ids", () => {
    const records = buildPlan("site_records", { url: "https://shop.test/", includePaths: ["/p/*"] });
    const post = buildPlan("action_script", { siteUrl: "http://127.0.0.1:9/", scriptId: "reddit.post", inputs: { subreddit: "x", body: "b" }, draftInput: "title" });
    const p = chainPlans("site_records+action_script", [records, post]);
    expect(p.template).toBe("site_records+action_script");
    expect(ids(p)).toEqual([...ids(records), ...ids(post)]);
    expect(() => chainPlans("twice", [records, records])).toThrow(/duplicate step id/);
  });

  it("every template is listed with a description", () => {
    expect(Object.keys(PLAN_TEMPLATES).sort()).toEqual(["action_script", "find_read_data_act", "niche_top_posts_to_post", "single_page_read", "site_records"]);
  });
});
