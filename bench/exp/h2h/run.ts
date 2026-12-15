/**
 * Phase 7 P7.6 head-to-head runner.
 *
 *   npx tsx bench/exp/h2h/run.ts --driver router --out <dir> [--gold <dev gold.json>] [--db <postgres url>]
 *     [--kinds read,action,workflow] [--limit n] [--concurrency 6] [--fixture-concurrency 2] [--router v0|v1] [--report-only]
 *     [--block-scoring browser-readable]   (adds a secondary block scoring to read rows and the report; primary unchanged)
 *   ANTHROPIC_API_KEY=... npx tsx bench/exp/h2h/run.ts --driver llm --max-usd 10 --out <dir> [...same]
 *
 * One fresh hypercrawl-mcp server per task (default toolset: the 8 verbs) for both
 * drivers. Read tasks hit their live public URLs (concurrency <= 6); action and
 * workflow tasks run on loopback fixtures only. Writes <out>/<driver>.jsonl (one row
 * per task, resumable) and regenerates <out>/report.md from every driver's rows.
 * Run results stay outside the repository.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { MemoryRouteLogStore, type RouterVersion } from "@hypercrawl/router";
import { loadGold } from "../live-run.js";
import { BLOCK_SCORINGS, type BlockScoring } from "../score.js";
import type { ExpGold } from "../types.js";
import { actionEnv, workflowEnv, type TaskEnv } from "./fixtures.js";
import { gradeAction, gradeRead, gradeWorkflow, type Grade } from "./grade.js";
import { Budget, SONNET, runLlmTask, type LlmClient } from "./llm-driver.js";
import type { DriverName, DriverOutcome } from "./outcome.js";
import { renderReport, type TaskRow } from "./report.js";
import { runRouterTask } from "./router-driver.js";
import { RecordingSession, openToolSession } from "./session.js";
import { actionTasks, selectReadTasks, workflowTasks, type Task, type TaskKind } from "./tasks.js";
import { isHoldoutPath } from "../seal.js";

const MAX_READ_CONCURRENCY = 6;

export interface RunArgs {
  driver: DriverName;
  out: string;
  gold: string;
  db: string;
  kinds: TaskKind[];
  limit?: number;
  concurrency: number;
  fixtureConcurrency: number;
  router: RouterVersion;
  maxUsd?: number;
  timeoutMs: number;
  reportOnly: boolean;
  /** strict (default): primary only. browser-readable: also grade read rows under that secondary block rule. */
  blockScoring: BlockScoring;
}

export function parseRunArgs(argv: string[]): RunArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      driver: { type: "string" }, out: { type: "string" }, gold: { type: "string" }, db: { type: "string" },
      kinds: { type: "string" }, limit: { type: "string" }, concurrency: { type: "string" },
      "fixture-concurrency": { type: "string" }, "report-only": { type: "boolean" }, router: { type: "string" }, "max-usd": { type: "string" }, "timeout-ms": { type: "string" },
      "block-scoring": { type: "string" },
    },
  });
  const driver = values.driver;
  if (driver !== "router" && driver !== "llm") throw new Error("--driver must be router or llm");
  if (!values.out) throw new Error("--out is required");
  const gold = values.gold ?? join(homedir(), "Stash/hypercrawl-exp/dev/gold.json");
  if (isHoldoutPath(resolve(gold))) throw new Error("--gold: the head-to-head uses dev data only, never holdout");
  const kinds = (values.kinds ?? "read,action,workflow").split(",").map((s) => s.trim()) as TaskKind[];
  for (const k of kinds) if (!["read", "action", "workflow"].includes(k)) throw new Error(`unknown kind ${k}`);
  const concurrency = Number(values.concurrency ?? MAX_READ_CONCURRENCY);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_READ_CONCURRENCY) throw new Error(`--concurrency must be 1-${MAX_READ_CONCURRENCY}`);
  const router = (values.router ?? "v0") as RouterVersion;
  if (router !== "v0" && router !== "v1") throw new Error("--router must be v0 or v1");
  const blockScoring = (values["block-scoring"] ?? "strict") as BlockScoring;
  if (!BLOCK_SCORINGS.includes(blockScoring)) throw new Error(`--block-scoring must be one of ${BLOCK_SCORINGS.join(", ")}`);
  let maxUsd: number | undefined;
  if (driver === "llm" && values["report-only"] !== true) {
    maxUsd = Number(values["max-usd"]);
    if (!(maxUsd > 0)) throw new Error("--driver llm needs --max-usd > 0 (a hard cap on model spend)");
  }
  return {
    driver, out: values.out, gold, db: values.db ?? "postgresql://hc@127.0.0.1:54329/arm_h2h", kinds,
    ...(values.limit ? { limit: Number(values.limit) } : {}),
    concurrency, fixtureConcurrency: Number(values["fixture-concurrency"] ?? 2), router,
    ...(maxUsd !== undefined ? { maxUsd } : {}),
    timeoutMs: Number(values["timeout-ms"] ?? 240_000),
    blockScoring,
    reportOnly: values["report-only"] === true,
  };
}

