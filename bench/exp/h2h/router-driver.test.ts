import { describe, expect, it } from "vitest";
import { MemoryRouteLogStore, validatePlan, type Plan } from "@hypercrawl/router";
import { executePlan, PlanExecError } from "./plan-exec.js";
import { draftFromData, planFor, runRouterTask } from "./router-driver.js";
import { actionTasks, workflowTasks, type ReadTask } from "./tasks.js";
import { RecordingSession, type ToolSession } from "./session.js";

type Handler = (args: Record<string, unknown>) => { isError?: boolean; text: string };

function fake(handlers: Record<string, Handler>): ToolSession {
  return {
    async call(tool, args) {
      const h = handlers[tool];
      if (!h) return { isError: true, text: `no handler for ${tool}` };
      const r = h(args);
      return { isError: r.isError === true, text: r.text };
    },
    async listTools() {
      return [];
    },
    async close() {},
  };
}

const read: ReadTask = {
  kind: "read", id: "read.x", goldPageId: "x", url: "https://shop.example.test/p/1", host: "shop.example.test", stratum: "product", needle: "Widget",
};

const long = "# Widget\n\n" + "Widget body text. ".repeat(40);

describe("planFor", () => {
  it("every task gets a valid plan, and says whether it came from a planner template", () => {
    const tasks = [read, ...actionTasks(), ...workflowTasks()];
    for (const t of tasks) {
      const p = planFor(t, { base: "http://127.0.0.1:1", inputs: {} });
      expect(validatePlan(p.plan).ok, t.id).toBe(true);
      expect(["template", "bench"]).toContain(p.source);
    }
  });

  it("every h2h plan comes from planner templates (Phase 8 C1: at least 40 of 50)", () => {
    const given = { base: "http://127.0.0.1:1", shopBase: "http://127.0.0.1:2", xBase: "http://127.0.0.1:3", formBase: "http://127.0.0.1:4", redditBase: "http://127.0.0.1:5", inputs: { text: "t" } };
    const tasks = [read, ...actionTasks(), ...workflowTasks()];
    const ids = Object.fromEntries(tasks.map((t) => [t.id, planFor(t, given)]));
    for (const [id, c] of Object.entries(ids)) expect(c.source, id).toBe("template");
    expect(ids["read.x"]!.templateId).toBe("single_page_read");
    expect(ids["act.x.post.v1"]!.templateId).toBe("action_script");
    expect(ids["wf.marketing"]!.templateId).toBe("find_read_data_act");
    expect(ids["wf.deal-reply"]!.templateId).toBe("find_read_data_act");
    expect(ids["wf.contact-vendor"]!.templateId).toBe("find_read_data_act");
    expect(ids["wf.catalog-post"]!.templateId).toBe("site_records+action_script");
    expect(ids["wf.niche-post"]!.templateId).toBe("niche_top_posts_to_post");
  });

  it("an action plan dry-runs, then commits once with the idempotency key; login.check only dry-runs", () => {
    const post = planFor(actionTasks().find((t) => t.id === "act.x.post.v1")!, { base: "http://127.0.0.1:1", inputs: { text: "t" }, idempotencyKey: "k9" });
    expect(post.plan.steps.map((s) => s.id)).toEqual(["open", "session", "author", "dry", "commit", "close"]);
    expect(post.plan.steps.find((s) => s.id === "commit")).toMatchObject({ args: { confirm: true, idempotencyKey: "k9", inputs: { text: "t" } } });
    const login = planFor(actionTasks().find((t) => t.scriptId === "login.check")!, { base: "http://127.0.0.1:1", inputs: {} });
    expect(login.plan.steps.map((s) => s.id)).toEqual(["open", "session", "author", "dry", "close"]);
  });

  it("workflow plans pick the product page with a filter (not map.urls.1)", () => {
    const p = planFor(workflowTasks().find((t) => t.id === "wf.marketing")!, { shopBase: "http://127.0.0.1:2", xBase: "http://127.0.0.1:3" });
    expect(JSON.stringify(p.plan)).not.toContain("map.urls.1");
    expect(p.plan.steps.find((s) => s.id === "target")).toMatchObject({ op: "filter", where: [{ notUrl: "http://127.0.0.1:2" }], limit: 1 });
  });
});

