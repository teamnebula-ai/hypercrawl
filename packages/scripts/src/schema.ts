/**
 * Script schema (P7.3). A Script is a deterministic, versioned recipe for one
 * intent on one site: typed inputs, steps with locator fallbacks and per-step
 * timeouts, postconditions that prove success, an idempotency key derived from
 * the inputs, and the F4 structure fingerprint of each page it touches.
 *
 * Caller-supplied inputs are data, never instructions: they only ever fill
 * `{{inputs.name}}` slots in step text/values/locators.
 */
import { z } from "zod";
import { templateRefs } from "./template.js";

export const SCRIPT_SCHEMA_VERSION = 1 as const;
export const DEFAULT_STEP_TIMEOUT_MS = 5000;
export const MAX_STEP_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------
// Locators: tried in order. Under structure "reuse" only the first is used;
// under "heal" the whole list is the fallback cascade.

export const LocatorSchema = z.discriminatedUnion("by", [
  z.object({ by: z.literal("role"), role: z.string().min(1), name: z.string().min(1), exact: z.boolean().optional() }).strict(),
  z.object({ by: z.literal("label"), label: z.string().min(1), exact: z.boolean().optional() }).strict(),
  z.object({ by: z.literal("text"), text: z.string().min(1), exact: z.boolean().optional() }).strict(),
  z.object({ by: z.literal("css"), selector: z.string().min(1) }).strict(),
]);
export type Locator = z.infer<typeof LocatorSchema>;

export const TargetSchema = z.array(LocatorSchema).min(1).max(8);

// ---------------------------------------------------------------------------
// F4 structure fingerprint (shape of @hypercrawl/core StructureFingerprint).

export const StructureFingerprintSchema = z.object({
  v: z.literal(1),
  root: z.string(),
  nodes: z.number().int().nonnegative(),
  regions: z.array(z.tuple([z.string(), z.string(), z.number()])),
  sketch: z.string(),
  deps: z.record(z.string(), z.array(z.tuple([z.string(), z.string()]))).optional(),
});

export const PageSchema = z
  .object({
    id: z.string().min(1),
    /** Regex the page URL must match when it is checked. */
    urlPattern: z.string().min(1),
    fingerprint: StructureFingerprintSchema,
    /** CSS selectors whose dependency regions (fingerprint.deps) decide reuse/heal. */
    dependsOn: z.array(z.string().min(1)).default([]),
  })
  .strict();

// ---------------------------------------------------------------------------
// Steps.

const StepId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "step id: letters, digits, _ or -");
const base = {
  id: StepId,
  timeoutMs: z.number().int().positive().max(MAX_STEP_TIMEOUT_MS).default(DEFAULT_STEP_TIMEOUT_MS),
  /** After this step completes, the browser is on this page: check its structure. */
  expectPage: z.string().min(1).optional(),
};
const acting = { ...base, irreversible: z.boolean().default(false) };

export const StepSchema = z.discriminatedUnion("kind", [
  z.object({ ...base, kind: z.literal("navigate"), url: z.string().min(1) }).strict(),
  z
    .object({
      ...base,
      kind: z.literal("wait_for"),
      target: TargetSchema.optional(),
      urlPattern: z.string().min(1).optional(),
      ms: z.number().int().positive().max(MAX_STEP_TIMEOUT_MS).optional(),
    })
    .strict(),
  z.object({ ...acting, kind: z.literal("click"), target: TargetSchema }).strict(),
  z
    .object({
      ...acting,
      kind: z.literal("type"),
      target: TargetSchema,
      text: z.string(),
      clear: z.boolean().default(true),
      submit: z.boolean().default(false),
    })
    .strict(),
  z.object({ ...acting, kind: z.literal("select"), target: TargetSchema, value: z.string() }).strict(),
  z.object({ ...acting, kind: z.literal("upload"), target: TargetSchema, files: z.array(z.string().min(1)).min(1) }).strict(),
  z
    .object({ ...base, kind: z.literal("scroll"), direction: z.enum(["up", "down"]), amount: z.number().int().positive().optional() })
    .strict(),
  z
    .object({
      ...base,
      kind: z.literal("assert"),
      target: TargetSchema.optional(),
      containsText: z.string().optional(),
      urlPattern: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      kind: z.literal("extract"),
      target: TargetSchema,
      as: z.string().regex(/^[A-Za-z_][\w]*$/),
      /** Attribute to read; text content when absent. */
      attribute: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      kind: z.literal("capture_url"),
      as: z.string().regex(/^[A-Za-z_][\w]*$/),
      /** Optional regex; named groups are captured too. */
      pattern: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      kind: z.literal("duplicate_check"),
      /** If an element matching this (and containing the text) is present, the action already happened. */
      target: TargetSchema,
      containsText: z.string().optional(),
      /**
       * The text must be the WHOLE text of the matched element or of one of its descendants
       * (whitespace-normalised), not just a substring: "gm" must not match "gm everyone".
       */
      exact: z.boolean().default(false),
    })
    .strict(),
]);
export type Step = z.infer<typeof StepSchema>;
export type StepKind = Step["kind"];