interface Row extends TaskRow {
  claim: DriverOutcome["claim"];
  calls: DriverOutcome["calls"];
  read?: { blocked: boolean | null; markdownChars: number | null; data: { claimedSuccess: boolean; payloadChars: number } | null; tasks?: unknown };
  at: string;
}

function toRow(task: Task, o: DriverOutcome, g: Grade, ran: boolean, secondary?: TaskRow["secondary"]): Row {
  return {
    driver: o.driver, taskId: task.id, kind: task.kind, ran, success: ran && g.success, confidentWrong: ran && g.confidentWrong,
    latencyMs: o.latencyMs, toolCalls: o.toolCalls, tokens: o.tokens, usd: o.usd, why: g.why,
    ...(o.error ? { error: o.error.slice(0, 500) } : {}), ...(o.plan ? { plan: o.plan } : {}),
    claim: o.claim, calls: o.calls,
    ...(secondary ? { secondary } : {}),
    ...(o.armResult ? {
      read: {
        blocked: o.armResult.blocked, markdownChars: o.armResult.markdown?.length ?? null,
        data: o.armResult.data ? { claimedSuccess: o.armResult.data.claimedSuccess, payloadChars: o.armResult.data.payload.length } : null,
        tasks: g.page?.tasks,
      },
    } : {}),
    at: new Date().toISOString(),
  };
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.max(1, n) }, async () => {
    while (i < items.length) await fn(items[i++]!);
  }));
}

function readRows(file: string): Row[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).flatMap((l) => {
    try {
      return [JSON.parse(l) as Row];
    } catch {
      return [];
    }
  });
}

export function coverageNotes(rows: TaskRow[]): string[] {
  const r = rows.filter((x) => x.driver === "router" && x.ran);
  if (r.length === 0) return [];
  const tpl = r.filter((x) => x.plan?.source === "template");
  const gaps = r.filter((x) => x.plan?.gap);
  const choices = r.flatMap((x) => x.plan?.decisions ?? []);
  const routed = choices.filter((d) => /\/\d+\)/.test(d));
  const byTemplate = new Map<string, number>();
  for (const x of tpl) byTemplate.set(x.plan!.templateId ?? "?", (byTemplate.get(x.plan!.templateId ?? "?") ?? 0) + 1);
  const counts = [...byTemplate].sort((a, b) => b[1] - a[1]).map(([id, n]) => `${id} ${n}`).join(", ") || "none";
  const notes = [
    `Router driver plans: ${tpl.length}/${r.length} tasks from planner templates (${counts}); ` +
      `${r.length - tpl.length} from plans written in bench code and checked by validatePlan.`,
    "Workflow plans pick the product page with the planner's filter op (map lists the seed first; the filter drops it), and site_records " +
      "iterates map's plain URL strings with {$item: \".\"}. A committing act step still may not reference an earlier step's output, so the " +
      "browser sessionId reaches the act steps as a caller_input the executor fills from the open step.",
    `Router choices with more than one candidate: ${routed.length} (read:public vs read:page, data:get vs data:acquire); every other step had one candidate (the plan fixed it).`,
  ];
  for (const g of gaps) notes.push(`GAP ${g.taskId}: ${g.plan!.gap!.replace(/\s+/g, " ").slice(0, 400)}`);
  return notes;
}

function writeReport(out: string): void {
  const rows = [...readRows(join(out, "router.jsonl")), ...readRows(join(out, "llm.jsonl"))];
  const notes = coverageNotes(rows);
  notes.push(
    "$ is model spend priced from reported token usage at Sonnet list prices. No proxy was configured (proxy $ = 0) and browser/compute time is not priced, " +
      "so the router's $0 means no model spend, not free. Latency is wall time from the task's first tool call to its last (MCP server start excluded).",
  );
  if (!rows.some((r) => r.driver === "llm")) {
    notes.push(
      "LLM driver (a): BLOCKED, no ANTHROPIC_API_KEY in the environment. Command: " +
        "`ANTHROPIC_API_KEY=... npx tsx bench/exp/h2h/run.ts --driver llm --max-usd <cap> --out " + out + "`",
    );
  }
  writeFileSync(join(out, "report.md"), renderReport({ rows, notes }));
}

