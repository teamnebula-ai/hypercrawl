/**
 * Planner: declarative templates for multi-step work. A template turns
 * validated params into a step plan that the CALLER executes through the verbs
 * (hypercrawl_find, _read, _data, _act, _session). No LLM runs here: a plan is
 * a template lookup.
 *
 * Step kinds:
 *  - verb: call one verb with args. `forEach: {$ref}` runs it once per item of
 *    an earlier step's output, and `{$item: "path"}` reads the current item.
 *  - compute: a pure transform the caller applies to an earlier output
 *    (pick fields, rank by a field, collect).
 *  - caller_input: a value only the caller supplies. The draft of a post is
 *    one: the caller's own LLM writes it; HyperCrawl never generates it.
 *
 * Arg values are JSON literals or references: `{$ref: "step.path"}` (an earlier
 * step's output), `{$item: "path"}` (the forEach item), `{$input: "name"}` (an
 * earlier caller_input). validatePlan enforces with zod that ids are unique,
 * every reference points to an EARLIER step, $item is used only under forEach,
 * act content (text, body, title... at any depth) comes from the caller or a
 * literal, every action is a literal the verb has (PLAN_VERB_ACTIONS mirrors the
 * verb facades; a drift test in mcp-server checks it), act args are keys the act
 * verb takes, act steps use only the dry-run-gated commit action (apply) or
 * actions that change nothing (navigate, snapshot...), no step uses an
 * LLM-driven action (data generate/acquire, act agent), and confirm:true on act
 * carries an idempotencyKey. An object holding a $ key must be exactly one
 * reference, so scraped content cannot ride along beside a $input.
 */
import { z } from "zod";

export const PLAN_VERBS = ["hypercrawl_find", "hypercrawl_read", "hypercrawl_data", "hypercrawl_act", "hypercrawl_session"] as const;

export type ArgValue =
  | string | number | boolean | null
  | { $ref: string } | { $item: string } | { $input: string }
  | ArgValue[] | { [key: string]: ArgValue };

const RefSchema = z.object({ $ref: z.string().regex(/^[a-z][a-z0-9_]*(\.[A-Za-z0-9_*[\]]+)*$/, "expected step or step.path") }).strict();
const ItemSchema = z.object({ $item: z.string().min(1) }).strict();
const InputSchema = z.object({ $input: z.string().min(1) }).strict();

/** A plain object's keys may not start with "$": a $-object must be exactly one reference. */
const PlainKey = z.string().regex(/^[^$]/, "keys starting with $ are references; a reference object holds exactly one key");

export const ArgValueSchema: z.ZodType<ArgValue> = z.lazy(() =>
  z.union([
    RefSchema, ItemSchema, InputSchema,
    z.string(), z.number(), z.boolean(), z.null(),
    z.array(ArgValueSchema),
    z.record(PlainKey, ArgValueSchema),
  ]),
);

/**
 * The verbs' actions, mirrored from the facades in @hypercrawl/mcp-server
 * verbs.ts (which this package cannot import: the server depends on it).
 * packages/mcp-server/src/verbs-plan.test.ts fails when they drift.
 */
const BROWSER_STEPS = [
  "navigate", "click", "type", "select", "scroll", "key", "upload", "download", "screenshot", "evaluate", "tab_open", "tab_close",
] as const;
export const PLAN_VERB_ACTIONS: Record<(typeof PLAN_VERBS)[number], { actions: readonly string[]; defaultAction?: string }> = {
  hypercrawl_read: { actions: [] },
  hypercrawl_data: { actions: ["get", "acquire", "extract", "generate", "inspect", "quality", "platform", "site"], defaultAction: "get" },
  hypercrawl_act: { actions: [...BROWSER_STEPS, "snapshot", "agent", "apply", "script"] },
  hypercrawl_find: { actions: ["search", "map", "platform"], defaultAction: "search" },
  hypercrawl_session: {
    actions: ["list", "save", "delete", "check", "login_start", "login_status", "verify", "open", "close", "tabs"],
  },
};

/** Arg keys hypercrawl_act takes (its facade is not passthrough: anything else is rejected). */
export const PLAN_ACT_ARG_KEYS: readonly string[] = [
  "action", "sessionId", "url", "waitUntil", "ref", "selector", "role", "text", "x", "y", "clear", "submit", "value", "key",
  "direction", "amount", "paths", "filename", "index", "script", "arg", "goal", "driver", "schema", "allowDomains",
  "allowActions", "maxSteps", "maxUsd", "backend", "headless", "snapshot", "profile", "context", "storageState", "confirm",
  "idempotencyKey", "scriptId", "inputs", "author",
];

