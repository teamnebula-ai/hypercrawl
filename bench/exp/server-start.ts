/**
 * S2: MCP server cold start, two checkouts head to head.
 *
 *   tsx bench/exp/server-start.ts --base <checkout> --branch <checkout> \
 *     --base-db <postgres-url> --branch-db <postgres-url> --n 30 --out <dir> [--warmup 2] [--toolset verbs]
 *
 * Each sample spawns a fresh `hypercrawl-mcp` stdio server exactly as the experiment MCP
 * session does (the checkout's own tsx and node_modules, see mcp-session.ts) and times, from
 * just before the spawn: the `initialize` response, the `tools/list` response, and the first
 * tool call (`hypercrawl_status`, which reads the registry). The arms alternate within each
 * pair (base first, then branch first) so drift and warm-up fall on both. Each arm gets its
 * own database. Writes samples.json and report.md to --out; nothing is written to the repo.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mulberry32, percentile } from "./stats.js";

export type ArmName = "base" | "branch";

/** Milliseconds from spawn to each response. */
export interface StartSample {
  initialize: number;
  toolsList: number;
  firstCall: number;
}

export interface StartPair {
  base: StartSample;
  branch: StartSample;
}

/** Pair i runs base first when i is even, branch first when odd. */
export function armOrder(n: number): Array<[ArmName, ArmName]> {
  return Array.from({ length: n }, (_, i) => (i % 2 === 0 ? ["base", "branch"] : ["branch", "base"]));
}

export function median(xs: readonly number[]): number {
  return percentile(xs, 50);
}

export interface MedianCI {
  median: number;
  lo: number;
  hi: number;
}

interface BootOpts {
  resamples?: number;
  seed?: number;
}

/** Percentile bootstrap (2.5 / 97.5) of the median. */
export function bootstrapMedianCI(xs: readonly number[], opts: BootOpts = {}): MedianCI {
  const resamples = opts.resamples ?? 10_000;
  const rng = mulberry32(opts.seed ?? 20261214);
  const draws: number[] = [];
  const buf = new Array<number>(xs.length);
  for (let r = 0; r < resamples; r++) {
    for (let i = 0; i < xs.length; i++) buf[i] = xs[Math.floor(rng() * xs.length)]!;
    draws.push(median(buf));
  }
  return { median: median(xs), lo: percentile(draws, 2.5), hi: percentile(draws, 97.5) };
}

export interface PhaseSummary {
  base: MedianCI;
  branch: MedianCI;
  /** Median of the paired differences branch - base (ms), with a bootstrap CI over pairs. */
  diff: MedianCI;
  /** 1 - median(branch) / median(base), with a bootstrap CI resampling pairs. */
  speedup: { point: number; lo: number; hi: number };
}

export interface StartSummary {
  n: number;
  bar: number;
  initialize: PhaseSummary;
  toolsList: PhaseSummary;
  firstCall: PhaseSummary;
  /** firstCall speedup point estimate >= bar. */
  meetsBar: boolean;
}

function summarizePhase(pairs: readonly StartPair[], key: keyof StartSample, opts: BootOpts): PhaseSummary {
  const a = pairs.map((p) => p.base[key]);
  const b = pairs.map((p) => p.branch[key]);
  const d = pairs.map((p) => p.branch[key] - p.base[key]);
  const resamples = opts.resamples ?? 10_000;
  const rng = mulberry32((opts.seed ?? 20261214) + 1);
  const ratios: number[] = [];
  const ba = new Array<number>(pairs.length);
  const bb = new Array<number>(pairs.length);
  for (let r = 0; r < resamples; r++) {
    for (let i = 0; i < pairs.length; i++) {
      const j = Math.floor(rng() * pairs.length);
      ba[i] = a[j]!;
      bb[i] = b[j]!;
    }
    ratios.push(1 - median(bb) / median(ba));
  }
  return {
    base: bootstrapMedianCI(a, opts),
    branch: bootstrapMedianCI(b, opts),
    diff: bootstrapMedianCI(d, opts),
    speedup: { point: 1 - median(b) / median(a), lo: percentile(ratios, 2.5), hi: percentile(ratios, 97.5) },
  };
}

export function summarizePairs(pairs: readonly StartPair[], opts: BootOpts & { bar?: number } = {}): StartSummary {
  const bar = opts.bar ?? 0.4;
  const firstCall = summarizePhase(pairs, "firstCall", opts);
  return {
    n: pairs.length,
    bar,
    initialize: summarizePhase(pairs, "initialize", opts),
    toolsList: summarizePhase(pairs, "toolsList", opts),
    firstCall,
    meetsBar: firstCall.speedup.point >= bar,
  };
}

const f0 = (x: number) => x.toFixed(0);
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

export function renderTable(s: StartSummary, labels: { base: string; branch: string }): string {
  const rows: Array<[string, PhaseSummary]> = [
    ["initialize", s.initialize],
    ["tools/list", s.toolsList],
    ["first tool call", s.firstCall],
  ];
  const lines = [
    `Spawn to response, ms; medians with 95% bootstrap CIs; n = ${s.n} pairs, arms alternated.`,
    "",
    `| Phase | ${labels.base} (base) | ${labels.branch} (branch) | Paired diff (branch - base) | Speedup |`,
    "|---|---|---|---|---|",
    ...rows.map(
      ([name, p]) =>
        `| ${name} | ${f0(p.base.median)} [${f0(p.base.lo)}, ${f0(p.base.hi)}] | ${f0(p.branch.median)} [${f0(p.branch.lo)}, ${f0(p.branch.hi)}] | ` +
        `${f0(p.diff.median)} [${f0(p.diff.lo)}, ${f0(p.diff.hi)}] | ${pct(p.speedup.point)} [${pct(p.speedup.lo)}, ${pct(p.speedup.hi)}] |`,
    ),
    "",
    `Bar: first tool call at least ${pct(s.bar)} faster (point estimate): ${s.meetsBar ? "MET" : "NOT MET"}.`,
  ];
  return lines.join("\n");
}

