/**
 * Executes a planner Plan (@hypercrawl/router) through MCP tool calls: the caller
 * side of the planner, which no serving path has yet. Bench code only.
 *
 *  - verb: resolve the args ($ref, $item, $input), call the verb (once, or once per
 *    item of a forEach list). A `route` hook may turn one step into several attempts
 *    (the router's choice plus escalation); without one the args are called as given.
 *  - compute: pick / rank / collect / filter over an earlier output (filter is the
 *    planner's own filterItems).
 *  - caller_input: asks the caller (callerInput) for the value.
 *
 * Strict on purpose: a reference that does not resolve against the REAL output (for
 * example $item "url" on a list of strings) throws PlanExecError instead of guessing,
 * so a mismatch between a template and a verb's output shape shows up as a measured gap.
 */
import { filterItems, itemAt, type ArgValue, type Plan, type PlanStep } from "@hypercrawl/router";
import type { ToolResult, ToolSession } from "./session.js";

export class PlanExecError extends Error {
  /** shape: the plan does not fit the real outputs (a coverage gap). tool: a verb call failed (a result). */
  constructor(public stepId: string, message: string, public kind: "shape" | "tool" = "shape") {
    super(`step ${stepId}: ${message}`);
  }
}

export type VerbStep = Extract<PlanStep, { kind: "verb" }>;

/** One attempt the route hook asks for: the args to call with and a label (the router's candidate id). */
export interface RouteHook {
  (step: VerbStep, args: Record<string, unknown>, call: (args: Record<string, unknown>) => Promise<ToolResult>): Promise<ToolResult>;
}

export interface ExecOptions {
  session: Pick<ToolSession, "call">;
  callerInput: (name: string, outputs: Record<string, unknown>) => Promise<unknown>;
  timeoutMs: number;
  route?: RouteHook;
  /** Steps whose tool error is kept as their output instead of stopping the plan (independent steps). */
  tolerate?: (step: VerbStep) => boolean;
  /** Called after each step with its output. */
  onStep?: (stepId: string, output: unknown) => void;
}

export interface ExecResult {
  outputs: Record<string, unknown>;
  /** Raw tool results per verb step (a list for forEach steps). */
  results: Record<string, ToolResult | ToolResult[]>;
}

function parseOutput(r: ToolResult): unknown {
  try {
    return JSON.parse(r.text);
  } catch {
    return { text: r.text };
  }
}

/** Walk a dotted path (numeric segments index arrays). Undefined when any hop is missing. */
function walk(value: unknown, path: string[]): unknown {
  let v = value;
  for (const seg of path) {
    if (v === null || v === undefined) return undefined;
    if (Array.isArray(v) && /^\d+$/.test(seg)) v = v[Number(seg)];
    else if (typeof v === "object") v = (v as Record<string, unknown>)[seg];
    else return undefined;
  }
  return v;
}

function resolveRef(stepId: string, ref: string, outputs: Record<string, unknown>): unknown {
  const [id, ...path] = ref.split(".");
  if (!Object.hasOwn(outputs, id!)) throw new PlanExecError(stepId, `$ref "${ref}": step ${id} has no output`);
  const v = walk(outputs[id!], path);
  if (v === undefined) {
    const seen = JSON.stringify(outputs[id!]) ?? "undefined";
    throw new PlanExecError(stepId, `$ref "${ref}" does not resolve against the step's real output (${seen.slice(0, 240)})`);
  }
  return v;
}

function resolveItem(stepId: string, path: string, item: unknown): unknown {
  // "." is the item itself: how a plan iterates a list of plain strings (map's urls).
  if (path === ".") {
    if (item === undefined || item === null) throw new PlanExecError(stepId, '$item "." is empty');
    return itemAt(item, path);
  }
  if (item === null || typeof item !== "object") {
    throw new PlanExecError(stepId, `$item "${path}" needs an object item, but the list holds a ${item === null ? "null" : typeof item} (${JSON.stringify(item).slice(0, 80)})`);
  }
  const v = walk(item, path.split("."));
  if (v === undefined) throw new PlanExecError(stepId, `$item "${path}" is missing from the item`);
  return v;
}

