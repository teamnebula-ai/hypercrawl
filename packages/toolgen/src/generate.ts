import {
  SelectorSetSchema,
  TemplateSchema,
  ToolDefSchema,
  type Selector,
  type SelectorSet,
  type Template,
  type ToolDef,
} from "@hypercrawl/shared";
import { probePage, stampStructure, type PageProbe } from "@hypercrawl/core";
import { z } from "zod";
import { buildPrompt, buildRepairPrompt, type SelectorFailure } from "./prompt.js";

export interface LlmClient {
  complete(prompt: string, signal?: AbortSignal): Promise<string>;
  /**
   * Metered variant: the text plus what the completion cost in USD. Clients
   * that pay per token (Anthropic) implement it; free local legs need not.
   */
  completeWithUsage?(prompt: string, signal?: AbortSignal): Promise<{ text: string; usdCost: number }>;
}

/** One completion, reporting its cost through `onUsdCost` when the client meters usage. */
async function ask(llm: LlmClient, prompt: string, input: GenerateInput): Promise<string> {
  if (!llm.completeWithUsage) return llm.complete(prompt, input.signal);
  const { text, usdCost } = await llm.completeWithUsage(prompt, input.signal);
  if (usdCost > 0) input.onUsdCost?.(usdCost);
  return text;
}

export interface GenerateInput {
  url: string;
  html: string;
  now?: string;
  signal?: AbortSignal;
  // Optional caller-specified field names for extract tools. When given, the
  // LLM is asked for exactly these; missing ones go through the repair round
  // and unrequested extract fields are dropped.
  fields?: string[];
  /** Called with each paid completion's USD cost (the daily spend ledger). */
  onUsdCost?: (usd: number) => void;
}

function stripFences(s: string): string {
  // Multi-line fenced block (possibly surrounded by prose): the opening fence's
  // info string runs to the first newline; the CLOSING fence is anchored to a
  // line boundary (`\n``` ` then whitespace/EOF) instead of the first ``` anywhere.
  // A valid JSON body can never hold a real newline inside a string, so `\n``` `
  // can only be the closing delimiter — a payload that itself contains an inline
  // ``` (e.g. a code sample the model copied into a field) is no longer truncated
  // mid-parse (#114). This is the common case.
  const m = s.match(/```(?:json)?[^\n]*\n([\s\S]*?)\n```(?:\s|$)/);
  if (m) return m[1]!.trim();
  // Compact single-line fence, e.g. ```json{"tools":[]}``` (no newline anywhere —
  // a habit of smaller/quantized models). The line-anchored regex above can't
  // match it, so the old code returned the string WITH fences and JSON.parse threw
  // ("LLM did not return valid JSON"), losing the whole generation — the same F6
  // failure #115 fixed in the Hermes parser (som-step already handled it). Strip a
  // leading ``` + optional alnum language tag and the trailing ``` (both anchored).
  const trimmed = s.trim();
  if (trimmed.startsWith("```") && trimmed.endsWith("```")) {
    return trimmed.replace(/^```[a-zA-Z0-9]*/, "").replace(/```$/, "").trim();
  }
  return trimmed;
}

