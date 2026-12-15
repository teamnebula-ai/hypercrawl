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
 *    (pick fields, rank by a field, collect, filter). filter keeps the items for
 *    which every declarative predicate holds (field equals / notEquals / contains /
 *    matches a glob / notUrl, on a field path or the item itself), then the first
 *    `limit`. No code: the predicates are data, and filterItems is the reference.
 *  - caller_input: a value only the caller supplies. The draft of a post is
 *    one: the caller's own LLM writes it; HyperCrawl never generates it.
 *
 * Arg values are JSON literals or references: `{$ref: "step.path"}` (an earlier
 * step's output), `{$item: "path"}` (the forEach item; `{$item: "."}` is the item
 * itself, which is how a list of plain strings such as map's `urls` is iterated),
 * `{$input: "name"}` (an earlier caller_input). validatePlan enforces with zod that ids are unique,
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

const Scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const PredicateField = { field: z.string().min(1).optional() };
/**
 * One filter predicate, on `field` (a dotted path into an object item) or, without
 * field, on the item itself. Strict objects of literals: no references, no code.
 *  - equals / notEquals: strict equality with a literal;
 *  - contains: case-insensitive substring of a string value (or an array holding the value);
 *  - matches: case-insensitive glob over a string value (`*` any run, `?` one character);
 *  - notUrl: the value is not this URL (host case, a trailing slash and the fragment ignored).
 * A missing field fails every predicate.
 */
export const PredicateSchema = z.union([
  z.object({ ...PredicateField, equals: Scalar }).strict(),
  z.object({ ...PredicateField, notEquals: Scalar }).strict(),
  z.object({ ...PredicateField, contains: z.string().min(1) }).strict(),
  z.object({ ...PredicateField, matches: z.string().min(1).max(500) }).strict(),
  z.object({ ...PredicateField, notUrl: z.string().min(1) }).strict(),
]);
export type Predicate = z.infer<typeof PredicateSchema>;

const ComputeStep = z.object({
  ...base,
  kind: z.literal("compute"),
  op: z.enum(["pick", "rank", "collect", "filter"]),
  input: RefSchema,
  /** pick: fields to keep (the item url is always kept, to join with read). */
  fields: z.array(z.string().min(1)).optional(),
  /** rank: field to order by. */
  by: z.string().min(1).optional(),
  order: z.enum(["asc", "desc"]).optional(),
  /** filter: predicates that must all hold. */
  where: z.array(PredicateSchema).optional(),
  /** rank, filter: keep the first N. */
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
      if (step.op === "filter" && !step.where?.length && step.limit === undefined) issue("filter needs where or limit", "where");
      if (step.op !== "filter" && step.where !== undefined) issue("where applies to filter only", "where");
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

/**
 * The value at `path` in a forEach item: "." is the item itself (a string URL from map,
 * or a whole object); any other path walks object keys and numeric array indexes.
 * Undefined when a hop is missing or the item is not an object.
 */
export function itemAt(item: unknown, path: string): unknown {
  if (path === ".") return item;
  let v = item;
  for (const seg of path.split(".")) {
    if (v === null || typeof v !== "object") return undefined;
    v = Array.isArray(v) && /^\d+$/.test(seg) ? v[Number(seg)] : (v as Record<string, unknown>)[seg];
  }
  return v;
}

/** A URL in one spelling: lower-case host (URL does it), no fragment, no trailing slash. */
function sameUrlKey(v: string): string {
  try {
    const u = new URL(v.trim());
    u.hash = "";
    const s = u.toString();
    return s.endsWith("/") ? s.slice(0, -1) : s;
  } catch {
    return v.trim().replace(/\/+$/, "");
  }
}

/**
 * Glob match (`*` any run, `?` one character), case-insensitive, in linear time per
 * star (the classic two-pointer walk with one backtrack point, so no catastrophic backtracking).
 */
function globMatch(text: string, pattern: string): boolean {
  const t = text.toLowerCase();
  const p = pattern.toLowerCase();
  let ti = 0;
  let pi = 0;
  let star = -1;
  let mark = 0;
  while (ti < t.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === t[ti])) {
      ti++;
      pi++;
    } else if (pi < p.length && p[pi] === "*") {
      star = pi++;
      mark = ti;
    } else if (star >= 0) {
      pi = star + 1;
      ti = ++mark;
    } else return false;
  }
  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}

function holds(item: unknown, pred: Predicate): boolean {
  const v = pred.field === undefined ? item : itemAt(item, pred.field);
  if (v === undefined) return false;
  if ("equals" in pred) return v === pred.equals;
  if ("notEquals" in pred) return v !== pred.notEquals;
  if ("contains" in pred) {
    if (typeof v === "string") return v.toLowerCase().includes(pred.contains.toLowerCase());
    return Array.isArray(v) && v.includes(pred.contains);
  }
  if ("matches" in pred) return typeof v === "string" && globMatch(v, pred.matches);
  return typeof v !== "string" || sameUrlKey(v) !== sameUrlKey(pred.notUrl);
}

/** The filter compute op: items for which every predicate holds, then the first `limit`. */
export function filterItems<T>(items: readonly T[], where: readonly Predicate[] = [], limit?: number): T[] {
  const kept = items.filter((x) => where.every((p) => holds(x, p)));
  return limit === undefined ? kept : kept.slice(0, limit);
}

/** Join plans (each usually a template's) into one plan, validated as a whole. Throws on any error. */
export function chainPlans(template: string, plans: readonly Plan[]): Plan {
  const r = validatePlan({ template, version: 1, steps: plans.flatMap((p) => p.steps) });
  if (!r.ok) throw new Error(`${template}: invalid plan: ${r.errors.join("; ")}`);
  return r.plan;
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

/** A JSON literal with no $-keys: template params never carry references. */
type Literal = string | number | boolean | null | Literal[] | { [key: string]: Literal };
const LiteralSchema: z.ZodType<Literal> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(LiteralSchema), z.record(PlainKey, LiteralSchema)]),
);
const LiteralInputs = z.record(PlainKey, LiteralSchema);

