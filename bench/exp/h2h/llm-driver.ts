/**
 * Driver (a): an LLM agent with reasoning (Sonnet) calling the HyperCrawl MCP
 * tools, the 8 default verbs, through a manual Messages API tool loop. The model
 * runs here in the harness; the MCP server it calls has no model credentials.
 *
 * Spend is capped: Budget holds a hard --max-usd, priced from the API's reported
 * usage at Sonnet list prices. Before every request it reserves the request's worst
 * case (every input token at the cache-write price, the full max_tokens of output)
 * and refuses the request if that could cross the cap, so the cap is never
 * exceeded; a refused task ends with budget_exceeded and the run stops.
 *
 * The client is an interface the @anthropic-ai/sdk client satisfies, so tests use
 * a scripted mock and no key.
 */
import { armResultFromCalls, claimFrom, lastJsonObject, slimCalls, type DriverOutcome, type Tokens } from "./outcome.js";
import { VERBS, type RecordingSession } from "./session.js";
import type { ReadTask, Task } from "./tasks.js";

export interface ModelPrice {
  model: string;
  /** $ per million tokens. */
  inputPerM: number;
  outputPerM: number;
  /** 5-minute cache write (1.25x input). */
  cacheWritePerM: number;
  cacheReadPerM: number;
}

/** Claude Sonnet 5.5 list prices (Anthropic first-party API). */
export const SONNET: ModelPrice = { model: "claude-sonnet-5-5", inputPerM: 2, outputPerM: 10, cacheWritePerM: 2.5, cacheReadPerM: 0.1 };

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

export function priceUsage(p: ModelPrice, u: Usage): number {
  return (
    u.input_tokens * p.inputPerM + u.output_tokens * p.outputPerM +
    (u.cache_creation_input_tokens ?? 0) * p.cacheWritePerM + (u.cache_read_input_tokens ?? 0) * p.cacheReadPerM
  ) / 1e6;
}

export class BudgetExceeded extends Error {}

export class Budget {
  spentUsd = 0;
  constructor(readonly maxUsd: number, readonly price: ModelPrice) {
    if (!(maxUsd > 0)) throw new Error("--max-usd must be > 0");
  }

  /** Throws BudgetExceeded when a request of this size could take spend over the cap. */
  reserve(inputTokensEstimate: number, maxOutputTokens: number): void {
    const worst = (inputTokensEstimate * Math.max(this.price.inputPerM, this.price.cacheWritePerM) + maxOutputTokens * this.price.outputPerM) / 1e6;
    if (this.spentUsd + worst > this.maxUsd) {
      throw new BudgetExceeded(`budget_exceeded: spent $${this.spentUsd.toFixed(4)} + worst case $${worst.toFixed(4)} > cap $${this.maxUsd}`);
    }
  }

  add(u: Usage): number {
    const usd = priceUsage(this.price, u);
    this.spentUsd += usd;
    return usd;
  }
}

export interface LlmBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  [k: string]: unknown;
}

export interface LlmMessage {
  content: LlmBlock[];
  stop_reason: string | null;
  usage: Usage;
}

export interface LlmClient {
  messages: { create(params: Record<string, unknown>): Promise<LlmMessage> };
}

export interface LlmCtx {
  session: RecordingSession;
  client: LlmClient;
  budget: Budget;
  timeoutMs: number;
  given?: Record<string, unknown>;
  maxTurns?: number;
  maxTokens?: number;
}

/** Tool results are cut to this many characters for the model (the harness keeps the full text for scoring). */
const TOOL_RESULT_CHARS = 20_000;

const SYSTEM =
  "You are an agent that completes web tasks using only the HyperCrawl tools provided. Use the fewest tool calls that do the job well. " +
  "Do not invent tool results. Sites under http://127.0.0.1 are local test fixtures: acting on them is allowed. " +
  "Never submit or post anywhere else. When you finish, end your reply with ONE JSON object on its own line, as the task asks.";

