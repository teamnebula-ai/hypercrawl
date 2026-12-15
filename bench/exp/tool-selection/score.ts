/**
 * Tool-selection accuracy on a fixed set of 50 prompts (Phase 7 P7.1 exit).
 *
 *   ANTHROPIC_API_KEY=<key> npx tsx bench/exp/tool-selection/score.ts --max-usd 1 \
 *       [--surface core] [--surface verbs] [--model claude-haiku-4-5] [--limit n] [--out <file.json>]
 *
 * For each surface (default: core then verbs) the model sees that surface's tools/list
 * (built in-process with inert deps: no network, browser or database) and one prompt,
 * with tool_choice "any". The first tool_use is scored by ROUTED legacy tool
 * (routeToolCall): a verb call that resolves to the same legacy handler as the
 * expected call counts, so defaults and inferred kinds are not penalised; `tool`
 * records whether the tool name itself matched. A prompt whose `core` expectation is
 * null (the core surface cannot reach that capability) scores 0 on core.
 *
 * Spend: refuses to run without --max-usd and ANTHROPIC_API_KEY; stops before a call
 * would pass the budget (estimated from the previous calls' token usage at the
 * --usd-per-mtok-in/out prices). Results go to --out or stdout; never commit them.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FACADES, routeToolCall } from "../../../packages/mcp-server/src/toolsets.js";

export interface ExpectedCall { tool: string; args?: Record<string, unknown> }
export interface Prompt { id: string; prompt: string; verbs: ExpectedCall; core: ExpectedCall | null }
export type Surface = "core" | "verbs";
export interface ToolDef { name: string; description: string; input_schema: Record<string, unknown> }

const FACADE_NAMES = new Set(FACADES.map((f) => f.name));

/** The legacy tool a call reaches: facades resolve through their router, legacy names pass through. */
export function routedTarget(name: string, input: Record<string, unknown>): string | undefined {
  if (!FACADE_NAMES.has(name)) return name.startsWith("hypercrawl_") ? name : undefined;
  const route = routeToolCall(name, input);
  return route && "tool" in route ? route.tool : undefined;
}

export function scoreChoice(
  p: Prompt, surface: Surface, choice: { name: string; input: Record<string, unknown> } | undefined,
): { tool: boolean; target: boolean } {
  const expected = surface === "verbs" ? p.verbs : p.core;
  if (!expected || !choice) return { tool: false, target: false };
  const want = routedTarget(expected.tool, expected.args ?? {});
  const got = routedTarget(choice.name, choice.input ?? {});
  return { tool: choice.name === expected.tool, target: want !== undefined && got === want };
}

export interface RunArgs {
  maxUsd: number;
  surfaces: Surface[];
  model: string;
  limit?: number;
  out?: string;
  usdPerMTokIn: number;
  usdPerMTokOut: number;
  apiKey: string;
}

export function parseArgs(argv: string[], env: Record<string, string | undefined>): RunArgs | { error: string } {
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const surfaces = argv.flatMap((a, i) => (a === "--surface" ? [argv[i + 1] as Surface] : []));
  if (surfaces.some((s) => s !== "core" && s !== "verbs")) return { error: "--surface must be core or verbs" };
  const rawUsd = get("--max-usd");
  if (rawUsd === undefined) return { error: "--max-usd is required: this script makes paid model calls" };
  const maxUsd = Number(rawUsd);
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) return { error: "--max-usd must be a positive number" };
  const apiKey = env.ANTHROPIC_API_KEY;
  if (!apiKey) return { error: "ANTHROPIC_API_KEY is not set (live measurement BLOCKED without it)" };
  const limit = get("--limit");
  return {
    maxUsd,
    surfaces: surfaces.length ? surfaces : ["core", "verbs"],
    model: get("--model") ?? "claude-haiku-4-5",
    ...(limit ? { limit: Number(limit) } : {}),
    ...(get("--out") ? { out: get("--out")! } : {}),
    usdPerMTokIn: Number(get("--usd-per-mtok-in") ?? 1),
    usdPerMTokOut: Number(get("--usd-per-mtok-out") ?? 5),
    apiKey,
  };
}