/** act actions with a dry-run gate in the act verb: they commit only on confirm:true with an idempotencyKey. */
export const PLAN_GATED_ACT_ACTIONS: readonly string[] = ["apply", "script"];
/** act actions that change nothing outside the caller's browser view. */
const PLAN_VIEW_ACT_ACTIONS: readonly string[] = ["navigate", "snapshot", "screenshot", "scroll", "tab_open", "tab_close"];

const StepId = z.string().regex(/^[a-z][a-z0-9_]*$/, "step id: lower-case letters, digits, _");
const base = {
  id: StepId,
  description: z.string().min(1),
  dependsOn: z.array(z.string()).default([]),
};

const VerbStep = z.object({
  ...base,
  kind: z.literal("verb"),
  verb: z.enum(PLAN_VERBS),
  args: z.record(z.string(), ArgValueSchema),
  forEach: RefSchema.optional(),
}).strict();

const ComputeStep = z.object({
  ...base,
  kind: z.literal("compute"),
  op: z.enum(["pick", "rank", "collect"]),
  input: RefSchema,
  /** pick: fields to keep (the item url is always kept, to join with read). */
  fields: z.array(z.string().min(1)).optional(),
  /** rank: field to order by. */
  by: z.string().min(1).optional(),
  order: z.enum(["asc", "desc"]).optional(),
  limit: z.number().int().positive().optional(),
}).strict();

const CallerInputStep = z.object({
  ...base,
  kind: z.literal("caller_input"),
  name: z.string().min(1),
  /** Always the caller: HyperCrawl never produces this value. */
  source: z.literal("caller"),
}).strict();

export const StepSchema = z.discriminatedUnion("kind", [VerbStep, ComputeStep, CallerInputStep]);
export type PlanStep = z.infer<typeof StepSchema>;

/** Verb actions that run an LLM inside HyperCrawl. Not allowed in a plan. */
const LLM_ACTIONS: Record<string, readonly string[]> = {
  hypercrawl_data: ["generate", "acquire"],
  hypercrawl_act: ["agent"],
};
/** act args that carry authored content, at any depth: only the caller (or a literal) may supply them. */
const CONTENT_KEYS = new Set(["text", "body", "content", "title", "message", "caption"]);

/** [path, value] of every content-key entry in act args, at any depth. */
function contentEntries(value: unknown, path: string[] = [], out: Array<[string[], unknown]> = []) {
  if (Array.isArray(value)) value.forEach((v, i) => contentEntries(v, [...path, String(i)], out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k.startsWith("$")) continue;
      if (CONTENT_KEYS.has(k)) out.push([[...path, k], v]);
      else contentEntries(v, [...path, k], out);
    }
  }
  return out;
}
const isCallerValue = (v: unknown) =>
  typeof v === "string" || (v !== null && typeof v === "object" && !Array.isArray(v)
    && Object.keys(v).length === 1 && typeof (v as { $input?: unknown }).$input === "string");

/** Paths of every object carrying a $ref or $item key in `value`, at any depth (scraped values). */
function scrapedRefPaths(value: unknown, path: string[] = [], out: string[][] = []): string[][] {
  if (Array.isArray(value)) value.forEach((v, i) => scrapedRefPaths(v, [...path, String(i)], out));
  else if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (Object.hasOwn(o, "$ref") || Object.hasOwn(o, "$item")) out.push(path);
    for (const [k, v] of Object.entries(o)) if (k !== "$ref" && k !== "$item") scrapedRefPaths(v, [...path, k], out);
  }
  return out;
}

function refsIn(value: unknown, out: { refs: string[]; items: number; inputs: string[] }) {
  if (Array.isArray(value)) {
    for (const v of value) refsIn(v, out);
  } else if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (typeof o.$ref === "string") out.refs.push(o.$ref);
    else if (typeof o.$item === "string") out.items++;
    else if (typeof o.$input === "string") out.inputs.push(o.$input);
    else for (const v of Object.values(o)) refsIn(v, out);
  }
  return out;
}