const SinglePageReadParams = z.object({
  url: z.string().url(),
  /** read: markdown only. data: structured data only. both (default). */
  want: z.enum(["read", "data", "both"]).default("both"),
  /** A substring expected in the data (passed to the data verb). */
  needle: z.string().min(1).optional(),
  /** Anonymous HTTP GET only, for the read step. */
  public: z.boolean().optional(),
}).strict();

const ScriptFields = {
  /** The site the script runs on: the browser opens here and the script is authored here. */
  siteUrl: z.string().url(),
  scriptId: z.string().min(1),
  /** Literal inputs for the run (no references: a committing step takes only caller values and literals). */
  inputs: LiteralInputs.default({}),
  /** Inputs for authoring (e.g. the status URL a reply script is authored against). */
  authorInputs: LiteralInputs.optional(),
  /** false: run a script authored earlier (no author step). */
  author: z.boolean().default(true),
  /** The input the caller's draft fills (a caller_input step "draft" runs first). */
  draftInput: z.string().regex(/^[^$]/).optional(),
};
const ActionScriptParams = z.object({
  ...ScriptFields,
  /** false (default): dry run only. true: one commit after the dry run, with idempotencyKey. */
  confirm: z.boolean().default(false),
  idempotencyKey: z.string().min(1).max(200).optional(),
}).strict();

const FindParams = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("map"), url: z.string().url(), includePaths: z.array(z.string()).optional(),
    maxPages: z.number().int().min(1).max(500).optional(),
  }).strict(),
  z.object({ action: z.literal("search"), query: z.string().trim().min(1), maxResults: z.number().int().min(1).max(50).optional() }).strict(),
  z.object({ action: z.literal("platform"), platform: z.string().min(1), query: z.string().trim().min(1), limit: z.number().int().min(1).max(100).optional() }).strict(),
]);
const FindReadDataActParams = z.object({
  find: FindParams,
  /** Extra predicates over the found items (map: the seed is always dropped). */
  where: z.array(PredicateSchema).optional(),
  /** How many found items to read (default 1, the first that passes the filter). */
  pick: z.number().int().min(1).max(25).default(1),
  act: z.object({ ...ScriptFields, draftInput: z.string().regex(/^[^$]/) }).strict(),
  confirm: z.boolean().default(false),
  idempotencyKey: z.string().min(1).max(200).optional(),
}).strict();