/** A surface's tools/list as Anthropic tool definitions (in-process server, inert deps). */
export async function listSurface(surface: Surface): Promise<ToolDef[]> {
  const [{ createServer }, { Client }, { InMemoryTransport }] = await Promise.all([
    import("../../../packages/mcp-server/src/index.js"),
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/inMemory.js"),
  ]);
  const inert = async () => { throw new Error("tool-selection: inert"); };
  const runTools = new Proxy({ tenantId: () => "bench", knownKinds: ["crawl"] } as Record<string, unknown>, {
    get: (target, key) => (typeof key === "string" && key in target ? target[key] : inert),
  });
  const server = createServer({
    registry: {} as never, tenantId: "bench", version: "bench", fetchHtml: async () => "",
    runTools: runTools as never, toolsets: surface,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "tool-selection", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  await Promise.all([client.close(), server.close()]);
  return tools.map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema as Record<string, unknown> }));
}

export function loadPrompts(): Prompt[] {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return (JSON.parse(fs.readFileSync(path.join(here, "prompts.json"), "utf8")) as { prompts: Prompt[] }).prompts;
}

const SYSTEM = "You are an agent with web tools. Call exactly one tool that best does what the user asks. Do not ask questions.";

interface MessageResponse {
  content?: Array<{ type: string; name?: string; input?: Record<string, unknown> }>;
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { message?: string };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2), process.env);
  if ("error" in args) {
    process.stderr.write(`tool-selection: ${args.error}\n`);
    process.exit(2);
  }
  const prompts = loadPrompts().slice(0, args.limit ?? 50);
  let spent = 0;
  let lastCallUsd = 0;
  const report: Record<string, unknown> = { model: args.model, maxUsd: args.maxUsd, surfaces: {} };
  for (const surface of args.surfaces) {
    const tools = await listSurface(surface);
    const rows: Array<{ id: string; chose?: string; input?: Record<string, unknown>; tool: boolean; target: boolean }> = [];
    for (const p of prompts) {
      if (spent + lastCallUsd > args.maxUsd) break;
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": args.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({
          model: args.model, max_tokens: 512, system: SYSTEM, tools, tool_choice: { type: "any" },
          messages: [{ role: "user", content: p.prompt }],
        }),
      });
      const body = (await res.json()) as MessageResponse;
      if (!res.ok) throw new Error(`messages API ${res.status}: ${body.error?.message ?? "error"}`);
      lastCallUsd = ((body.usage?.input_tokens ?? 0) * args.usdPerMTokIn + (body.usage?.output_tokens ?? 0) * args.usdPerMTokOut) / 1e6;
      spent += lastCallUsd;
      const use = body.content?.find((c) => c.type === "tool_use");
      const choice = use?.name ? { name: use.name, input: use.input ?? {} } : undefined;
      rows.push({ id: p.id, ...(choice ? { chose: choice.name, input: choice.input } : {}), ...scoreChoice(p, surface, choice) });
    }
    const n = rows.length;
    (report.surfaces as Record<string, unknown>)[surface] = {
      scored: n, of: prompts.length,
      targetAccuracy: n ? rows.filter((r) => r.target).length / n : null,
      toolAccuracy: n ? rows.filter((r) => r.tool).length / n : null,
      rows,
    };
  }
  report.spentUsd = Math.round(spent * 1e4) / 1e4;
  const text = JSON.stringify(report, null, 2);
  if (args.out) fs.writeFileSync(args.out, text);
  else process.stdout.write(`${text}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    process.stderr.write(`tool-selection: ${(e as Error).message}\n`);
    process.exit(1);
  });
}