export const PlanSchema = z.object({
  template: z.string().min(1),
  version: z.literal(1),
  steps: z.array(StepSchema).min(1),
}).strict().superRefine((plan, ctx) => {
  const seen = new Set<string>();
  const inputs = new Set<string>();
  plan.steps.forEach((step, i) => {
    const issue = (message: string, ...path: (string | number)[]) => ctx.addIssue({ code: "custom", message, path: ["steps", i, ...path] });
    if (seen.has(step.id)) issue(`duplicate step id "${step.id}"`, "id");
    const earlier = (ref: string, where: string) => {
      const id = ref.split(".")[0]!;
      if (!seen.has(id)) issue(`${where} "${ref}" must name an earlier step`);
    };
    step.dependsOn.forEach((d) => earlier(d, "dependsOn"));
    if (step.kind === "verb") {
      const found = refsIn(step.args, { refs: [], items: 0, inputs: [] });
      found.refs.forEach((r) => earlier(r, "$ref"));
      found.inputs.forEach((n) => { if (!inputs.has(n)) issue(`$input "${n}" must name an earlier caller_input step`); });
      if (step.forEach) earlier(step.forEach.$ref, "forEach");
      else if (found.items > 0) issue("$item is only allowed in a step with forEach", "args");
      const table = PLAN_VERB_ACTIONS[step.verb];
      const given = step.args.action;
      let action: string | undefined;
      if (given !== undefined && typeof given !== "string") {
        issue(`${step.verb} action must be a literal string (a reference could not be checked)`, "args", "action");
      } else if (table.actions.length === 0) {
        if (given !== undefined) issue(`${step.verb} takes no action`, "args", "action");
      } else if (given === undefined) {
        if (table.defaultAction) action = table.defaultAction;
        else issue(`${step.verb} needs an action (one of ${table.actions.join(", ")})`, "args", "action");
      } else if (!table.actions.includes(given)) {
        issue(`${step.verb} action must be one of ${table.actions.join(", ")} (got "${given}")`, "args", "action");
      } else action = given;
      if (action && LLM_ACTIONS[step.verb]?.includes(action)) {
        issue(`${step.verb} action=${action} runs an LLM inside HyperCrawl; plans may not use it (the caller's LLM writes content)`, "args", "action");
      }
      if (step.verb === "hypercrawl_act") {
        for (const k of Object.keys(step.args)) {
          if (!PLAN_ACT_ARG_KEYS.includes(k)) issue(`hypercrawl_act does not take "${k}"`, "args", k);
        }
        if (action && action !== "agent" && !PLAN_GATED_ACT_ACTIONS.includes(action) && !PLAN_VIEW_ACT_ACTIONS.includes(action)) {
          issue(
            `act action=${action} commits with no dry-run gate; a plan may commit only through ${PLAN_GATED_ACT_ACTIONS.join(", ")}`,
            "args", "action",
          );
        }
        // A committing step's args (profile, inputs, url, ...) come only from the caller or literals:
        // any reference to an earlier step's output could carry scraped content into the commit.
        if (action && PLAN_GATED_ACT_ACTIONS.includes(action)) {
          for (const path of scrapedRefPaths(step.args)) {
            issue(`act action=${action} commits; ${path.join(".") || "args"} may not reference an earlier step ($ref/$item): use a caller_input or a literal`, "args", ...path);
          }
        }
        for (const [path, v] of contentEntries(step.args)) {
          if (!isCallerValue(v)) issue(`act ${path.join(".")} must come from the caller (a caller_input step) or be a literal`, "args", ...path);
        }
        if (step.args.confirm === true && (typeof step.args.idempotencyKey !== "string" || !step.args.idempotencyKey)) {
          issue("confirm:true on an act step needs an idempotencyKey", "args", "confirm");
        }
      }
    } else if (step.kind === "compute") {
      earlier(step.input.$ref, "input");
      if (step.op === "rank" && !step.by) issue("rank needs by", "by");
      if (step.op === "pick" && !step.fields?.length) issue("pick needs fields", "fields");
    } else {
      inputs.add(step.name);
    }
    seen.add(step.id);
  });
});
export type Plan = z.infer<typeof PlanSchema>;

export type PlanValidation = { ok: true; plan: Plan } | { ok: false; errors: string[] };

export function validatePlan(plan: unknown): PlanValidation {
  const r = PlanSchema.safeParse(plan);
  if (r.success) return { ok: true, plan: r.data };
  return { ok: false, errors: r.error.issues.map((i) => `${i.path.join(".") || "plan"}: ${i.message}`) };
}

export interface PlanTemplate<P extends z.ZodType = z.ZodType> {
  id: string;
  description: string;
  params: P;
  build: (params: z.infer<P>) => Plan;
}

function template<P extends z.ZodType>(t: PlanTemplate<P>): PlanTemplate<P> {
  return t;
}

const NichePostParams = z.object({
  niche: z.string().trim().min(1),
  platform: z.enum(["reddit", "x", "linkedin"]),
  /** How many top posts to read and rank. */
  limit: z.number().int().min(1).max(25).default(5),
  metrics: z.array(z.string().min(1)).min(1).default(["score", "comments", "views"]),
  rankBy: z.string().min(1).default("score"),
  /**
   * The compose/submit form page to post on (e.g. a subreddit's submit page). The
   * post step is hypercrawl_act action=apply on it: the act verb's only
   * dry-run-gated commit action, which fills the form and submits only on
   * confirm:true. Pass a logged-in session's storageState through the verb when
   * running the step.
   */
  composeUrl: z.string().url(),
  /** false (default): the act step is a dry-run preview (apply fills, never submits). */
  confirm: z.boolean().default(false),
  idempotencyKey: z.string().min(1).max(200).optional(),
}).strict();

