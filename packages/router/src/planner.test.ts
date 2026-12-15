import { describe, expect, it } from "vitest";
import { PLAN_ACT_ARG_KEYS, PLAN_TEMPLATES, PLAN_VERB_ACTIONS, buildPlan, validatePlan, type Plan } from "./index.js";

const COMPOSE = "https://forum.test/r/example_test/submit";
const marketing = () => buildPlan("niche_top_posts_to_post", { niche: "indoor plants", platform: "reddit", composeUrl: COMPOSE });

describe("planner templates", () => {
  it("lists its templates with descriptions", () => {
    expect(Object.keys(PLAN_TEMPLATES)).toEqual(expect.arrayContaining(["niche_top_posts_to_post", "site_records"]));
    for (const t of Object.values(PLAN_TEMPLATES)) expect(t.description.length).toBeGreaterThan(10);
  });

  it("builds find -> read each -> extract metrics -> rank -> [caller draft] -> act: post", () => {
    const plan = marketing();
    expect(plan.template).toBe("niche_top_posts_to_post");
    expect(plan.steps.map((s) => [s.id, s.kind, s.kind === "verb" ? s.verb : s.kind === "compute" ? s.op : s.name])).toEqual([
      ["find", "verb", "hypercrawl_find"],
      ["read", "verb", "hypercrawl_read"],
      ["data", "verb", "hypercrawl_data"],
      ["metrics", "compute", "pick"],
      ["rank", "compute", "rank"],
      ["draft", "caller_input", "draft"],
      ["post", "verb", "hypercrawl_act"],
    ]);
    const read = plan.steps[1]!;
    expect(read.kind === "verb" && read.forEach).toEqual({ $ref: "find.results" });
    const post = plan.steps.at(-1)!;
    // The post runs through hypercrawl_act action=apply: the only act action with a
    // dry-run gate. It fills the compose form from the caller's draft.
    expect(post.kind === "verb" && post.args).toEqual({
      action: "apply", url: COMPOSE, profile: { fields: { body: { $input: "draft" } } }, confirm: false,
    });
    const draft = plan.steps[5]!;
    expect(draft).toMatchObject({ kind: "caller_input", source: "caller" });
    expect(validatePlan(plan)).toEqual({ ok: true, plan });
  });

  it("defaults limit, metrics and rankBy and accepts overrides", () => {
    const rank = marketing().steps.find((s) => s.id === "rank")!;
    expect(rank).toMatchObject({ kind: "compute", op: "rank", by: "score", order: "desc", limit: 5 });
    const p = buildPlan("niche_top_posts_to_post", { niche: "x", platform: "x", composeUrl: COMPOSE, limit: 3, metrics: ["likes"], rankBy: "likes" });
    expect(p.steps.find((s) => s.id === "rank")).toMatchObject({ by: "likes", limit: 3 });
    expect(p.steps.find((s) => s.id === "metrics")).toMatchObject({ fields: ["likes"] });
  });

  it("a confirmed post needs an idempotency key", () => {
    expect(() => buildPlan("niche_top_posts_to_post", { niche: "x", platform: "reddit", composeUrl: COMPOSE, confirm: true })).toThrow(/idempotencyKey/);
    const ok = buildPlan("niche_top_posts_to_post", { niche: "x", platform: "reddit", composeUrl: COMPOSE, confirm: true, idempotencyKey: "k1" });
    expect(ok.steps.at(-1)).toMatchObject({ args: { confirm: true, idempotencyKey: "k1" } });
  });

  it("rejects bad template params and unknown templates", () => {
    expect(() => buildPlan("niche_top_posts_to_post", { niche: "", platform: "reddit", composeUrl: COMPOSE })).toThrow();
    expect(() => buildPlan("niche_top_posts_to_post", { niche: "x", platform: "reddit" })).toThrow(/composeUrl/);
    expect(() => buildPlan("niche_top_posts_to_post", { niche: "x", platform: "reddit", limit: 0 })).toThrow();
    expect(() => buildPlan("niche_top_posts_to_post", { niche: "x", platform: "myspace" })).toThrow();
    expect(() => buildPlan("no_such_template", {})).toThrow(/unknown plan template/i);
  });

  it("site_records maps a site, then reads data from each page", () => {
    const p = buildPlan("site_records", { url: "https://shop.test/catalog", limit: 20 });
    expect(p.steps.map((s) => s.id)).toEqual(["map", "data", "collect"]);
    expect(validatePlan(p).ok).toBe(true);
  });
});

