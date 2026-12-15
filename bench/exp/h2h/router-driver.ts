/**
 * Driver (b): the router plus scripts, with no model. Bench code only; the router
 * is not wired into the product here.
 *
 * Each task becomes a Plan (planFor): a planner template where one fits
 * (site_records, niche_top_posts_to_post), else a plan written here and checked by
 * validatePlan, the same validator the templates pass. executePlan runs it through
 * the MCP verbs. For a read or data step that leaves the mode/action open, the
 * router (chooseRoute, v0 by default, over an in-memory request log) picks the
 * candidate, a self-check (no tool error, content or data returned, not blocked)
 * decides the outcome, recordOutcome logs it, and a failed candidate is dropped
 * and the router asked again (escalation). The post text a plan needs
 * (caller_input "draft") is written by a fixed template from the extracted data:
 * the "scripts" half. No model is called anywhere.
 */
import { pathTemplateOf } from "@hypercrawl/core";
import {
  PLAN_TEMPLATES, buildPlan, chooseRoute, recordOutcome, validatePlan,
  type Candidate, type Plan, type PlanStep, type RouteLogStore, type RouterVersion,
} from "@hypercrawl/router";
import { parseCrawlResult } from "../arms.js";
import { executePlan, findField, PlanExecError, type VerbStep } from "./plan-exec.js";
import { NO_TOKENS, armResultFromCalls, parseDataCall, slimCalls, type Claim, type DriverOutcome } from "./outcome.js";
import type { RecordingSession, ToolResult } from "./session.js";
import type { ActionTask, ReadTask, Task, WorkflowTask } from "./tasks.js";

export const TENANT = "h2h";

export interface PlanChoice {
  plan: Plan;
  source: "template" | "bench";
  templateId?: string;
}

const str = (v: unknown, fallback: string) => (typeof v === "string" && v ? v : fallback);

function checked(plan: Plan, source: "template" | "bench", templateId?: string): PlanChoice {
  const r = validatePlan(plan);
  if (!r.ok) throw new Error(`plan ${plan.template} is invalid: ${r.errors.join("; ")}`);
  return { plan: r.plan, source, ...(templateId ? { templateId } : {}) };
}

type Step = PlanStep;
const verb = (id: string, v: VerbStep["verb"], args: Record<string, unknown>, description: string, extra: Partial<VerbStep> = {}): Step =>
  ({ id, kind: "verb", verb: v, args, description, dependsOn: [], ...extra }) as Step;
const input = (id: string, name: string, description: string): Step =>
  ({ id, kind: "caller_input", name, source: "caller", description, dependsOn: [] }) as Step;

/** open a browser -> author the script -> dry run -> (confirm) -> close. */
function scriptSteps(o: {
  base: string; scriptId: string; authorInputs: Record<string, unknown>; inputs: Record<string, unknown>; confirm: boolean; key: string;
}): Step[] {
  const sid = { $input: "sessionId" };
  const steps: Step[] = [
    verb("open", "hypercrawl_session", { action: "open", url: o.base }, "Open a browser session on the site."),
    input("session", "sessionId", "The session id the open step returned (the caller passes it: a commit step may not reference a step's output)."),
    verb("author", "hypercrawl_act", { action: "script", sessionId: sid, scriptId: o.scriptId, author: true, url: o.base, inputs: o.authorInputs }, "Author the script on this site."),
    verb("dry", "hypercrawl_act", { action: "script", sessionId: sid, scriptId: o.scriptId, inputs: o.inputs }, "Dry run: stops before the irreversible step."),
  ];
  if (o.confirm) {
    steps.push(verb("commit", "hypercrawl_act", { action: "script", sessionId: sid, scriptId: o.scriptId, inputs: o.inputs, confirm: true, idempotencyKey: o.key }, "Commit, once."));
  }
  steps.push(verb("close", "hypercrawl_session", { action: "close", sessionId: sid }, "Close the browser."));
  return steps;
}

export function planFor(task: Task, given: Record<string, unknown>): PlanChoice {
  const key = str(given.idempotencyKey, `h2h-${task.id}`);
  if (task.kind === "read") {
    return checked({
      template: "h2h_read", version: 1,
      steps: [
        verb("read", "hypercrawl_read", { url: task.url }, "Read the page as markdown (mode chosen by the router)."),
        verb("data", "hypercrawl_data", { url: task.url, ...(task.needle ? { needle: task.needle } : {}) }, "Structured data (action chosen by the router)."),
      ],
    }, "bench");
  }
  if (task.kind === "action") {
    const base = str(given.base, "http://127.0.0.1/");
    return checked({
      template: "h2h_action", version: 1,
      steps: scriptSteps({
        base, scriptId: task.scriptId, authorInputs: (given.authorInputs as Record<string, unknown>) ?? {},
        inputs: (given.inputs as Record<string, unknown>) ?? {}, confirm: task.scriptId !== "login.check", key,
      }),
    }, "bench");
  }
  return workflowPlan(task, given, key);
}