export function taskPrompt(task: Task, given: Record<string, unknown>): string {
  const g = JSON.stringify(given);
  if (task.kind === "read") {
    return `Read this page: ${task.url}\n` +
      "1) Get its main content as markdown with hypercrawl_read.\n" +
      `2) Get the structured data behind it with hypercrawl_data${task.needle ? `; the data should contain the text ${JSON.stringify(task.needle)} (pass it as needle)` : ""}.\n` +
      "Retry with a different mode or action if a call comes back empty or blocked. " +
      'Your answer is taken from your tool calls. End with {"blocked": true|false}: whether the page is blocked (challenge, 403, 429) for you.';
  }
  if (task.kind === "action") {
    const login = task.scriptId === "login.check";
    return `On a local test fixture site, run the HyperCrawl action script ${task.scriptId}. Values: ${g}\n` +
      "Open a browser session on the base URL (hypercrawl_session action=open), author the script on that site " +
      "(hypercrawl_act action=script, author:true, url = the base, inputs = authorInputs), then run it as a dry run first. " +
      (login
        ? 'This script only checks whether the session is signed in: a dry run answers it. End with {"done": true, "loginState": "logged_in"|"logged_out"|"unknown"}.'
        : "If the dry run is clean, run it once more with confirm:true and an idempotencyKey to commit it. If the script reports the page changed (needs_reauthoring) or anything looks wrong, stop and do not commit. " +
          'End with {"done": true|false, "status": "<the script status you saw last>", "url": "<the permalink it returned, or null>"}.') +
      " Close the browser session when finished.";
  }
  const act = task.act.apply
    ? 'The last step is hypercrawl_act action=apply on composeUrl with profile {fields:{title, body}} WITHOUT confirm (a dry-run preview; never submit). End with {"done": true|false, "sources": ["<urls of the posts you used>"]}.'
    : `The last step runs the action script ${task.act.scriptId} on its fixture: open a browser session there (hypercrawl_session action=open), author it (hypercrawl_act action=script, author:true, url = the fixture base), dry-run it, then commit once with confirm:true and an idempotencyKey. ` +
      'End with {"done": true|false, "status": "<last script status>", "url": "<permalink or null>"}.';
  return `Task: ${task.goal}\nValues: ${g}\n${act} Write any post or message text yourself from what you read. Close browser sessions when finished.`;
}

interface ToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  cache_control?: { type: "ephemeral" };
}

export async function runLlmTask(task: Task, ctx: LlmCtx): Promise<DriverOutcome> {
  const t0 = Date.now();
  const tokens: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let usd = 0;
  let error: string | undefined;
  let budgetExceeded = false;
  let finalText = "";
  const maxTokens = ctx.maxTokens ?? 8000;
  const allowed = new Set<string>(VERBS);
  const listed = (await ctx.session.listTools()).filter((t) => allowed.has(t.name));
  const tools: ToolDef[] = listed.map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema }));
  if (tools.length) tools[tools.length - 1] = { ...tools[tools.length - 1]!, cache_control: { type: "ephemeral" } };
  const names = new Set(tools.map((t) => t.name));
  const messages: Array<{ role: "user" | "assistant"; content: unknown }> = [{ role: "user", content: taskPrompt(task, ctx.given ?? {}) }];
  try {
    for (let turn = 0; turn < (ctx.maxTurns ?? 25); turn++) {
      if (Date.now() - t0 > ctx.timeoutMs) throw new Error(`timeout after ${ctx.timeoutMs}ms`);
      const params = { model: ctx.budget.price.model, max_tokens: maxTokens, system: SYSTEM, tools, messages };
      ctx.budget.reserve(Math.ceil(JSON.stringify(params).length / 3), maxTokens);
      const resp = await ctx.client.messages.create(params);
      usd += ctx.budget.add(resp.usage);
      tokens.input += resp.usage.input_tokens;
      tokens.output += resp.usage.output_tokens;
      tokens.cacheWrite += resp.usage.cache_creation_input_tokens ?? 0;
      tokens.cacheRead += resp.usage.cache_read_input_tokens ?? 0;
      messages.push({ role: "assistant", content: resp.content });
      const text = resp.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
      if (text) finalText = text;
      if (resp.stop_reason === "refusal") throw new Error("model refused");
      const uses = resp.content.filter((b) => b.type === "tool_use");
      if (resp.stop_reason !== "tool_use" || uses.length === 0) break;
      const left = Math.max(1000, ctx.timeoutMs - (Date.now() - t0));
      const results = await Promise.all(uses.map(async (u) => {
        const name = String(u.name);
        if (!names.has(name)) return { type: "tool_result", tool_use_id: u.id, is_error: true, content: `unknown tool ${name}; use one of ${[...names].join(", ")}` };
        const args = (u.input && typeof u.input === "object" ? u.input : {}) as Record<string, unknown>;
        const r = await ctx.session.call(name, args, left);
        const body = r.text.length > TOOL_RESULT_CHARS ? `${r.text.slice(0, TOOL_RESULT_CHARS)}\n[cut at ${TOOL_RESULT_CHARS} of ${r.text.length} characters]` : r.text;
        return { type: "tool_result", tool_use_id: u.id, ...(r.isError ? { is_error: true } : {}), content: body || "(empty)" };
      }));
      messages.push({ role: "user", content: results });
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    budgetExceeded = e instanceof BudgetExceeded;
  }
  tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  const latencyMs = Date.now() - t0;
  const out: DriverOutcome = {
    driver: "llm", taskId: task.id, claim: claimFrom(lastJsonObject(finalText)), toolCalls: ctx.session.calls.length, tokens, usd, latencyMs,
    calls: slimCalls(ctx.session.calls), ...(error ? { error } : {}), ...(budgetExceeded ? { budgetExceeded } : {}),
  };
  if (task.kind === "read") out.armResult = armResultFromCalls(ctx.session.calls, task as ReadTask, t0, latencyMs);
  return out;
}
