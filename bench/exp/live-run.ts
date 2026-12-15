/**
 * Phase 5 experiment: the live runner.
 *
 *   npx tsx bench/exp/live-run.ts --gold <gold.json> --round <n> --out <dir>
 *     [--arms A-main,B-branch,C-readability] [--concurrency 6] [--limit n] [--deadline <ISO>]
 *     [--arm-a-root <checkout>] [--db-a <url>] [--db-b <url>] [--timeout-ms 90000]
 *     [--arm-d-root <checkout>] [--db-d <url>]
 *
 * D-variant is a fourth HyperCrawl arm, run exactly like A-main from its own checkout and DB. It is
 * not in the default arm list: name it in --arms (with --arm-d-root) to run it. It reads no env vars.
 *
 * Every gold page goes to every arm back to back, in a seeded random order (seed = round*1000 +
 * page index) so the arms see the same site state. Requests to one host are serialised and spaced
 * by a gap (default 1.5 s) across arms and pages; different hosts run in parallel.
 * Output: <out>/round-<n>.jsonl (ArmResult per line, resumable) and <out>/round-<n>.meta.json.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs as nodeParseArgs } from "node:util";
import { DEFAULT_TIMEOUT_MS, makeReadabilityArm, type Arm } from "./arms.js";
import { makeHyperCrawlArm } from "./mcp-session.js";
import type { ArmName, ArmResult, ExpGold } from "./types.js";

export const ALL_ARMS: ArmName[] = ["A-main", "B-branch", "C-readability", "D-variant"];
/** Arms run when --arms is not given. D-variant is opt-in. */
export const DEFAULT_ARMS: ArmName[] = ["A-main", "B-branch", "C-readability"];
const DEFAULT_GAP_MS = 1500;

export interface CliArgs {
  gold: string;
  round: number;
  out: string;
  arms: ArmName[];
  concurrency: number;
  limit?: number;
  deadline?: Date;
  timeoutMs: number;
  armARoot?: string;
  dbA?: string;
  dbB?: string;
  armDRoot?: string;
  dbD?: string;
}