describe("plan validation (zod)", () => {
  const errorsOf = (mutate: (p: Plan) => void) => {
    const p = structuredClone(marketing());
    mutate(p);
    const r = validatePlan(p);
    return r.ok ? [] : r.errors;
  };

  it("rejects duplicate step ids", () => {
    expect(errorsOf((p) => { p.steps[1]!.id = "find"; }).join()).toMatch(/duplicate step id/);
  });

  it("rejects references to later or unknown steps", () => {
    expect(errorsOf((p) => {
      const read = p.steps[1]!;
      if (read.kind === "verb") read.forEach = { $ref: "rank.items" };
    }).join()).toMatch(/earlier step/);
    expect(errorsOf((p) => { p.steps[2]!.dependsOn = ["nope"]; }).join()).toMatch(/earlier step/);
  });

  it("rejects $item outside a forEach step", () => {
    expect(errorsOf((p) => {
      const find = p.steps[0]!;
      if (find.kind === "verb") find.args.query = { $item: "title" };
    }).join()).toMatch(/\$item/);
  });

  it("the post text must be the caller's input, never scraped or generated content", () => {
    expect(errorsOf((p) => {
      const post = p.steps.at(-1)!;
      if (post.kind === "verb") post.args.profile = { fields: { body: { $ref: "rank.items" } } };
    }).join()).toMatch(/caller/);
    expect(errorsOf((p) => {
      const d = p.steps[5]! as unknown as Record<string, unknown>;
      d.source = "hypercrawl";
    }).length).toBeGreaterThan(0);
  });

  it("refuses LLM-driven verb actions inside a plan", () => {
    expect(errorsOf((p) => {
      const data = p.steps[2]!;
      if (data.kind === "verb") data.args.action = "generate";
    }).join()).toMatch(/LLM/);
    expect(errorsOf((p) => {
      const post = p.steps.at(-1)!;
      if (post.kind === "verb") post.args.action = "agent";
    }).join()).toMatch(/LLM/);
  });

  it("refuses confirm:true on an act step without an idempotencyKey, and unknown verbs", () => {
    expect(errorsOf((p) => {
      const post = p.steps.at(-1)!;
      if (post.kind === "verb") post.args.confirm = true;
    }).join()).toMatch(/idempotencyKey/);
    expect(errorsOf((p) => { (p.steps[0] as { verb: string }).verb = "hypercrawl_crawl"; }).length).toBeGreaterThan(0);
  });
});