/** Step kinds that act on the page (and may be irreversible). */
export const ACTING_KINDS: ReadonlySet<StepKind> = new Set(["click", "type", "select", "upload"]);

// ---------------------------------------------------------------------------
// Postconditions: all must hold for the run to count as verified.

export const PostconditionSchema = z.discriminatedUnion("kind", [
  /** The final URL matches; named groups are added to `captured`. */
  z.object({ kind: z.literal("url_matches"), pattern: z.string().min(1) }).strict(),
  /** An element is present (optionally containing text, e.g. the posted message). */
  z.object({ kind: z.literal("element_present"), target: TargetSchema, containsText: z.string().optional() }).strict(),
  /** A captured value exists (and optionally matches a regex). */
  z.object({ kind: z.literal("captured"), key: z.string().min(1), pattern: z.string().min(1).optional() }).strict(),
]);
export type Postcondition = z.infer<typeof PostconditionSchema>;

export const InputSpecSchema = z
  .object({
    type: z.enum(["string", "number", "boolean", "url", "file"]),
    required: z.boolean().default(true),
    maxLength: z.number().int().positive().optional(),
  })
  .strict();
export type InputSpec = z.infer<typeof InputSpecSchema>;

export const INTENTS = ["post", "reply", "comment", "form_fill", "login_check", "read"] as const;
export type Intent = (typeof INTENTS)[number];
/** Intents that change something on the site; they must prove success. */
export const ACTION_INTENTS: ReadonlySet<Intent> = new Set(["post", "reply", "comment", "form_fill"]);

const isRegex = (s: string) => {
  try {
    new RegExp(s);
    return true;
  } catch {
    return false;
  }
};

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
/**
 * A concrete hostname: an IPv4 literal, "localhost", or two or more DNS labels
 * ending in an alphabetic TLD. Bare suffixes ("com", "test"), wildcards, URLs,
 * paths and ports are refused, since subdomains of the host are allowed too.
 */
export function isConcreteHost(host: string): boolean {
  if (host === "localhost" || IPV4.test(host)) return true;
  if (host.length > 253) return false;
  const labels = host.split(".");
  return labels.length >= 2 && labels.every((l) => LABEL.test(l)) && /^[a-z]{2,63}$/i.test(labels.at(-1)!);
}
const HostSchema = z.string().min(1).refine(isConcreteHost, "must be a concrete hostname (e.g. example.org), not a bare suffix, wildcard, URL or host:port");