export interface ServerStartArgs {
  base: string;
  branch: string;
  baseDb: string;
  branchDb: string;
  n: number;
  out: string;
  warmup: number;
  toolset: string | undefined;
}

export function parseServerStartArgs(argv: readonly string[]): ServerStartArgs {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const need = (flag: string): string => {
    const v = get(flag);
    if (!v) throw new Error(`server-start: ${flag} is required`);
    return v;
  };
  const args: ServerStartArgs = {
    base: need("--base"),
    branch: need("--branch"),
    baseDb: need("--base-db"),
    branchDb: need("--branch-db"),
    n: Number(get("--n") ?? 30),
    out: need("--out"),
    warmup: Number(get("--warmup") ?? 2),
    toolset: get("--toolset"),
  };
  if (!Number.isInteger(args.n) || args.n < 20) throw new Error("server-start: --n must be an integer >= 20");
  return args;
}

// ---------------------------------------------------------------------------------------------
// I/O

const STRIP = [
  /^(ANTHROPIC|OPENAI|HERMES|CURSOR|GEMINI)_/,
  /^HYPERCRAWL_/,
  /^UNBLOCKER_/,
  /^(HTTPS?|ALL|NO)_PROXY$/i,
  /^(APP_)?DATABASE_URL$/,
];

function childEnv(dbUrl: string, toolset: string | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !STRIP.some((re) => re.test(k))) env[k] = v;
  env.DATABASE_URL = dbUrl;
  if (toolset) env.HYPERCRAWL_TOOLSETS = toolset;
  return env;
}

export interface MeasuredStart extends StartSample {
  toolsHash: string;
  statusText: string;
}

/** One cold start of `root`'s stdio server: spawn -> initialize -> tools/list -> hypercrawl_status. */
export async function measureStart(root: string, dbUrl: string, toolset?: string): Promise<MeasuredStart> {
  const transport = new StdioClientTransport({
    command: join(root, "node_modules/.bin/tsx"),
    args: [join(root, "packages/hypercrawl-mcp/src/index.ts")],
    cwd: root,
    env: childEnv(dbUrl, toolset),
    stderr: "ignore",
  });
  const client = new Client({ name: "hypercrawl-server-start", version: "1.0.0" });
  const t0 = performance.now();
  try {
    await client.connect(transport);
    const initialize = performance.now() - t0;
    const list = await client.listTools();
    const toolsList = performance.now() - t0;
    const r = await client.callTool({ name: "hypercrawl_status", arguments: {} });
    const firstCall = performance.now() - t0;
    const text = Array.isArray(r.content) ? (r.content as Array<{ text?: string }>).map((c) => c.text ?? "").join(" ") : "";
    if (r.isError === true) throw new Error(`hypercrawl_status failed: ${text.slice(0, 200)}`);
    const toolsHash = createHash("sha256").update(JSON.stringify(list)).digest("hex").slice(0, 16);
    return { initialize, toolsList, firstCall, toolsHash, statusText: text.slice(0, 120) };
  } finally {
    await client.close().catch(() => {});
  }
}

async function main(): Promise<void> {
  const args = parseServerStartArgs(process.argv.slice(2));
  const roots: Record<ArmName, { root: string; db: string }> = {
    base: { root: args.base, db: args.baseDb },
    branch: { root: args.branch, db: args.branchDb },
  };
  const pause = () => new Promise((r) => setTimeout(r, 150));
  for (let i = 0; i < args.warmup; i++) {
    for (const arm of ["base", "branch"] as const) {
      await measureStart(roots[arm].root, roots[arm].db, args.toolset);
      await pause();
    }
  }
  const pairs: StartPair[] = [];
  const raw: Array<{ pair: number; arm: ArmName; order: number } & MeasuredStart> = [];
  for (const [i, order] of armOrder(args.n).entries()) {
    const got: Partial<Record<ArmName, MeasuredStart>> = {};
    for (const [k, arm] of order.entries()) {
      const m = await measureStart(roots[arm].root, roots[arm].db, args.toolset);
      got[arm] = m;
      raw.push({ pair: i, arm, order: k, ...m });
      await pause();
    }
    pairs.push({ base: got.base!, branch: got.branch! });
    console.error(`pair ${i + 1}/${args.n}: base ${got.base!.firstCall.toFixed(0)} ms, branch ${got.branch!.firstCall.toFixed(0)} ms`);
  }
  const summary = summarizePairs(pairs);
  const hashes = { base: [...new Set(raw.filter((r) => r.arm === "base").map((r) => r.toolsHash))], branch: [...new Set(raw.filter((r) => r.arm === "branch").map((r) => r.toolsHash))] };
  const sameTools = hashes.base.length === 1 && hashes.branch.length === 1 && hashes.base[0] === hashes.branch[0];
  mkdirSync(args.out, { recursive: true });
  writeFileSync(join(args.out, "samples.json"), JSON.stringify({ args, raw, summary, toolsHashes: hashes }, null, 2));
  const md = [
    `# S2 server start (toolset: ${args.toolset ?? "default (verbs)"})`,
    "",
    renderTable(summary, { base: args.base.replace(/.*\//, ""), branch: args.branch.replace(/.*\//, "") }),
    "",
    `tools/list identical across arms and runs: ${sameTools ? "yes" : "NO"} (${JSON.stringify(hashes)}).`,
    "",
  ].join("\n");
  writeFileSync(join(args.out, "report.md"), md);
  console.log(md);
}

if (process.argv[1] && /server-start\.ts$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