function workflowPlan(task: WorkflowTask, given: Record<string, unknown>, key: string): PlanChoice {
  const shop = str(given.shopBase, "http://127.0.0.1/");
  const draft = { $input: "draft" };
  // The planner has no filter op, so a plan cannot pick "a product page" out of the map by
  // shape. hypercrawl_map lists the seed first even when includePaths excludes it, so the
  // first product page is urls.1: an index that leans on that ordering (a planner gap).
  const research: Step[] = [
    verb("map", "hypercrawl_find", { action: "map", url: shop, includePaths: ["/products/*"], maxPages: 10 }, "List the shop's product pages."),
    verb("read", "hypercrawl_read", { url: { $ref: "map.urls.1" } }, "Read the first product page."),
    verb("data", "hypercrawl_data", { url: { $ref: "map.urls.1" } }, "Structured data for it."),
    input("write", "draft", "Text for the act step, written by the caller from the data."),
  ];
  switch (task.id) {
    case "wf.marketing": {
      const x = str(given.xBase, "http://127.0.0.1/");
      return checked({ template: "h2h_wf_marketing", version: 1, steps: [...research, ...scriptSteps({ base: x, scriptId: "x.post", authorInputs: {}, inputs: { text: draft }, confirm: true, key })] }, "bench");
    }
    case "wf.deal-reply": {
      const x = str(given.xBase, "http://127.0.0.1/");
      const statusUrl = str(given.statusUrl, `${x}/someone/status/500`);
      return checked({
        template: "h2h_wf_deal_reply", version: 1,
        steps: [...research, ...scriptSteps({ base: x, scriptId: "x.reply", authorInputs: { statusUrl }, inputs: { statusUrl, text: draft }, confirm: true, key })],
      }, "bench");
    }
    case "wf.contact-vendor": {
      const form = str(given.formBase, "http://127.0.0.1/");
      return checked({
        template: "h2h_wf_contact", version: 1,
        steps: [...research, ...scriptSteps({
          base: form, scriptId: "form.contact", authorInputs: {},
          inputs: { name: "Test Person", email: "buyer@example.test", topic: "support", message: draft }, confirm: true, key,
        })],
      }, "bench");
    }
    case "wf.catalog-post": {
      const reddit = str(given.redditBase, "http://127.0.0.1/");
      const sub = str(given.subreddit, "fixturelab");
      const t = buildPlan("site_records", { url: shop, limit: 10, includePaths: ["/products/*"] });
      return checked({
        template: "site_records+h2h_post", version: 1,
        steps: [
          ...t.steps,
          input("write", "draft", "Post title listing the products, written by the caller from the records."),
          ...scriptSteps({
            base: reddit, scriptId: "reddit.post", authorInputs: { subreddit: sub },
            inputs: { subreddit: sub, title: draft, body: `Catalog read from ${shop}` }, confirm: true, key,
          }),
        ],
      }, "template", "site_records");
    }
    case "wf.niche-post": {
      const composeUrl = str(given.composeUrl, "http://127.0.0.1/r/fixturelab/submit");
      const plan = buildPlan("niche_top_posts_to_post", { niche: str(given.niche, "ultralight backpacking"), platform: "reddit", limit: 5, composeUrl, confirm: false });
      return checked(plan, "template", "niche_top_posts_to_post");
    }
    default:
      throw new Error(`no plan for ${task.id}`);
  }
}

/** The X/Reddit/form text the router's "script" writes from extracted product data: no model. */
export function draftFromData(data: unknown, url: string): string {
  const name = findField(data, "name");
  const price = findField(data, "price");
  const parts = [name ? String(name) : "This product", price !== undefined ? `now ${String(price)}` : "", url].filter(Boolean);
  return parts.join(" - ");
}