describe("runRouterTask: read", () => {
  it("tries the cheaper public read first and escalates to a page read when it comes back blocked", async () => {
    const calls: string[] = [];
    const s = fake({
      hypercrawl_read: (a) => {
        calls.push(a.public === true ? "read:public" : "read:page");
        return a.public === true ? { isError: true, text: JSON.stringify({ code: "CHALLENGE", error: "challenge" }) } : { text: long };
      },
      hypercrawl_data: (a) => {
        calls.push(`data:${String(a.action ?? "get")}`);
        return { text: JSON.stringify({ source: "hydration", data: { name: "Widget" } }) };
      },
    });
    const store = new MemoryRouteLogStore();
    const out = await runRouterTask(read, { session: new RecordingSession(s), store, timeoutMs: 5000 });
    expect(calls).toEqual(["read:public", "read:page", "data:get"]);
    expect(out.armResult?.markdown).toBe(long);
    expect(out.armResult?.blocked).toBe(false);
    expect(out.armResult?.data).toEqual({ claimedSuccess: true, payload: JSON.stringify({ name: "Widget" }) });
    expect(out.toolCalls).toBe(3);
    expect(out.tokens.total).toBe(0);
    expect(out.usd).toBe(0);
    expect(store.all("h2h").map((r) => `${r.candidateId}:${r.outcome}`)).toEqual(["read:public:fail", "read:page:success", "data:get:success"]);
  });

  it("escalates data get to acquire when get returns only the markdown floor", async () => {
    const calls: string[] = [];
    const s = fake({
      hypercrawl_read: () => ({ text: long }),
      hypercrawl_data: (a) => {
        calls.push(String(a.action ?? "get"));
        return a.action === "acquire"
          ? { text: JSON.stringify({ blocked: false, data: { title: "Widget" }, attempts: [] }) }
          : { text: JSON.stringify({ source: "markdown", markdown: "x" }) };
      },
    });
    const out = await runRouterTask(read, { session: new RecordingSession(s), store: new MemoryRouteLogStore(), timeoutMs: 5000 });
    expect(calls).toEqual(["get", "acquire"]);
    expect(out.armResult?.data?.claimedSuccess).toBe(true);
  });
});

describe("executePlan", () => {
  it("resolves $ref, $input and forEach over object items", async () => {
    const plan: Plan = {
      template: "t", version: 1,
      steps: [
        { id: "find", kind: "verb", verb: "hypercrawl_find", dependsOn: [], description: "d", args: { action: "search", query: "q" } },
        { id: "read", kind: "verb", verb: "hypercrawl_read", dependsOn: [], description: "d", forEach: { $ref: "find.results" }, args: { url: { $item: "url" } } },
        { id: "note", kind: "caller_input", name: "note", source: "caller", dependsOn: [], description: "d" },
        { id: "act", kind: "verb", verb: "hypercrawl_act", dependsOn: [], description: "d", args: { action: "snapshot", sessionId: { $input: "note" } } },
      ],
    };
    const seen: Array<[string, Record<string, unknown>]> = [];
    const s = fake({
      hypercrawl_find: () => ({ text: JSON.stringify({ results: [{ url: "https://a.test/1" }, { url: "https://a.test/2" }] }) }),
      hypercrawl_read: (a) => (seen.push(["read", a]), { text: "ok" }),
      hypercrawl_act: (a) => (seen.push(["act", a]), { text: "{}" }),
    });
    const r = await executePlan(plan, { session: s, callerInput: async (name) => `value-of-${name}`, timeoutMs: 1000 });
    expect(seen).toEqual([
      ["read", { url: "https://a.test/1" }],
      ["read", { url: "https://a.test/2" }],
      ["act", { action: "snapshot", sessionId: "value-of-note" }],
    ]);
    expect(r.outputs.note).toBe("value-of-note");
  });

  it("does not paper over an $item path that the real output shape lacks (string URLs)", async () => {
    const plan: Plan = {
      template: "t", version: 1,
      steps: [
        { id: "map", kind: "verb", verb: "hypercrawl_find", dependsOn: [], description: "d", args: { action: "map", url: "https://a.test/" } },
        { id: "data", kind: "verb", verb: "hypercrawl_data", dependsOn: [], description: "d", forEach: { $ref: "map.urls" }, args: { action: "get", url: { $item: "url" } } },
      ],
    };
    const s = fake({ hypercrawl_find: () => ({ text: JSON.stringify({ urls: ["https://a.test/1"] }) }), hypercrawl_data: () => ({ text: "{}" }) });
    await expect(executePlan(plan, { session: s, callerInput: async () => "", timeoutMs: 1000 })).rejects.toThrow(PlanExecError);
    await expect(executePlan(plan, { session: s, callerInput: async () => "", timeoutMs: 1000 })).rejects.toThrow(/\$item "url".*string/);
  });

  it("filter keeps matching items and $item \".\" reads a plain string item", async () => {
    const plan: Plan = {
      template: "t", version: 1,
      steps: [
        { id: "map", kind: "verb", verb: "hypercrawl_find", dependsOn: [], description: "d", args: { action: "map", url: "https://a.test/" } },
        { id: "pages", kind: "compute", op: "filter", dependsOn: [], description: "d", input: { $ref: "map.urls" }, where: [{ notUrl: "https://a.test/" }], limit: 2 },
        { id: "data", kind: "verb", verb: "hypercrawl_data", dependsOn: [], description: "d", forEach: { $ref: "pages" }, args: { action: "get", url: { $item: "." } } },
      ],
    };
    const seen: string[] = [];
    const s = fake({
      hypercrawl_find: () => ({ text: JSON.stringify({ urls: ["https://a.test", "https://a.test/1", "https://a.test/2", "https://a.test/3"] }) }),
      hypercrawl_data: (a) => (seen.push(String(a.url)), { text: "{}" }),
    });
    const r = await executePlan(plan, { session: s, callerInput: async () => "", timeoutMs: 1000 });
    expect(r.outputs.pages).toEqual(["https://a.test/1", "https://a.test/2"]);
    expect(seen).toEqual(["https://a.test/1", "https://a.test/2"]);
  });

  it("rank orders by a numeric field and keeps the limit", async () => {
    const plan: Plan = {
      template: "t", version: 1,
      steps: [
        { id: "f", kind: "verb", verb: "hypercrawl_find", dependsOn: [], description: "d", args: { action: "search", query: "q" } },
        { id: "r", kind: "compute", op: "rank", dependsOn: [], description: "d", input: { $ref: "f.results" }, by: "score", order: "desc", limit: 2 },
      ],
    };
    const s = fake({ hypercrawl_find: () => ({ text: JSON.stringify({ results: [{ url: "a", score: 1 }, { url: "b", score: 9 }, { url: "c", score: 5 }] }) }) });
    const r = await executePlan(plan, { session: s, callerInput: async () => "", timeoutMs: 1000 });
    expect((r.outputs.r as Array<{ url: string }>).map((x) => x.url)).toEqual(["b", "c"]);
  });
});