/** Index of the matching `}` for the object that starts at `start`, or -1. */
function matchingObjectEnd(text: string, start: number): number {
  if (text[start] !== "{") return -1;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Recover `{ tools: [...] }` when the model cut off mid-token. Keeps every
 * complete top-level object in the tools array that still JSON-parses; a
 * trailing half-object is dropped. Returns undefined when nothing usable remains.
 */
export function recoverTruncatedToolsPayload(text: string): { tools: unknown[] } | undefined {
  const marker = text.match(/"tools"\s*:\s*\[/);
  if (!marker || marker.index === undefined) return undefined;
  let i = marker.index + marker[0].length;
  const tools: unknown[] = [];
  while (i < text.length) {
    while (i < text.length && /[\s,]/.test(text[i]!)) i += 1;
    if (i >= text.length || text[i] === "]") break;
    if (text[i] !== "{") break;
    const end = matchingObjectEnd(text, i);
    if (end < 0) break;
    try {
      tools.push(JSON.parse(text.slice(i, end + 1)));
    } catch {
      break;
    }
    i = end + 1;
  }
  return tools.length > 0 ? { tools } : undefined;
}

function parseLlmToolsPayload(raw: string): unknown {
  const text = stripFences(raw);
  try {
    return JSON.parse(text);
  } catch {
    const recovered = recoverTruncatedToolsPayload(text);
    if (recovered) return recovered;
    throw new Error(`toolgen: LLM did not return valid JSON. Got: ${raw.slice(0, 200)}`);
  }
}

const ResponseSchema = z.object({ tools: z.array(ToolDefSchema) });

type FieldCheck = { set: SelectorSet } | { failure: string; tried: string[] };

// Validate one field's selectors against the page: keep only selectors that
// match (and, for extract tools, carry visible text; for single-value fields,
// match exactly one element). The best survivor becomes the primary, and heal
// hints (fingerprint, textHint, ariaHint) are captured from its element.
// A field the LLM did not flag either way is treated as a list when its name
// reads as a plural ("titles", "prices", "items"), so list pages are not
// rejected as over-broad. An explicit `multiple: false` always wins.
const NON_PLURAL_ENDINGS = /(ss|us|is|news|status|address|series|species)$/i;
export function looksLikeListField(field: string): boolean {
  const name = field.replace(/[_-]?(list|array)$/i, "s").toLowerCase();
  if (/(^|[_-])(list|items|all)([_-]|$)/.test(field.toLowerCase())) return true;
  return name.length > 2 && name.endsWith("s") && !NON_PLURAL_ENDINGS.test(name);
}

function checkField(page: PageProbe, set: SelectorSet, requireText: boolean, field = ""): FieldCheck {
  const ranked: Selector[] = [set.primary, ...[...set.fallbacks].sort((a, b) => b.confidence - a.confidence)];
  const tried = ranked.map((s) => s.selector);
  const inferred = set.multiple === undefined && field !== "" && looksLikeListField(field);
  const multiple = set.multiple === true || inferred;
  const valid: Selector[] = [];
  let firstFailure: string | undefined;
  for (const sel of ranked) {
    const p = page.probe(sel.selector);
    let why: string | undefined;
    if (p.invalid) why = "invalid CSS selector";
    else if (p.count === 0) why = "matches no element";
    else if (requireText && p.withText === 0) why = "matches only elements with no text";
    else if (!multiple && p.count > 1) why = `matches ${p.count} elements for a single-value field`;
    if (why) firstFailure ??= why;
    else valid.push(sel);
  }
  const [primary, ...fallbacks] = valid;
  if (!primary) return { failure: firstFailure ?? "no selectors", tried };
  const hints = page.hints(primary.selector);
  const out: SelectorSet = {
    ...set,
    primary: hints ? { ...primary, fingerprint: hints.fingerprint } : primary,
    fallbacks,
    ...(inferred ? { multiple: true } : {}),
  };
  delete out.textHint;
  delete out.ariaHint;
  if (hints?.textHint && !multiple) out.textHint = hints.textHint;
  if (hints?.ariaHint && !multiple) out.ariaHint = hints.ariaHint;
  return { set: out };
}

const RepairSchema = z.object({
  repairs: z.array(
    z.object({
      tool: z.string(),
      field: z.string(),
      primary: z.unknown(),
      fallbacks: z.array(z.unknown()).optional(),
      multiple: z.boolean().optional(),
    }),
  ),
});

function parseRepairs(raw: string): Map<string, SelectorSet> {
  const out = new Map<string, SelectorSet>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFences(raw));
  } catch {
    return out;
  }
  const r = RepairSchema.safeParse(parsed);
  if (!r.success) return out;
  for (const rep of r.data.repairs) {
    const set = SelectorSetSchema.safeParse({
      primary: rep.primary,
      fallbacks: rep.fallbacks ?? [],
      ...(rep.multiple !== undefined ? { multiple: rep.multiple } : {}),
    });
    if (set.success) out.set(`${rep.tool}\u0000${rep.field}`, set.data);
  }
  return out;
}

/**
 * Validate every generated selector against the input HTML, run ONE repair
 * round-trip with the LLM for the fields that failed, and drop selectors (then
 * fields, then selector tools) that still fail. Surviving fields carry a
 * fingerprint and text hint so the heal cascade can recover them later.
 */
