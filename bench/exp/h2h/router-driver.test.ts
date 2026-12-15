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
    const sources = workflowTasks().map((t) => planFor(t, { base: "http://127.0.0.1:1", inputs: {} }));
    expect(sources.filter((s) => s.source === "template").map((s) => s.templateId).sort()).toEqual(["niche_top_posts_to_post", "site_records"]);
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

    const shapes = fake({ hypercrawl_find: () => ({ text: JSON.stringify({ urls: ["http://127.0.0.1:1/"] }) }) });
    const wf = workflowTasks().find((t) => t.id === "wf.catalog-post")!;
    const b = await runRouterTask(wf, { session: new RecordingSession(shapes), store: new MemoryRouteLogStore(), timeoutMs: 5000, given: {} });
    expect(b.plan?.gap).toMatch(/\$item "url"/);
  });
});