export const ScriptSchema = z
  .object({
    schemaVersion: z.literal(SCRIPT_SCHEMA_VERSION),
    id: z.string().min(1).max(200),
    version: z.number().int().positive(),
    status: z.enum(["draft", "verified", "flagged", "retired"]).default("draft"),
    site: z
      .object({
        /** Hostname the script may navigate to (subdomains included). */
        host: HostSchema,
        hostAliases: z.array(HostSchema).default([]),
        pathPattern: z.string().min(1).optional(),
      })
      .strict(),
    intent: z.enum(INTENTS),
    description: z.string().optional(),
    inputs: z.record(z.string().regex(/^[A-Za-z_][\w]*$/), InputSpecSchema).default({}),
    pages: z.array(PageSchema).default([]),
    steps: z.array(StepSchema).min(1).max(200),
    postconditions: z.array(PostconditionSchema).default([]),
    /** Key template over inputs, e.g. "{{inputs.thread}}|{{inputs.text}}". Required with irreversible steps. */
    idempotency: z.object({ key: z.string().min(1) }).strict().optional(),
    /** How to report the result URL; default the URL after verification. */
    result: z.object({ url: z.string().min(1).optional() }).strict().optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    const issue = (message: string, path: (string | number)[] = []) => ctx.addIssue({ code: "custom", message, path });
    const pageIds = new Set<string>();
    s.pages.forEach((p, i) => {
      if (pageIds.has(p.id)) issue(`duplicate page id "${p.id}"`, ["pages", i, "id"]);
      pageIds.add(p.id);
      if (!isRegex(p.urlPattern)) issue(`invalid regex in page "${p.id}" urlPattern`, ["pages", i, "urlPattern"]);
    });
    if (s.site.pathPattern && !isRegex(s.site.pathPattern)) issue("invalid regex in site.pathPattern", ["site", "pathPattern"]);

    const inputs = new Set(Object.keys(s.inputs));
    const captured = new Set<string>();
    const checkTpl = (text: string | undefined, path: (string | number)[], allowCaptured: Set<string>) => {
      if (text === undefined) return;
      for (const ref of templateRefs(text)) {
        if (ref.scope === "inputs" && !inputs.has(ref.name)) issue(`template references undeclared {{inputs.${ref.name}}}`, path);
        if (ref.scope === "captured" && !allowCaptured.has(ref.name))
          issue(`template references {{captured.${ref.name}}} before it is captured`, path);
      }
    };
    const checkTarget = (target: Locator[] | undefined, path: (string | number)[], allow: Set<string>) =>
      target?.forEach((l, j) => {
        const v = l.by === "role" ? l.name : l.by === "label" ? l.label : l.by === "text" ? l.text : l.selector;
        checkTpl(v, [...path, j], allow);
      });

    const stepIds = new Set<string>();
    let irreversible = false;
    s.steps.forEach((step, i) => {
      const at = ["steps", i];
      if (stepIds.has(step.id)) issue(`duplicate step id "${step.id}"`, [...at, "id"]);
      stepIds.add(step.id);
      if (step.expectPage !== undefined && !pageIds.has(step.expectPage)) issue(`unknown page "${step.expectPage}"`, [...at, "expectPage"]);
      if ("irreversible" in step && step.irreversible) irreversible = true;
      // Pressing Enter in a composer submits it: that is the irreversible action itself.
      if (step.kind === "type" && step.submit && !step.irreversible)
        issue(`type step "${step.id}" submits, so it must be marked irreversible`, [...at, "irreversible"]);
      if ("target" in step) checkTarget(step.target, [...at, "target"], captured);
      switch (step.kind) {
        case "navigate":
          checkTpl(step.url, [...at, "url"], captured);
          break;
        case "type":
          checkTpl(step.text, [...at, "text"], captured);
          break;
        case "select":
          checkTpl(step.value, [...at, "value"], captured);
          break;
        case "upload":
          step.files.forEach((f, j) => checkTpl(f, [...at, "files", j], captured));
          break;
        case "wait_for": {
          const n = [step.target, step.urlPattern, step.ms].filter((x) => x !== undefined).length;
          if (n !== 1) issue("wait_for needs exactly one of target, urlPattern, ms", at);
          if (step.urlPattern && !isRegex(step.urlPattern)) issue("invalid regex in wait_for urlPattern", [...at, "urlPattern"]);
          break;
        }
        case "assert":
          if (!step.target && !step.urlPattern) issue("assert needs a target or a urlPattern", at);
          if (step.urlPattern && !isRegex(step.urlPattern)) issue("invalid regex in assert urlPattern", [...at, "urlPattern"]);
          checkTpl(step.containsText, [...at, "containsText"], captured);
          break;
        case "duplicate_check":
          checkTpl(step.containsText, [...at, "containsText"], captured);
          break;
        case "extract":
          captured.add(step.as);
          break;
        case "capture_url":
          if (step.pattern && !isRegex(step.pattern)) issue("invalid regex in capture_url pattern", [...at, "pattern"]);
          captured.add(step.as);
          if (step.pattern && isRegex(step.pattern)) for (const g of namedGroups(step.pattern)) captured.add(g);
          break;
      }
    });

    // Postconditions may read everything captured by steps plus earlier url_matches groups.
    const all = new Set(captured);
    s.postconditions.forEach((p, i) => {
      const at = ["postconditions", i];
      if (p.kind === "url_matches") {
        if (!isRegex(p.pattern)) issue("invalid regex in url_matches pattern", [...at, "pattern"]);
        else for (const g of namedGroups(p.pattern)) all.add(g);
      } else if (p.kind === "element_present") {
        checkTarget(p.target, [...at, "target"], all);
        checkTpl(p.containsText, [...at, "containsText"], all);
      } else if (p.pattern && !isRegex(p.pattern)) issue("invalid regex in captured pattern", [...at, "pattern"]);
    });
    checkTpl(s.result?.url, ["result", "url"], all);

    // Dry-run safety rests on the irreversible marker: an intent that changes the
    // site without one would really act during the default dry run.
    if (ACTION_INTENTS.has(s.intent) && !irreversible)
      issue(`intent "${s.intent}" changes the site, so the step that commits it must be marked irreversible`, ["steps"]);
    // Redesign detection is not optional for a script that commits something: every
    // navigation names the page it lands on, and no acting step runs before at
    // least one stored fingerprint has been compared with the live page.
    if (irreversible) {
      if (s.pages.length === 0) issue("a script with an irreversible step must store the structure fingerprint of its pages", ["pages"]);
      let checked = false;
      s.steps.forEach((step, i) => {
        if (step.kind === "navigate" && step.expectPage === undefined)
          issue(`navigate step "${step.id}" must declare expectPage in a script with an irreversible step`, ["steps", i, "expectPage"]);
        if (ACTING_KINDS.has(step.kind) && !checked)
          issue(`acting step "${step.id}" runs before any page structure check (expectPage)`, ["steps", i]);
        if (step.expectPage !== undefined) checked = true;
      });
    }
    if (irreversible && !s.idempotency) issue("a script with an irreversible step must declare idempotency.key", ["idempotency"]);
    if (s.idempotency) checkTpl(s.idempotency.key, ["idempotency", "key"], new Set());
    if ((irreversible || ACTION_INTENTS.has(s.intent)) && s.postconditions.length === 0)
      issue(`intent "${s.intent}" needs at least one postcondition to prove success`, ["postconditions"]);
  });