async function validateAndRepair(
  tools: ToolDef[],
  input: GenerateInput,
  llm: LlmClient,
): Promise<ToolDef[]> {
  const page = probePage(input.html);
  const wanted = input.fields?.length ? new Set(input.fields) : undefined;
  const fixed = new Map<string, Record<string, SelectorSet>>(); // tool name -> good fields
  const failures: SelectorFailure[] = [];
  const failingSets = new Map<string, SelectorSet>();

  const selectorTools = tools.filter((t) => "selectors" in t._ghost_meta);
  const extractTools = selectorTools.filter((t) => t._ghost_meta.type === "extract");
  const presentWanted = new Set<string>();

  for (const tool of selectorTools) {
    const meta = tool._ghost_meta as Extract<ToolDef["_ghost_meta"], { selectors: unknown }>;
    const isExtract = meta.type === "extract";
    const good: Record<string, SelectorSet> = {};
    for (const [field, set] of Object.entries(meta.selectors)) {
      if (isExtract && wanted && !wanted.has(field)) continue;
      if (isExtract) presentWanted.add(field);
      const check = checkField(page, set, isExtract, field);
      if ("set" in check) good[field] = check.set;
      else {
        failures.push({ tool: tool.name, field, tried: check.tried, reason: check.failure });
        failingSets.set(`${tool.name}\u0000${field}`, set);
      }
    }
    fixed.set(tool.name, good);
  }
  // Requested fields the LLM did not produce at all: ask for them in the repair
  // round, attached to the first extract tool.
  const firstExtract = extractTools[0];
  if (wanted && firstExtract) {
    for (const field of wanted) {
      if (!presentWanted.has(field)) {
        failures.push({ tool: firstExtract.name, field, tried: [], reason: "field missing" });
      }
    }
  }

  if (failures.length > 0) {
    let repairs = new Map<string, SelectorSet>();
    try {
      const raw = await ask(llm, buildRepairPrompt(input.url, input.html, failures), input);
      repairs = parseRepairs(raw);
    } catch (err) {
      // Cancellation propagates; any other repair failure just leaves the
      // failing fields dropped (the first-round tools still ship).
      if (input.signal?.aborted) throw err;
    }
    for (const f of failures) {
      const rep = repairs.get(`${f.tool}\u0000${f.field}`);
      if (!rep) continue;
      const tool = selectorTools.find((t) => t.name === f.tool);
      const isExtract = tool?._ghost_meta.type === "extract";
      const check = checkField(page, rep, isExtract, f.field);
      if ("set" in check) fixed.get(f.tool)![f.field] = check.set;
    }
  }

  const out: ToolDef[] = [];
  for (const tool of tools) {
    if (!("selectors" in tool._ghost_meta)) {
      out.push(tool);
      continue;
    }
    const good = fixed.get(tool.name) ?? {};
    if (Object.keys(good).length === 0) continue; // nothing on this page backs it
    out.push({ ...tool, _ghost_meta: { ...tool._ghost_meta, selectors: good } });
  }
  return out;
}

export async function generateTemplate(input: GenerateInput, llm: LlmClient): Promise<Template> {
  const u = new URL(input.url);
  const domain = u.hostname;
  const url_pattern = `${u.hostname}${u.pathname}`;
  const now = input.now ?? new Date().toISOString();

  const raw = await ask(llm, buildPrompt(input.url, input.html, input.fields), input);
  const parsed: unknown = parseLlmToolsPayload(raw);

  // Prefer strict schema validation. When recovery returned a mixed list (complete
  // tools + junk), keep only ToolDef-valid entries instead of failing the run.
  let tools: ToolDef[];
  const strict = ResponseSchema.safeParse(parsed);
  if (strict.success) {
    tools = strict.data.tools;
  } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { tools?: unknown }).tools)) {
    tools = (parsed as { tools: unknown[] }).tools.flatMap((tool) => {
      const one = ToolDefSchema.safeParse(tool);
      return one.success ? [one.data] : [];
    });
    if (tools.length === 0) {
      throw new Error(`toolgen: LLM did not return valid JSON. Got: ${raw.slice(0, 200)}`);
    }
  } else {
    throw new Error(`toolgen: LLM did not return valid JSON. Got: ${raw.slice(0, 200)}`);
  }

  const validated = await validateAndRepair(tools, input, llm);
  if (tools.length > 0 && validated.length === 0) {
    throw new Error("toolgen: no generated selector matched the page (after one repair round)");
  }

  const stampedTools: ToolDef[] = validated.map((t) =>
    // Remember the page structure the selectors were generated on (revisit reuse check).
    stampStructure({ ...t, _ghost_meta: { ...t._ghost_meta, domain, url_pattern, generated_at: now } }, input.html),
  );
  return TemplateSchema.parse({
    domain, url_pattern, template_version: "1.0.0", version: 1, hit_count: 0,
    created_at: now, updated_at: now, tools: stampedTools,
  });
}