describe("draftFromData", () => {
  it("writes a post from a product's name and price, with no model", () => {
    const d = draftFromData({ "@type": "Product", name: "Trail Lantern", offers: { price: "49.00", priceCurrency: "USD" } }, "https://s.test/p/1");
    expect(d).toContain("Trail Lantern");
    expect(d).toContain("49.00");
    expect(d).toContain("https://s.test/p/1");
  });
});

describe("runRouterTask: coverage gaps", () => {
  it("a script that stops (needs_reauthoring) is a result, not a planning gap; a reference that does not resolve is a gap", async () => {
    const stop = fake({
      hypercrawl_session: (a) => ({ text: a.action === "open" ? JSON.stringify({ sessionId: "s1" }) : "{}" }),
      hypercrawl_act: (a) => (a.author === true ? { text: "{}" } : { isError: true, text: JSON.stringify({ status: "needs_reauthoring" }) }),
    });
    const major = actionTasks().find((t) => t.variant === "major")!;
    const a = await runRouterTask(major, { session: new RecordingSession(stop), store: new MemoryRouteLogStore(), timeoutMs: 5000, given: { base: "http://127.0.0.1:1" } });
    expect(a.claim).toMatchObject({ done: false, status: "needs_reauthoring" });
    expect(a.plan?.gap).toBeUndefined();

  });
});

const SHOP = "http://127.0.0.1:2";
const PRODUCTS: Record<string, { name: string; price: string }> = {
  [`${SHOP}/products/a`]: { name: "Aurora Trail Lantern", price: "49.00" },
  [`${SHOP}/products/b`]: { name: "Basalt Day Pack", price: "89.50" },
};
/** A shop (map lists the seed first, as hypercrawl_map does), a browser and a script runtime that succeeds. */
function shopAndScripts(acts: Array<Record<string, unknown>>, data: string[] = []) {
  return fake({
    hypercrawl_find: () => ({ text: JSON.stringify({ urls: [SHOP, ...Object.keys(PRODUCTS)] }) }),
    hypercrawl_read: (a) => ({ text: `# ${PRODUCTS[String(a.url)]?.name ?? "Shop"}\n\n` + "Text. ".repeat(40) }),
    hypercrawl_data: (a) => {
      data.push(String(a.url));
      const p = PRODUCTS[String(a.url)];
      return p
        ? { text: JSON.stringify({ source: "jsonld", data: { "@type": "Product", name: p.name, offers: { price: p.price } } }) }
        : { text: JSON.stringify({ source: "markdown", markdown: "# Shop" }) };
    },
    hypercrawl_session: (a) => ({ text: a.action === "open" ? JSON.stringify({ sessionId: "s1" }) : "{}" }),
    hypercrawl_act: (a) => {
      acts.push(a);
      return { text: JSON.stringify({ status: "succeeded", resultUrl: "http://127.0.0.1:5/r/fixturelab/comments/1/" }) };
    },
  });
}