export function parseArgs(argv: string[]): CliArgs {
  const { values } = nodeParseArgs({
    args: argv,
    options: {
      gold: { type: "string" }, round: { type: "string" }, out: { type: "string" },
      arms: { type: "string" }, concurrency: { type: "string" }, limit: { type: "string" },
      deadline: { type: "string" }, "timeout-ms": { type: "string" },
      "arm-a-root": { type: "string" }, "db-a": { type: "string" }, "db-b": { type: "string" },
      "arm-d-root": { type: "string" }, "db-d": { type: "string" },
    },
  });
  for (const k of ["gold", "round", "out"] as const) if (!values[k]) throw new Error(`--${k} is required`);
  const round = Number(values.round);
  if (!Number.isInteger(round) || round < 0) throw new Error("--round must be a non-negative integer");
  const arms = values.arms ? (values.arms.split(",").map((s) => s.trim()).filter(Boolean) as ArmName[]) : [...DEFAULT_ARMS];
  for (const a of arms) if (!ALL_ARMS.includes(a)) throw new Error(`unknown arm "${a}" (expected ${ALL_ARMS.join(", ")})`);
  let deadline: Date | undefined;
  if (values.deadline) {
    deadline = new Date(values.deadline);
    if (Number.isNaN(deadline.getTime())) throw new Error(`--deadline is not a valid ISO time: ${values.deadline}`);
  }
  const num = (v: string | undefined, name: string, def?: number) => {
    if (v === undefined) return def;
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name} must be a positive integer`);
    return n;
  };
  return {
    gold: values.gold!, round, out: values.out!, arms,
    concurrency: num(values.concurrency, "concurrency", 6)!,
    ...(values.limit !== undefined ? { limit: num(values.limit, "limit")! } : {}),
    ...(deadline ? { deadline } : {}),
    timeoutMs: num(values["timeout-ms"], "timeout-ms", DEFAULT_TIMEOUT_MS)!,
    ...(values["arm-a-root"] ? { armARoot: values["arm-a-root"] } : {}),
    ...(values["db-a"] ? { dbA: values["db-a"] } : {}),
    ...(values["db-b"] ? { dbB: values["db-b"] } : {}),
    ...(values["arm-d-root"] ? { armDRoot: values["arm-d-root"] } : {}),
    ...(values["db-d"] ? { dbD: values["db-d"] } : {}),
  };
}

/** Deterministic Fisher-Yates (mulberry32). Returns a new array. */
export function seededShuffle<T>(xs: readonly T[], seed: number): T[] {
  let s = seed >>> 0;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

export interface Clock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** Serialises requests per host and keeps at least `gapMs` between one request's end and the next's start. */
export class HostGate {
  private tails = new Map<string, Promise<void>>();
  private lastEnd = new Map<string, number>();
  constructor(
    private gapMs: number,
    private clock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
  ) {}

  async run<T>(host: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(host) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    this.tails.set(host, prev.then(() => mine));
    await prev;
    try {
      const last = this.lastEnd.get(host);
      if (last !== undefined) {
        const wait = last + this.gapMs - this.clock.now();
        if (wait > 0) await this.clock.sleep(wait);
      }
      return await fn();
    } finally {
      this.lastEnd.set(host, this.clock.now());
      release();
    }
  }
}

export function loadGold(file: string): ExpGold[] {
  const text = readFileSync(file, "utf8").trim();
  try {
    const v = JSON.parse(text);
    if (Array.isArray(v)) return v as ExpGold[];
    for (const k of ["pages", "gold", "items"]) if (Array.isArray(v?.[k])) return v[k] as ExpGold[];
    // A single-line JSONL file parses as one object.
    if (v && typeof v === "object" && "pageId" in v) return [v as ExpGold];
  } catch {
    /* fall through to JSONL */
  }
  return text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as ExpGold);
}

export interface RoundEnv {
  chromium: string;
  node: string;
  shas: Record<string, string>;
}

export interface RoundOptions {
  pages: ExpGold[];
  arms: Arm[];
  round: number;
  out: string;
  concurrency: number;
  gapMs?: number;
  deadline?: Date;
  limit?: number;
  timeoutMs?: number;
}

export interface RoundDeps {
  describeEnv: () => Promise<RoundEnv>;
  now: () => number;
}

export interface RoundResult {
  cutShort: boolean;
  rowsWritten: number;
}

export async function runRound(o: RoundOptions, d: RoundDeps): Promise<RoundResult> {
  mkdirSync(o.out, { recursive: true });
  const jsonl = join(o.out, `round-${o.round}.jsonl`);
  const metaPath = join(o.out, `round-${o.round}.meta.json`);
  const done = new Set<string>();
  if (existsSync(jsonl)) {
    for (const line of readFileSync(jsonl, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as ArmResult;
        done.add(`${r.pageId}|${r.arm}`);
      } catch {
        /* a torn last line is re-run */
      }
    }
  }
  const resumed = done.size > 0;
  const pages = o.limit ? o.pages.slice(0, o.limit) : o.pages;
  const env = await d.describeEnv();
  const startedAt = new Date(d.now()).toISOString();
  const counts = { pages: pages.length, rowsWritten: 0, rowsSkipped: 0, errors: 0, pagesNotLaunched: 0 };
  const errors: Array<{ pageId: string; arm: string; error: string }> = [];
  let cutShort = false;
  const armNames = o.arms.map((a) => a.name);
  const gate = new HostGate(o.gapMs ?? DEFAULT_GAP_MS);

  const meta = (ended?: string) => ({
    round: o.round, startedAt, endedAt: ended ?? null, inProgress: ended === undefined,
    deadline: o.deadline ? o.deadline.toISOString() : null, cutShort, resumed,
    arms: armNames, concurrency: o.concurrency, gapMs: o.gapMs ?? DEFAULT_GAP_MS, limit: o.limit ?? null,
    chromium: env.chromium, node: env.node, shas: env.shas,
    counts, errors: errors.slice(0, 200),
  });
  writeFileSync(metaPath, JSON.stringify(meta(), null, 2));

  let next = 0;
  let launched = 0;
  const worker = async () => {
    for (;;) {
      const i = next;
      if (i >= pages.length) return;
      if (o.deadline && d.now() >= o.deadline.getTime()) {
        cutShort = true;
        return;
      }
      next++;
      launched++;
      const page = pages[i]!;
      const order = seededShuffle(armNames, o.round * 1000 + i);
      let host = "";
      try {
        host = new URL(page.url).hostname;
      } catch {
        /* a malformed gold URL is passed to the arm, which reports it */
      }
      for (const name of order) {
        const key = `${page.pageId}|${name}`;
        if (done.has(key)) {
          counts.rowsSkipped++;
          continue;
        }
        const arm = o.arms.find((a) => a.name === name)!;
        const opts = {
          pageId: page.pageId, round: o.round,
          ...(page.data?.needle ? { needle: page.data.needle } : {}),
          ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
        };
        const started = d.now();
        let row: ArmResult;
        try {
          row = await gate.run(host, () => arm.run(page.url, opts));
        } catch (e) {
          row = {
            arm: name, round: o.round, pageId: page.pageId, url: page.url,
            startedAt: new Date(started).toISOString(), blocked: null, markdown: null, data: null, fields: null,
            latencyMs: d.now() - started, browserSeconds: 0, bytesFetched: 0, path: [],
            error: e instanceof Error ? e.message : String(e),
          };
        }
        appendFileSync(jsonl, JSON.stringify(row) + "\n");
        done.add(key);
        counts.rowsWritten++;
        if (row.error) {
          counts.errors++;
          errors.push({ pageId: page.pageId, arm: name, error: row.error.slice(0, 300) });
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, o.concurrency) }, worker));
  counts.pagesNotLaunched = pages.length - launched;
  if (counts.pagesNotLaunched > 0) cutShort = true;
  writeFileSync(metaPath, JSON.stringify(meta(new Date(d.now()).toISOString()), null, 2));
  return { cutShort, rowsWritten: counts.rowsWritten };
}

// ---------------------------------------------------------------------------------------------
// CLI wiring

function gitSha(root: string): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function findChromium(): string | undefined {
  if (process.env.EGRESS_TEST_CHROMIUM && existsSync(process.env.EGRESS_TEST_CHROMIUM)) return process.env.EGRESS_TEST_CHROMIUM;
  const base = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), "Library/Caches/ms-playwright");
  try {
    for (const d of readdirSync(base).sort().reverse()) {
      if (!/^chromium/.test(d)) continue;
      const stack = [join(base, d)];
      while (stack.length) {
        const p = stack.pop()!;
        const st = statSync(p);
        if (st.isDirectory()) for (const c of readdirSync(p)) stack.push(join(p, c));
        else if (/(^|\/)(chrome-headless-shell|Chromium|chrome)$/.test(p)) return p;
      }
    }
  } catch {
    /* no browsers dir */
  }
  return undefined;
}

export function chromiumVersion(): string {
  const bin = findChromium();
  if (!bin) return "unknown";
  try {
    return execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 10_000 }).trim();
  } catch {
    return `unknown (${bin})`;
  }
}

export type HyperCrawlArmName = "A-main" | "B-branch" | "D-variant";
export type ArmSetup = Record<"A-main" | "B-branch", { root: string; db: string }> & { "D-variant"?: { root: string; db: string } };

/**
 * Checkout and DB per HyperCrawl arm. A and B: flag, then env, then default; B is the current checkout.
 * D: flags only (--arm-d-root, --db-d); it has no default checkout, so it is resolved (and required)
 * only when it is selected.
 */
export function resolveArmSetup(
  args: CliArgs,
  o: { env: Record<string, string | undefined>; bRoot: string; home: string },
): ArmSetup {
  const setup: ArmSetup = {
    "A-main": {
      root: args.armARoot ?? o.env.EXP_ARM_A_ROOT ?? join(o.home, "Stash/hypercrawl-exp/arm-a-main"),
      db: args.dbA ?? o.env.EXP_DB_A ?? "postgres://hc@127.0.0.1:54329/arm_a",
    },
    "B-branch": { root: o.bRoot, db: args.dbB ?? o.env.EXP_DB_B ?? "postgres://hc@127.0.0.1:54329/arm_b" },
  };
  if (args.arms.includes("D-variant")) {
    if (!args.armDRoot) throw new Error("D-variant needs a checkout: pass --arm-d-root <checkout>");
    setup["D-variant"] = { root: args.armDRoot, db: args.dbD ?? "postgres://hc@127.0.0.1:54329/arm_d" };
  }
  return setup;
}

export interface ArmFactories {
  hyperCrawl: (name: HyperCrawlArmName, root: string, dbUrl: string) => Arm;
  readability: () => Arm;
}

export function makeArms(names: readonly ArmName[], setup: ArmSetup, f: ArmFactories): Arm[] {
  return names.map((n) => {
    if (n === "C-readability") return f.readability();
    const s = setup[n];
    if (!s) throw new Error(`no checkout resolved for ${n}`);
    return f.hyperCrawl(n, s.root, s.db);
  });
}

/** Git shas for the run meta: A and B always (as before), D when it runs. */
export function armShas(names: readonly ArmName[], setup: ArmSetup, sha: (root: string) => string): Record<string, string> {
  const out: Record<string, string> = { "A-main": sha(setup["A-main"].root), "B-branch": sha(setup["B-branch"].root) };
  const d = setup["D-variant"];
  if (d && names.includes("D-variant")) out["D-variant"] = sha(d.root);
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const here = dirname(fileURLToPath(import.meta.url));
  const setup = resolveArmSetup(args, { env: process.env, bRoot: resolve(here, "../.."), home: homedir() });
  const arms = makeArms(args.arms, setup, { hyperCrawl: makeHyperCrawlArm, readability: () => makeReadabilityArm() });
  const pages = loadGold(args.gold);
  const res = await runRound(
    {
      pages, arms, round: args.round, out: args.out, concurrency: args.concurrency,
      ...(args.limit ? { limit: args.limit } : {}), ...(args.deadline ? { deadline: args.deadline } : {}),
      timeoutMs: args.timeoutMs,
    },
    {
      now: () => Date.now(),
      describeEnv: async () => ({
        chromium: chromiumVersion(), node: process.version,
        shas: armShas(args.arms, setup, gitSha),
      }),
    },
  );
  console.log(`round ${args.round}: ${res.rowsWritten} rows written${res.cutShort ? " (CUT SHORT)" : ""} -> ${args.out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