function resolve(stepId: string, v: ArgValue, outputs: Record<string, unknown>, inputs: Record<string, unknown>, item?: { value: unknown }): unknown {
  if (Array.isArray(v)) return v.map((x) => resolve(stepId, x, outputs, inputs, item));
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, ArgValue>;
    if (typeof o.$ref === "string") return resolveRef(stepId, o.$ref, outputs);
    if (typeof o.$item === "string") {
      if (!item) throw new PlanExecError(stepId, "$item outside forEach");
      return resolveItem(stepId, o.$item, item.value);
    }
    if (typeof o.$input === "string") {
      if (!Object.hasOwn(inputs, o.$input)) throw new PlanExecError(stepId, `$input "${o.$input}" was not supplied`);
      return inputs[o.$input];
    }
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, resolve(stepId, x, outputs, inputs, item)]));
  }
  return v;
}

/** First value under `key` at any depth (breadth-first), for pick and rank over verb outputs. */
export function findField(value: unknown, key: string): unknown {
  const queue: unknown[] = [value];
  while (queue.length) {
    const v = queue.shift();
    if (Array.isArray(v)) queue.push(...v);
    else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (Object.hasOwn(o, key) && o[key] !== undefined && o[key] !== null && typeof o[key] !== "object") return o[key];
      queue.push(...Object.values(o));
    }
  }
  return undefined;
}

function asList(stepId: string, v: unknown): unknown[] {
  if (!Array.isArray(v)) throw new PlanExecError(stepId, `expected a list, got ${v === null ? "null" : typeof v}`);
  return v;
}

export async function executePlan(plan: Plan, o: ExecOptions): Promise<ExecResult> {
  const outputs: Record<string, unknown> = {};
  const inputs: Record<string, unknown> = {};
  const results: Record<string, ToolResult | ToolResult[]> = {};
  for (const step of plan.steps) {
    if (step.kind === "caller_input") {
      const v = await o.callerInput(step.name, outputs);
      inputs[step.name] = v;
      outputs[step.id] = v;
    } else if (step.kind === "compute") {
      const list = asList(step.id, resolveRef(step.id, step.input.$ref, outputs));
      if (step.op === "collect") outputs[step.id] = list;
      else if (step.op === "filter") outputs[step.id] = filterItems(list, step.where ?? [], step.limit);
      else if (step.op === "pick") {
        outputs[step.id] = list.map((x) => {
          const row: Record<string, unknown> = {};
          for (const f of [...new Set(["url", ...(step.fields ?? [])])]) {
            const v = findField(x, f);
            if (v !== undefined) row[f] = v;
          }
          return row;
        });
      } else {
        const by = step.by!;
        const num = (x: unknown) => {
          const n = Number(findField(x, by));
          return Number.isFinite(n) ? n : -Infinity;
        };
        const sorted = [...list].sort((a, b) => (step.order === "asc" ? num(a) - num(b) : num(b) - num(a)));
        outputs[step.id] = step.limit ? sorted.slice(0, step.limit) : sorted;
      }
    } else {
      const call = async (args: Record<string, unknown>) => {
        const r = await o.session.call(step.verb, args, o.timeoutMs);
        return r;
      };
      const once = async (item?: { value: unknown }) => {
        const args = resolve(step.id, step.args as ArgValue, outputs, inputs, item) as Record<string, unknown>;
        return o.route ? o.route(step, args, call) : call(args);
      };
      if (step.forEach) {
        const list = asList(step.id, resolveRef(step.id, step.forEach.$ref, outputs));
        const rs: ToolResult[] = [];
        for (const value of list) rs.push(await once({ value }));
        results[step.id] = rs;
        outputs[step.id] = rs.map(parseOutput);
      } else {
        const r = await once();
        results[step.id] = r;
        if (r.isError && !o.tolerate?.(step)) throw new PlanExecError(step.id, `${step.verb} failed: ${r.text.replace(/\s+/g, " ").slice(0, 300)}`, "tool");
        outputs[step.id] = parseOutput(r);
      }
    }
    o.onStep?.(step.id, outputs[step.id]);
  }
  return { outputs, results };
}