export type Script = z.infer<typeof ScriptSchema>;
export type ScriptInput = z.input<typeof ScriptSchema>;
export type ScriptPage = Script["pages"][number];

/** Names of `(?<name>...)` groups in a regex source. */
export function namedGroups(pattern: string): string[] {
  return [...pattern.matchAll(/\(\?<([A-Za-z_][\w]*)>/g)].map((m) => m[1]!);
}

export type ParseResult = { ok: true; script: Script } | { ok: false; issues: string[] };

/** Validate an untrusted script document. */
export function parseScript(input: unknown): ParseResult {
  const r = ScriptSchema.safeParse(input);
  if (r.success) return { ok: true, script: r.data };
  return { ok: false, issues: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
}

export type InputValues = Record<string, string | number | boolean>;
export type InputCheck = { ok: true; inputs: InputValues } | { ok: false; issues: string[] };

/** Check caller inputs against the script's declared inputs. Unknown keys are rejected. */
export function validateInputs(script: Script, raw: Record<string, unknown>): InputCheck {
  const issues: string[] = [];
  const out: InputValues = {};
  for (const k of Object.keys(raw)) if (!(k in script.inputs)) issues.push(`unknown input "${k}"`);
  for (const [name, spec] of Object.entries(script.inputs)) {
    const v = raw[name];
    if (v === undefined || v === null || v === "") {
      if (spec.required) issues.push(`missing required input "${name}"`);
      continue;
    }
    const want = spec.type === "number" ? "number" : spec.type === "boolean" ? "boolean" : "string";
    if (typeof v !== want) {
      issues.push(`input "${name}" must be a ${spec.type}`);
      continue;
    }
    if (spec.type === "url") {
      try {
        const u = new URL(v as string);
        if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("scheme");
      } catch {
        issues.push(`input "${name}" must be an http(s) URL`);
        continue;
      }
    }
    if (typeof v === "string" && spec.maxLength !== undefined && v.length > spec.maxLength)
      issues.push(`input "${name}" is longer than ${spec.maxLength}`);
    out[name] = v as string | number | boolean;
  }
  return issues.length ? { ok: false, issues } : { ok: true, inputs: out };
}