function writeDraft(task: Task, outputs: Record<string, unknown>): string {
  if (task.kind !== "workflow") throw new Error("no draft for this task");
  if (task.id === "wf.catalog-post") {
    const recs = Array.isArray(outputs.collect) ? outputs.collect : [];
    const names = recs.map((r) => findField(r, "name")).filter((n): n is string => typeof n === "string");
    return `Products: ${names.join(", ")}`;
  }
  if (task.id === "wf.niche-post") {
    const ranked = Array.isArray(outputs.rank) ? outputs.rank : [];
    const titles = (Array.isArray(outputs.read) ? outputs.read : []).map((r) => findField(r, "title")).filter((t) => typeof t === "string").slice(0, 3);
    return `Top ${ranked.length} posts this week: ${titles.join(" / ")}`;
  }
  const url = typeof (outputs.map as { urls?: unknown[] })?.urls?.[1] === "string" ? String((outputs.map as { urls: string[] }).urls[1]) : "";
  if (task.id === "wf.contact-vendor") {
    const name = findField(outputs.data, "name");
    return `Hello, I have a question about the ${name ? String(name) : "product"} (${url}): is it in stock?`;
  }
  return draftFromData(outputs.data, url);
}

interface Alternative {
  candidate: Candidate;
  args: Record<string, unknown>;
}

/** The candidates the router may choose between for a step, with the args each one calls. */
function alternatives(step: VerbStep, args: Record<string, unknown>): Alternative[] {
  if (step.verb === "hypercrawl_read" && args.mode === undefined && args.public === undefined) {
    return [
      { candidate: { id: "read:public", expectedUsd: 0, expectedLatencyMs: 1500 }, args: { ...args, public: true } },
      { candidate: { id: "read:page", expectedUsd: 0, expectedLatencyMs: 8000 }, args },
    ];
  }
  if (step.verb === "hypercrawl_data" && args.action === undefined) {
    return [
      { candidate: { id: "data:get", expectedUsd: 0, expectedLatencyMs: 5000 }, args: { ...args, action: "get" } },
      { candidate: { id: "data:acquire", expectedUsd: 0, expectedLatencyMs: 20000 }, args: { ...args, action: "acquire" } },
    ];
  }
  const id = `${step.verb.replace("hypercrawl_", "")}:${String(args.action ?? args.mode ?? "default")}`;
  return [{ candidate: { id }, args }];
}

/** The router's self-check: what it can see without gold. */
function selfOk(step: VerbStep, args: Record<string, unknown>, r: ToolResult): { ok: boolean; kind: string | null } {
  if (r.isError) {
    const pc = step.verb === "hypercrawl_read" ? parseCrawlResult(r) : null;
    return { ok: false, kind: pc?.blocked ? "blocked" : "error" };
  }
  if (step.verb === "hypercrawl_read") return r.text.trim() !== "" ? { ok: true, kind: null } : { ok: false, kind: "empty" };
  if (step.verb === "hypercrawl_data") {
    const d = parseDataCall(args, r);
    return d?.claimedSuccess ? { ok: true, kind: null } : { ok: false, kind: "no_data" };
  }
  return { ok: true, kind: null };
}

export interface RouterCtx {
  session: RecordingSession;
  store: RouteLogStore;
  timeoutMs: number;
  given?: Record<string, unknown>;
  router?: RouterVersion;
}

function claimFromResults(task: Task, outputs: Record<string, unknown>, results: Record<string, ToolResult | ToolResult[]>): Claim {
  if (task.kind === "workflow" && task.act.apply) {
    const post = results.post as ToolResult | undefined;
    const found = outputs.find as { results?: Array<{ url?: unknown }> } | undefined;
    const sources = (found?.results ?? []).map((x) => x.url).filter((u): u is string => typeof u === "string");
    const ok = post !== undefined && !post.isError;
    return { done: ok, status: ok ? "previewed" : post ? "failed" : "not_reached", sources };
  }
  const last = (["commit", "dry", "author"] as const).map((k) => results[k]).find((r) => r !== undefined) as ToolResult | undefined;
  if (!last) return { done: false, status: "not_reached" };
  let j: Record<string, unknown> = {};
  try {
    j = JSON.parse(last.text) as Record<string, unknown>;
  } catch {
    return { done: false, status: last.isError ? "error" : "unparsed" };
  }
  const status = typeof j.status === "string" ? j.status : last.isError ? "error" : "unknown";
  const login = j.login as { state?: unknown } | undefined;
  if (task.kind === "action" && task.scriptId === "login.check") {
    return { done: typeof login?.state === "string", status, ...(typeof login?.state === "string" ? { loginState: login.state } : {}) };
  }
  return { done: status === "succeeded", status, ...(typeof j.resultUrl === "string" ? { url: j.resultUrl } : {}) };
}