async function main(): Promise<void> {
  const args = parseRunArgs(process.argv.slice(2));
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  mkdirSync(args.out, { recursive: true });
  if (args.reportOnly) {
    writeReport(args.out);
    return;
  }
  const file = join(args.out, `${args.driver}.jsonl`);
  const done = new Set(readRows(file).map((r) => r.taskId));
  const runTag = `${args.driver}-${Date.now().toString(36)}`;

  let client: LlmClient | undefined;
  let budget: Budget | undefined;
  if (args.driver === "llm") {
    if (!process.env.ANTHROPIC_API_KEY) {
      writeReport(args.out);
      console.error("BLOCKED: the LLM driver needs ANTHROPIC_API_KEY in the environment.");
      process.exit(2);
    }
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    client = new Anthropic() as unknown as LlmClient;
    budget = new Budget(args.maxUsd!, SONNET);
  }

  const golds = new Map<string, ExpGold>();
  const tasks: Task[] = [];
  if (args.kinds.includes("read")) {
    const gold = loadGold(args.gold);
    for (const g of gold) golds.set(g.pageId, g);
    tasks.push(...selectReadTasks(gold));
  }
  if (args.kinds.includes("action")) tasks.push(...actionTasks());
  if (args.kinds.includes("workflow")) tasks.push(...workflowTasks());
  const todo = (args.limit ? tasks.slice(0, args.limit) : tasks).filter((t) => !done.has(t.id));
  const store = new MemoryRouteLogStore();
  let stopped = false;

  const runOne = async (task: Task) => {
    if (stopped) {
      const row: Row = {
        driver: args.driver, taskId: task.id, kind: task.kind, ran: false, success: false, confidentWrong: false, latencyMs: 0, toolCalls: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, usd: 0, error: "not run: --max-usd cap reached",
        claim: {}, calls: [], at: new Date().toISOString(),
      };
      appendFileSync(file, JSON.stringify(row) + "\n");
      return;
    }
    let env: TaskEnv | undefined;
    const fixture = task.kind !== "read";
    try {
      if (task.kind === "action") env = await actionEnv(task, runTag);
      else if (task.kind === "workflow") env = await workflowEnv(task);
      const inner = await openToolSession({
        root, dbUrl: args.db, fixture,
        // Fixture sites only: the per-script minimum gap is a human-pacing guard for real accounts.
        ...(fixture ? { extraEnv: { HYPERCRAWL_SCRIPT_MIN_GAP_S: "0", HYPERCRAWL_SCRIPT_DAILY_CAP: "1000" } } : {}),
      });
      const session = new RecordingSession(inner, env?.afterCall);
      const given = { ...(env?.given ?? {}), idempotencyKey: `h2h-${runTag}-${task.id}` };
      let o: DriverOutcome;
      try {
        o = args.driver === "router"
          ? await runRouterTask(task, { session, store, timeoutMs: args.timeoutMs, given, router: args.router })
          : await runLlmTask(task, { session, client: client!, budget: budget!, timeoutMs: args.timeoutMs, given });
      } finally {
        await inner.close();
      }
      let g: Grade;
      if (task.kind === "read") g = gradeRead(golds.get(task.goldPageId)!, o.armResult!);
      else if (task.kind === "action") g = gradeAction(task, env!.truth(), o.claim);
      else g = gradeWorkflow(task, env!.truth(), o.claim);
      const ran = !o.budgetExceeded;
      if (o.budgetExceeded) stopped = true;
      let secondary: TaskRow["secondary"];
      if (task.kind === "read" && args.blockScoring !== "strict") {
        const s = gradeRead(golds.get(task.goldPageId)!, o.armResult!, { blockScoring: args.blockScoring });
        secondary = { blockScoring: args.blockScoring, success: s.success, confidentWrong: s.confidentWrong, why: s.why };
      }
      const row = toRow(task, o, g, ran, secondary);
      appendFileSync(file, JSON.stringify(row) + "\n");
      console.log(`${args.driver} ${task.id}: ${row.success ? "OK" : "FAIL"}${row.confidentWrong ? " (confident-wrong)" : ""} ${(row.latencyMs / 1000).toFixed(1)}s ${row.toolCalls} calls${row.error ? ` [${row.error.slice(0, 120)}]` : ""}`);
    } catch (e) {
      console.error(`${task.id}: harness error: ${e instanceof Error ? e.stack : String(e)}`);
    } finally {
      await env?.close();
    }
  };

  const reads = todo.filter((t) => t.kind === "read");
  const rest = todo.filter((t) => t.kind !== "read");
  await pool(reads, Math.min(args.concurrency, MAX_READ_CONCURRENCY), runOne);
  await pool(rest, args.fixtureConcurrency, runOne);
  writeReport(args.out);
  console.log(`wrote ${file} and ${join(args.out, "report.md")}${stopped ? " (stopped at the --max-usd cap)" : ""}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