type ScriptParams = z.infer<typeof ActionScriptParams>;

/** [draft] -> open a browser -> [caller: sessionId] -> author -> dry run -> [commit] -> close. */
function scriptSteps(p: ScriptParams): PlanStep[] {
  const sid = { $input: "sessionId" };
  const inputs: Record<string, ArgValue> = { ...(p.inputs as Record<string, ArgValue>) };
  if (p.draftInput) inputs[p.draftInput] = { $input: "draft" };
  const steps: PlanStep[] = [];
  if (p.draftInput) {
    steps.push({
      id: "draft", kind: "caller_input", name: "draft", source: "caller", dependsOn: [],
      description: `The caller writes the ${p.draftInput} input from the earlier outputs. HyperCrawl never writes it.`,
    });
  }
  steps.push(
    {
      id: "open", kind: "verb", verb: "hypercrawl_session", dependsOn: [],
      description: "Open a browser session on the site.", args: { action: "open", url: p.siteUrl },
    },
    {
      id: "session", kind: "caller_input", name: "sessionId", source: "caller", dependsOn: ["open"],
      description: "The sessionId the open step returned. The caller passes it on: a committing step may not reference an earlier step's output.",
    },
  );
  if (p.author) {
    steps.push({
      id: "author", kind: "verb", verb: "hypercrawl_act", dependsOn: ["session"],
      description: `Author ${p.scriptId} on this site.`,
      args: { action: "script", sessionId: sid, scriptId: p.scriptId, author: true, url: p.siteUrl, inputs: (p.authorInputs ?? {}) as Record<string, ArgValue> },
    });
  }
  steps.push({
    id: "dry", kind: "verb", verb: "hypercrawl_act", dependsOn: ["session"],
    description: "Dry run: the script stops before its irreversible step.",
    args: { action: "script", sessionId: sid, scriptId: p.scriptId, inputs },
  });
  if (p.confirm) {
    steps.push({
      id: "commit", kind: "verb", verb: "hypercrawl_act", dependsOn: ["dry"],
      description: "Commit, once (the idempotencyKey makes a retry replay the first result).",
      args: {
        action: "script", sessionId: sid, scriptId: p.scriptId, inputs, confirm: true,
        ...(p.idempotencyKey ? { idempotencyKey: p.idempotencyKey } : {}),
      },
    });
  }
  steps.push({
    id: "close", kind: "verb", verb: "hypercrawl_session", dependsOn: ["session"],
    description: "Close the browser.", args: { action: "close", sessionId: sid },
  });
  return steps;
}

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
          id: "read", kind: "verb", verb: "hypercrawl_read", dependsOn: ["find"], forEach: { $ref: "find.records" },
          description: "Read each post.",
          args: { url: { $item: "url" } },
        },
        {
          id: "data", kind: "verb", verb: "hypercrawl_data", dependsOn: ["find"], forEach: { $ref: "find.records" },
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
    description:
      "Map a site's URLs, read structured data from each page, collect the records. map lists plain URL " +
      "strings, so each is read with {$item: \".\"}; with includePaths the seed (which map always lists first) is filtered out.",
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
        ...(p.includePaths
          ? [{
            id: "pages", kind: "compute", op: "filter", dependsOn: ["map"], input: { $ref: "map.urls" }, where: [{ notUrl: p.url }],
            description: "Drop the seed: map lists it first even when includePaths excludes it.",
          } satisfies PlanStep]
          : []),
        {
          id: "data", kind: "verb", verb: "hypercrawl_data", dependsOn: [p.includePaths ? "pages" : "map"],
          forEach: { $ref: p.includePaths ? "pages" : "map.urls" },
          description: "Structured data for each page.",
          args: { action: "get", url: { $item: "." } },
        },
        {
          id: "collect", kind: "compute", op: "collect", dependsOn: ["data"], input: { $ref: "data" },
          description: "Collect the records.",
        },
      ],
    }),
  }),
  single_page_read: template({
    id: "single_page_read",
    description:
      "Read one page: markdown (read), structured data (data) or both. The read mode and data action are left " +
      "to the caller's router (data defaults to get).",
    params: SinglePageReadParams,
    build: (p): Plan => ({
      template: "single_page_read",
      version: 1,
      steps: [
        ...(p.want !== "data"
          ? [{
            id: "read", kind: "verb", verb: "hypercrawl_read", dependsOn: [], description: "Read the page as markdown.",
            args: { url: p.url, ...(p.public !== undefined ? { public: p.public } : {}) },
          } satisfies PlanStep]
          : []),
        ...(p.want !== "read"
          ? [{
            id: "data", kind: "verb", verb: "hypercrawl_data", dependsOn: [], description: "Structured data for the page.",
            args: { url: p.url, ...(p.needle ? { needle: p.needle } : {}) },
          } satisfies PlanStep]
          : []),
      ],
    }),
  }),
  action_script: template({
    id: "action_script",
    description:
      "Run one action script: open a browser, author the script on the site, dry run, then (confirm:true with an " +
      "idempotencyKey) commit once, and close. Inputs are literals; draftInput fills one input from a caller_input.",
    params: ActionScriptParams,
    build: (p): Plan => ({ template: "action_script", version: 1, steps: scriptSteps(p) }),
  }),
  find_read_data_act: template({
    id: "find_read_data_act",
    description:
      "Find (map, search or platform) -> filter (map: not the seed) to the first `pick` -> read -> data -> " +
      "[caller writes the draft] -> action script (dry run, then commit on confirm:true).",
    params: FindReadDataActParams,
    build: (p): Plan => {
      const f = p.find;
      const findArgs: Record<string, ArgValue> =
        f.action === "map"
          ? { action: "map", url: f.url, ...(f.includePaths ? { includePaths: f.includePaths } : {}), ...(f.maxPages ? { maxPages: f.maxPages } : {}) }
          : f.action === "search"
            ? { action: "search", query: f.query, ...(f.maxResults ? { maxResults: f.maxResults } : {}) }
            : { action: "platform", platform: f.platform, query: f.query, ...(f.limit ? { limit: f.limit } : {}) };
      const list = f.action === "map" ? "urls" : f.action === "search" ? "results" : "records";
      // map lists plain URL strings; search results and platform records are objects with a url.
      const urlOf = f.action === "map" ? "." : "url";
      const where: Predicate[] = [...(f.action === "map" ? [{ notUrl: f.url }] : []), ...(p.where ?? [])];
      const one = p.pick === 1;
      const url = (): ArgValue => (one ? { $ref: urlOf === "." ? "target.0" : "target.0.url" } : { $item: urlOf });
      const each = one ? {} : { forEach: { $ref: "target" } };
      return {
        template: "find_read_data_act",
        version: 1,
        steps: [
          { id: "find", kind: "verb", verb: "hypercrawl_find", dependsOn: [], description: `Find candidates (${f.action}).`, args: findArgs },
          {
            id: "target", kind: "compute", op: "filter", dependsOn: ["find"], input: { $ref: `find.${list}` }, limit: p.pick,
            ...(where.length ? { where } : {}),
            description: f.action === "map" ? "Drop the seed (map lists it first), keep the first match." : "Keep the first match.",
          },
          { id: "read", kind: "verb", verb: "hypercrawl_read", dependsOn: ["target"], description: "Read the target page.", args: { url: url() }, ...each },
          { id: "data", kind: "verb", verb: "hypercrawl_data", dependsOn: ["target"], description: "Structured data for the target page.", args: { url: url() }, ...each },
          ...scriptSteps({ ...p.act, confirm: p.confirm, ...(p.idempotencyKey ? { idempotencyKey: p.idempotencyKey } : {}) }),
        ],
      };
    },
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
