/**
 * The planner (@hypercrawl/router) keeps its own table of verb actions because
 * the router package cannot import the MCP server. This suite fails when that
 * table drifts from the verb facades, and checks that every template plan's verb
 * steps parse against the real facade input schemas.
 */
import { describe, expect, it } from "vitest";
import { z, type ZodRawShape } from "zod";
import { PLAN_ACT_ARG_KEYS, PLAN_TEMPLATES, PLAN_VERB_ACTIONS, PLAN_VERBS, buildPlan } from "@hypercrawl/router";
import { VERB_FACADES } from "./verbs.js";

const facade = (name: string) => {
  const f = VERB_FACADES.find((v) => v.name === name);
  if (!f) throw new Error(`no facade ${name}`);
  return f;
};

/** Replace {$ref}/{$item}/{$input} with a placeholder string the facade schema accepts. */
function resolve(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(resolve);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if ("$ref" in o || "$item" in o || "$input" in o) return "https://forum.test/placeholder";
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, resolve(x)]));
  }
  return v;
}

function schemaOf(name: string) {
  const f = facade(name);
  let shape: ZodRawShape = f.shape;
  if (f.actions) {
    const action = z.enum(Object.keys(f.actions) as [string, ...string[]]);
    shape = { action: f.defaultAction ? action.optional() : action, ...f.shape };
  }
  return f.passthrough ? z.object(shape).catchall(z.unknown()) : z.object(shape).strict();
}

describe("planner verb table matches the verb facades", () => {
  it("lists each plan verb's actions and default action exactly", () => {
    for (const verb of PLAN_VERBS) {
      const f = facade(verb);
      expect([...PLAN_VERB_ACTIONS[verb].actions].sort(), verb).toEqual(Object.keys(f.actions ?? {}).sort());
      expect(PLAN_VERB_ACTIONS[verb].defaultAction, verb).toBe(f.defaultAction);
    }
  });

  it("lists the act verb's arg keys exactly", () => {
    expect([...PLAN_ACT_ARG_KEYS].sort()).toEqual(["action", ...Object.keys(facade("hypercrawl_act").shape)].sort());
  });

  it("every template plan's verb steps parse against the facade schemas", () => {
    const samples: Record<string, unknown[]> = {
      niche_top_posts_to_post: [
        { niche: "plants", platform: "reddit", composeUrl: "https://forum.test/submit" },
        { niche: "plants", platform: "x", composeUrl: "https://forum.test/submit", confirm: true, idempotencyKey: "k" },
      ],
      site_records: [{ url: "https://shop.test/", includePaths: ["/p/*"] }, { url: "https://shop.test/" }],
      single_page_read: [{ url: "https://shop.test/p/1", needle: "Widget" }, { url: "https://shop.test/p/1", want: "read", public: true }],
      action_script: [
        { siteUrl: "https://forum.test/", scriptId: "x.post", inputs: { text: "hi" } },
        { siteUrl: "https://forum.test/", scriptId: "x.reply", inputs: {}, authorInputs: { statusUrl: "https://forum.test/s/1" }, draftInput: "text", confirm: true, idempotencyKey: "k" },
      ],
      find_read_data_act: [
        { find: { action: "map", url: "https://shop.test/", includePaths: ["/p/*"], maxPages: 10 }, act: { siteUrl: "https://forum.test/", scriptId: "x.post", inputs: {}, draftInput: "text" } },
        { find: { action: "search", query: "lantern" }, act: { siteUrl: "https://forum.test/", scriptId: "x.post", inputs: {}, draftInput: "text" }, confirm: true, idempotencyKey: "k" },
        { find: { action: "platform", platform: "reddit", query: "tents" }, where: [{ contains: "tent" }], act: { siteUrl: "https://forum.test/", scriptId: "x.post", inputs: {}, draftInput: "text" } },
      ],
    };
    expect(Object.keys(samples).sort()).toEqual(Object.keys(PLAN_TEMPLATES).sort());
    for (const [id, list] of Object.entries(samples)) {
      for (const params of list) {
        for (const step of buildPlan(id, params).steps) {
          if (step.kind !== "verb") continue;
          const r = schemaOf(step.verb).safeParse(resolve(step.args));
          expect(r.success, `${id}.${step.id}: ${r.success ? "" : r.error.message}`).toBe(true);
        }
      }
    }
  });

  it("the act action the marketing plan posts with is commit-gated: confirm:true without a key is refused", async () => {
    const post = buildPlan("niche_top_posts_to_post", { niche: "x", platform: "reddit", composeUrl: "https://forum.test/submit" }).steps.at(-1)!;
    expect(post.kind === "verb" && post.args.action).toBe("apply");
    let ran = false;
    const r = await facade("hypercrawl_act").invoke!({ action: "apply", confirm: true }, async () => { ran = true; return {}; }) as { isError?: boolean };
    expect(r.isError).toBe(true);
    expect(ran).toBe(false);
  });
});