const SiteRecordsParams = z.object({
  url: z.string().url(),
  limit: z.number().int().min(1).max(500).default(50),
  includePaths: z.array(z.string()).optional(),
}).strict();

export const PLAN_TEMPLATES = {
  niche_top_posts_to_post: template({
    id: "niche_top_posts_to_post",
    description:
      "Top posts in a niche -> read each -> extract metrics -> rank -> [caller writes the draft] -> act: post " +
      "(act apply on composeUrl, a dry-run unless confirm:true). " +
      "The draft is a caller_input: the caller's LLM writes it from the ranked posts.",
    params: NichePostParams,
    build: (p): Plan => ({
      template: "niche_top_posts_to_post",
      version: 1,
      steps: [
        {
          id: "find", kind: "verb", verb: "hypercrawl_find", dependsOn: [],
          description: `Find top ${p.platform} posts about the niche.`,
          args: { action: "platform", platform: p.platform, query: p.niche, limit: p.limit },
        },
        {
          id: "read", kind: "verb", verb: "hypercrawl_read", dependsOn: ["find"], forEach: { $ref: "find.results" },
          description: "Read each post.",
          args: { url: { $item: "url" } },
        },
        {
          id: "data", kind: "verb", verb: "hypercrawl_data", dependsOn: ["find"], forEach: { $ref: "find.results" },
          description: "Structured data for each post (engagement counts).",
          args: { action: "get", url: { $item: "url" } },
        },
        {
          id: "metrics", kind: "compute", op: "pick", dependsOn: ["data"], input: { $ref: "data" }, fields: p.metrics,
          description: "Extract the metrics from each post's data.",
        },
        {
          id: "rank", kind: "compute", op: "rank", dependsOn: ["metrics"], input: { $ref: "metrics" },
          by: p.rankBy, order: "desc", limit: p.limit,
          description: `Rank the posts by ${p.rankBy}.`,
        },
        {
          id: "draft", kind: "caller_input", name: "draft", source: "caller", dependsOn: ["read", "rank"],
          description: "The caller's LLM writes the post from the ranked posts and their text. HyperCrawl never writes it.",
        },
        {
          id: "post", kind: "verb", verb: "hypercrawl_act", dependsOn: ["draft"],
          description: p.confirm
            ? "Publish the caller's draft: act apply fills the compose form and submits it."
            : "Preview publishing the caller's draft (dry-run: act apply fills the compose form and does not submit; confirm:true with an idempotencyKey submits).",
          args: {
            action: "apply", url: p.composeUrl, profile: { fields: { body: { $input: "draft" } } },
            confirm: p.confirm, ...(p.idempotencyKey ? { idempotencyKey: p.idempotencyKey } : {}),
          },
        },
      ],
    }),
  }),
  site_records: template({
    id: "site_records",
    description: "Map a site's URLs, read structured data from each page, collect the records.",
    params: SiteRecordsParams,
    build: (p): Plan => ({
      template: "site_records",
      version: 1,
      steps: [
        {
          id: "map", kind: "verb", verb: "hypercrawl_find", dependsOn: [],
          description: "List the site's URLs.",
          args: { action: "map", url: p.url, maxPages: p.limit, ...(p.includePaths ? { includePaths: p.includePaths } : {}) },
        },
        {
          id: "data", kind: "verb", verb: "hypercrawl_data", dependsOn: ["map"], forEach: { $ref: "map.urls" },
          description: "Structured data for each page.",
          args: { action: "get", url: { $item: "url" } },
        },
        {
          id: "collect", kind: "compute", op: "collect", dependsOn: ["data"], input: { $ref: "data" },
          description: "Collect the records.",
        },
      ],
    }),
  }),
} as const;

export type PlanTemplateId = keyof typeof PLAN_TEMPLATES;

/** Validate params against the template, build the plan and validate it. Throws on any error. */
export function buildPlan(templateId: string, params: unknown): Plan {
  if (!Object.hasOwn(PLAN_TEMPLATES, templateId)) {
    throw new Error(`unknown plan template "${templateId}"; known: ${Object.keys(PLAN_TEMPLATES).join(", ")}`);
  }
  const t = PLAN_TEMPLATES[templateId as PlanTemplateId] as PlanTemplate;
  const parsed = t.params.safeParse(params);
  if (!parsed.success) {
    throw new Error(`${templateId} params: ${parsed.error.issues.map((i) => `${i.path.join(".") || "params"}: ${i.message}`).join("; ")}`);
  }
  const r = validatePlan(t.build(parsed.data));
  if (!r.ok) throw new Error(`${templateId}: invalid plan: ${r.errors.join("; ")}`);
  return r.plan;
}