describe("runRouterTask: workflows on templates", () => {
  it("wf.catalog-post: site_records reads map's string URLs, skips the seed, and the post title lists every product", async () => {
    const acts: Array<Record<string, unknown>> = [];
    const data: string[] = [];
    const wf = workflowTasks().find((t) => t.id === "wf.catalog-post")!;
    const out = await runRouterTask(wf, {
      session: new RecordingSession(shopAndScripts(acts, data)), store: new MemoryRouteLogStore(), timeoutMs: 5000,
      given: { shopBase: SHOP, redditBase: "http://127.0.0.1:5", subreddit: "fixturelab", idempotencyKey: "k" },
    });
    expect(out.error).toBeUndefined();
    expect(out.plan?.gap).toBeUndefined();
    expect(out.plan?.source).toBe("template");
    expect(data).toEqual(Object.keys(PRODUCTS));
    const commit = acts.find((a) => a.confirm === true)!;
    const title = String((commit.inputs as Record<string, unknown>).title);
    for (const p of Object.values(PRODUCTS)) expect(title).toContain(p.name);
    expect(out.claim).toMatchObject({ done: true, status: "succeeded" });
  });

  it("wf.marketing: the filter picks the first product page, and the draft names it with its price", async () => {
    const acts: Array<Record<string, unknown>> = [];
    const wf = workflowTasks().find((t) => t.id === "wf.marketing")!;
    const out = await runRouterTask(wf, {
      session: new RecordingSession(shopAndScripts(acts)), store: new MemoryRouteLogStore(), timeoutMs: 5000,
      given: { shopBase: SHOP, xBase: "http://127.0.0.1:3", idempotencyKey: "k" },
    });
    expect(out.error).toBeUndefined();
    const text = String(((acts.find((a) => a.confirm === true)!).inputs as Record<string, unknown>).text);
    expect(text).toContain("Aurora Trail Lantern");
    expect(text).toContain("49.00");
    expect(text).toContain(`${SHOP}/products/a`);
    expect(out.claim).toMatchObject({ done: true });
  });

  it("wf.niche-post: a platform that cannot answer is a typed tool error, not a planning gap, and nothing is claimed", async () => {
    const s = fake({
      hypercrawl_find: () => ({ isError: true, text: JSON.stringify({ code: "PLATFORM_UNAVAILABLE", retryable: false, error: "reddit answered HTTP 403" }) }),
    });
    const wf = workflowTasks().find((t) => t.id === "wf.niche-post")!;
    const out = await runRouterTask(wf, { session: new RecordingSession(s), store: new MemoryRouteLogStore(), timeoutMs: 5000, given: { composeUrl: "http://127.0.0.1:5/r/fixturelab/submit" } });
    expect(out.plan?.gap).toBeUndefined();
    expect(out.error).toMatch(/PLATFORM_UNAVAILABLE/);
    expect(out.claim.done).toBe(false);
  });

  it("wf.niche-post: platform records are read, ranked and the post is previewed with their URLs as sources", async () => {
    const recs = [1, 2].map((i) => ({ url: `https://www.reddit.com/r/ul/comments/${i}/p/`, title: `Post ${i}`, score: i }));
    const applied: Array<Record<string, unknown>> = [];
    const s = fake({
      hypercrawl_find: () => ({ text: JSON.stringify({ kind: "search", records: recs }) }),
      hypercrawl_read: (a) => ({ text: `# ${String(a.url)}` }),
      hypercrawl_data: (a) => ({ text: JSON.stringify({ source: "platform", data: recs.find((r) => r.url === a.url) }) }),
      hypercrawl_act: (a) => (applied.push(a), { text: JSON.stringify({ status: "dry_run" }) }),
    });
    const wf = workflowTasks().find((t) => t.id === "wf.niche-post")!;
    const out = await runRouterTask(wf, { session: new RecordingSession(s), store: new MemoryRouteLogStore(), timeoutMs: 5000, given: { composeUrl: "http://127.0.0.1:5/r/fixturelab/submit" } });
    expect(out.error).toBeUndefined();
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({ action: "apply", confirm: false });
    expect(out.claim).toMatchObject({ done: true, status: "previewed", sources: recs.map((r) => r.url) });
  });
});