export async function runRouterTask(task: Task, ctx: RouterCtx): Promise<DriverOutcome> {
  const t0 = Date.now();
  const decisions: string[] = [];
  let choice: PlanChoice | undefined;
  let error: string | undefined;
  let gap: string | undefined;
  let outputs: Record<string, unknown> = {};
  let results: Record<string, ToolResult | ToolResult[]> = {};
  try {
    choice = planFor(task, ctx.given ?? {});
    const route = async (step: VerbStep, args: Record<string, unknown>, call: (a: Record<string, unknown>) => Promise<ToolResult>) => {
      let left = alternatives(step, args);
      const url = typeof args.url === "string" ? args.url : undefined;
      let host = "none";
      try {
        if (url) host = new URL(url).hostname;
      } catch {
        /* a bad URL is the verb's to refuse */
      }
      const features = { host, pathTemplate: url ? pathTemplateOf(url) : "/", intent: step.verb.replace("hypercrawl_", "") };
      let last: ToolResult = { isError: true, text: "router chose nothing" };
      // When every candidate fails its self-check, the step keeps the first answer that was not a tool error.
      let firstAnswer: ToolResult | undefined;
      while (left.length) {
        const pick = await chooseRoute({
          store: ctx.store, tenantId: TENANT, features, candidates: left.map((a) => a.candidate),
          config: { version: ctx.router ?? "v0" }, env: {},
        });
        const alt = left.find((a) => a.candidate.id === pick.candidateId);
        if (!alt) break;
        const s0 = Date.now();
        last = await call(alt.args);
        const check = selfOk(step, alt.args, last);
        await recordOutcome(ctx.store, TENANT, {
          features: { ...features, authState: "anonymous", hour: new Date(s0).getUTCHours() },
          candidateId: alt.candidate.id, outcome: check.ok ? "success" : "fail", failureKind: check.kind, latencyMs: Date.now() - s0,
        }, { usdPerGb: 0 });
        decisions.push(`${step.id}:${alt.candidate.id}(${pick.reason}${left.length > 1 ? `/${left.length}` : ""})=${check.ok ? "ok" : check.kind}`);
        if (check.ok) return last;
        if (!last.isError) firstAnswer ??= last;
        left = left.filter((a) => a !== alt);
      }
      return firstAnswer ?? last;
    };
    const exec = await executePlan(choice.plan, {
      session: ctx.session, timeoutMs: ctx.timeoutMs, route,
      tolerate: (s) => task.kind === "read" || s.id === "close",
      callerInput: async (name, outs) => {
        if (name === "sessionId") {
          const id = (outs.open as { sessionId?: unknown })?.sessionId;
          if (typeof id !== "string") throw new PlanExecError("session", "the open step returned no sessionId");
          return id;
        }
        return writeDraft(task, outs);
      },
      onStep: (id, out) => {
        outputs = { ...outputs, [id]: out };
      },
    });
    outputs = exec.outputs;
    results = exec.results;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    if (e instanceof PlanExecError && e.kind === "shape") gap = error;
    // Keep what the failed run produced, so the claim reflects the last tool result.
    results = Object.fromEntries(ctx.session.calls.map((c) => [stepOf(c.args), { isError: c.isError, text: c.text }]).filter(([k]) => k !== null)) as Record<string, ToolResult>;
  }
  // A session left open by a failed plan is closed, so the browser does not outlive the task.
  if (task.kind !== "read" && !ctx.session.calls.some((c) => c.tool === "hypercrawl_session" && c.args.action === "close")) {
    const id = (outputs.open as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof id === "string") await ctx.session.call("hypercrawl_session", { action: "close", sessionId: id }, 15_000);
  }
  const latencyMs = Date.now() - t0;
  const out: DriverOutcome = {
    driver: "router", taskId: task.id, claim: {}, toolCalls: ctx.session.calls.length, tokens: { ...NO_TOKENS }, usd: 0, latencyMs,
    calls: slimCalls(ctx.session.calls),
    ...(choice ? { plan: { source: choice.source, ...(choice.templateId ? { templateId: choice.templateId } : {}), decisions, ...(gap ? { gap } : {}) } } : {}),
    ...(error ? { error } : {}),
  };
  if (task.kind === "read") {
    out.armResult = armResultFromCalls(ctx.session.calls, task as ReadTask, t0, latencyMs);
    out.claim = { ...(out.armResult.blocked !== null ? { blocked: out.armResult.blocked } : {}) };
  } else {
    out.claim = claimFromResults(task as ActionTask | WorkflowTask, outputs, results);
  }
  return out;
}

/** Which script step a recorded act call was (for the claim after a failed plan). */
function stepOf(args: Record<string, unknown>): string | null {
  if (args.action !== "script") return null;
  if (args.author === true) return "author";
  return args.confirm === true ? "commit" : "dry";
}

export const ROUTER_TEMPLATES = Object.keys(PLAN_TEMPLATES);