describe("plans only use actions the verbs have, and only gated commits (review fixes)", () => {
  const errorsOf = (mutate: (p: Plan) => void) => {
    const p = structuredClone(marketing());
    mutate(p);
    const r = validatePlan(p);
    return r.ok ? [] : r.errors;
  };
  const post = (p: Plan) => p.steps.at(-1)! as Extract<Plan["steps"][number], { kind: "verb" }>;

  it("publishes a table of verb actions with defaults and the act arg keys", () => {
    expect(PLAN_VERB_ACTIONS.hypercrawl_act.actions).toContain("apply");
    expect(PLAN_VERB_ACTIONS.hypercrawl_act.actions).not.toContain("post");
    expect(PLAN_VERB_ACTIONS.hypercrawl_find.defaultAction).toBe("search");
    expect(PLAN_VERB_ACTIONS.hypercrawl_read.actions).toEqual([]);
    expect(PLAN_ACT_ARG_KEYS).toEqual(expect.arrayContaining(["url", "profile", "confirm", "idempotencyKey"]));
    expect(PLAN_ACT_ARG_KEYS).not.toContain("platform");
  });

  it("rejects an action the verb does not have (act has no 'post')", () => {
    expect(errorsOf((p) => { post(p).args.action = "post"; }).join()).toMatch(/action must be one of/);
    expect(errorsOf((p) => { (p.steps[0] as { args: Record<string, unknown> }).args.action = "crawl"; }).join()).toMatch(/action must be one of/);
  });

  it("rejects act args the act verb does not take", () => {
    expect(errorsOf((p) => { post(p).args.platform = "reddit"; }).join()).toMatch(/hypercrawl_act does not take "platform"/);
  });

  it("rejects an action on hypercrawl_read and a missing action where the verb has no default", () => {
    expect(errorsOf((p) => { (p.steps[1] as { args: Record<string, unknown> }).args.action = "get"; }).join()).toMatch(/hypercrawl_read takes no action/);
    expect(errorsOf((p) => { delete post(p).args.action; }).join()).toMatch(/needs an action/);
  });

  it("rejects an action given as a reference or caller input (it could not be checked)", () => {
    expect(errorsOf((p) => { post(p).args.action = { $input: "draft" }; }).join()).toMatch(/action must be a literal/);
    expect(errorsOf((p) => { (p.steps[2] as { args: Record<string, unknown> }).args.action = { $ref: "find.action" }; }).join()).toMatch(/action must be a literal/);
  });

  it("rejects act actions that commit with no dry-run gate (click, type, key, ...)", () => {
    for (const a of ["click", "type", "key", "select", "upload", "evaluate", "download"]) {
      expect(errorsOf((p) => { post(p).args.action = a; }).join(), a).toMatch(/no dry-run gate/);
    }
    for (const a of ["navigate", "snapshot", "screenshot"]) {
      expect(errorsOf((p) => { post(p).args = { action: a, sessionId: "s1" }; }), a).toEqual([]);
    }
  });

  it("the template no longer accepts a free-form postAction or target", () => {
    expect(() => buildPlan("niche_top_posts_to_post", { niche: "x", platform: "reddit", composeUrl: COMPOSE, postAction: "click" })).toThrow();
    expect(() => buildPlan("niche_top_posts_to_post", { niche: "x", platform: "reddit", composeUrl: COMPOSE, target: "r/x" })).toThrow();
  });

  it("labels the post step a dry-run only when it is one", () => {
    expect(post(marketing()).description).toMatch(/dry-run/);
    const live = buildPlan("niche_top_posts_to_post", { niche: "x", platform: "reddit", composeUrl: COMPOSE, confirm: true, idempotencyKey: "k" });
    expect(post(live).description).not.toMatch(/dry-run/);
  });

  it("refuses an object mixing a $-reference with other keys (smuggled scraped content)", () => {
    expect(errorsOf((p) => {
      post(p).args.profile = { fields: { body: { $input: "draft", smuggled: { $ref: "rank.items" } } as never } };
    }).length).toBeGreaterThan(0);
    expect(errorsOf((p) => {
      (p.steps[0] as { args: Record<string, unknown> }).args.query = { $ref: "x", $input: "draft" };
    }).length).toBeGreaterThan(0);
  });

  it("checks authored content at any depth of act args", () => {
    expect(errorsOf((p) => { post(p).args.profile = { fields: { title: { $ref: "rank.items" } } }; }).join()).toMatch(/caller/);
    expect(errorsOf((p) => { post(p).args.profile = { fields: { body: "a literal is fine" } }; })).toEqual([]);
  });
});

describe("a dry-run-gated act step takes no scraped value anywhere (review finding 8)", () => {
  const withAct = (args: Record<string, unknown>) => ({
    template: "x", version: 1, steps: [
      { id: "read", kind: "verb", verb: "hypercrawl_read", description: "r", args: { url: "https://a.test/" } },
      { id: "draft", kind: "caller_input", name: "draft", source: "caller", description: "d" },
      { id: "post", kind: "verb", verb: "hypercrawl_act", description: "p", dependsOn: ["read", "draft"], args },
    ],
  });

  it("rejects a $ref under a non-content key of apply's profile", () => {
    const r = validatePlan(withAct({ action: "apply", url: "https://forum.test/submit", confirm: true, idempotencyKey: "k", profile: { fields: { post: { $ref: "read.markdown" } } } }));
    expect(r.ok).toBe(false);
  });

  it("rejects a $ref in a script's inputs", () => {
    const r = validatePlan(withAct({ action: "script", scriptId: "x.post", confirm: true, idempotencyKey: "k2", inputs: { tweet: { $ref: "read.markdown" } } }));
    expect(r.ok).toBe(false);
  });

  it("rejects a $ref in the url of a gated step", () => {
    expect(validatePlan(withAct({ action: "apply", url: { $ref: "read.url" }, profile: { fields: { body: { $input: "draft" } } } })).ok).toBe(false);
  });

  it("still accepts caller inputs and literals anywhere in a gated step", () => {
    const r = validatePlan(withAct({ action: "script", scriptId: "x.post", inputs: { tweet: { $input: "draft" }, lang: "en" } }));
    expect(r.ok).toBe(true);
  });

  it("view actions may still use references", () => {
    expect(validatePlan(withAct({ action: "navigate", url: { $ref: "read.url" } })).ok).toBe(true);
  });
});
