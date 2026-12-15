/**
 * Offline measurement for HYPERCRAWL_HUMANIZE=auto (sibling of human-fixture-bench.ts).
 *
 * Serves the hand-written fixture (packages/browser/fixtures/human-behaviour) on 127.0.0.1,
 * opens it through the shipping `withDrivablePage` path and runs one seeded MIXED plan:
 * mostly anonymous clicks, typing and scrolls, a share of account-bound steps (a second act
 * driver on the same page, built with an account key, sharing one pacer), a few commit
 * actions (a click marked commit, a typed entry with submit), and one injected friction event
 * partway through (`pacing.noteFriction(host, "challenge")`, as the driver records after a
 * challenge page). The same plan runs under auto and under each fixed mode (off, light, full),
 * where the account / commit / friction flags change nothing (they are hard overrides).
 *
 * Per action it records the mode auto chose, the latency, and the fixture's tells for that
 * action alone (a press with fewer than two pointer moves before it = a teleport; a click
 * exactly on the element's centre), so tells can be attributed to the mode that produced them.
 * With --repeats R it also times a --task-steps step mixed task R times per mode.
 *
 * Caps and quiet hours are switched off (they gate, they do not shape motion). Nothing here
 * touches the network beyond loopback.
 *
 *   HYPERCRAWL_ALLOW_PRIVATE_NETWORK=1 npx tsx packages/browser/scripts/human-auto-bench.ts \
 *     [--actions 80] [--backend playwright|puppeteer] [--seed s] [--out file.json]
 *     [--modes auto,off,light,full] [--repeats 0] [--task-steps 50]
 *     [--account-share 0.2] [--commit-share 0.08] [--friction-at 0.7]
 *
 * Escalation (HYPERCRAWL_HUMANIZE_ESCALATION, Phase 8 C5): with --escalation-repeats R it also
 * runs the --task-steps task under auto R times for each escalation mode (sticky, stepwise) and
 * each friction scenario (none; one incident before step 35; incidents before steps 10 and 35),
 * plus all-light as a reference, and reports wall time and automation tells per cell.
 * --escalation-only skips the per-action and fixed-mode runs.
 *
 *     [--escalation-repeats 3] [--escalations sticky,stepwise] [--friction-scenarios none,35,10+35]
 *     [--escalation-only]
 */

import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page as PlaywrightPage } from "playwright";
import type { Page as PuppeteerPage } from "puppeteer";
import { withDrivablePage } from "@hypercrawl/core";
import {
  createActDriver,
  createHumanRng,
  createPlaywrightDriverPage,
  createPuppeteerDriverPage,
  pacerFromEnv,
  type AriaCapablePage,
  type HumanizeSetting,
  type PageDriver,
  type PacingMode,
} from "@hypercrawl/browser";

const args = process.argv.slice(2);
const arg = (name: string, dflt: string): string => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : dflt;
};
const N = Number(arg("actions", "80"));
const BACKEND = arg("backend", "playwright") as "playwright" | "puppeteer";
const SEED = arg("seed", "auto-bench");
const OUT = arg("out", "");
const MODES = arg("modes", "auto,off,light,full").split(",").map((m) => m.trim()).filter(Boolean) as HumanizeSetting[];
const REPEATS = Number(arg("repeats", "0"));
const TASK_STEPS = Number(arg("task-steps", "50"));
const ACCOUNT_SHARE = Number(arg("account-share", "0.2"));
const COMMIT_SHARE = Number(arg("commit-share", "0.08"));
const FRICTION_AT = Number(arg("friction-at", "0.7"));
const ESC_REPEATS = Number(arg("escalation-repeats", "0"));
const ESCALATIONS = arg("escalations", "sticky,stepwise").split(",").map((m) => m.trim()).filter(Boolean);
const FRICTION_SCENARIOS = arg("friction-scenarios", "none,35,10+35").split(",").map((m) => m.trim()).filter(Boolean);
const ESC_ONLY = args.includes("--escalation-only");

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, "..", "fixtures", "human-behaviour", "index.html"), "utf8");

type Step = (
  | { kind: "click"; id: string }
  | { kind: "type"; id: string; text: string }
  | { kind: "scroll"; direction: "up" | "down"; amount: number }
) & { account: boolean; commit: boolean };

const PHRASES = [
  "Ada Lovelace",
  "Springfield",
  "someone@example.test",
  "pick up the parcel on Monday",
  "blue bicycle saddle",
  "Grace Hopper",
  "Northbridge",
  "reader42@example.test",
  "call back after lunch",
  "rice cooker ratio",
];

/** Seeded mixed plan: ~2/3 clicks, ~1/4 typing, rest scrolls; some account-bound, a few commits. */
function planSteps(n: number, tag = "plan"): Step[] {
  const rng = createHumanRng(`${SEED}:${tag}`);
  const out: Step[] = [];
  let scrolledDown = 0;
  for (let i = 0; i < n; i++) {
    const r = rng.next();
    const account = rng.next() < ACCOUNT_SHARE;
    const commitRoll = rng.next() < COMMIT_SHARE;
    if (r < 0.65) out.push({ kind: "click", id: `b${Math.floor(rng.next() * 10)}`, account, commit: commitRoll });
    else if (r < 0.9)
      out.push({
        kind: "type",
        id: `t${Math.floor(rng.next() * 5)}`,
        text: PHRASES[Math.floor(rng.next() * PHRASES.length)]!,
        account,
        commit: commitRoll,
      });
    else {
      const down = scrolledDown < 2 || rng.next() < 0.5;
      scrolledDown += down ? 1 : -1;
      // A scroll is never a commit.
      out.push({ kind: "scroll", direction: down ? "down" : "up", amount: 200 + Math.round(rng.next() * 300), account, commit: false });
    }
  }
  return out;
}

const pct = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : NaN;
};
const median = (xs: number[]): number => pct(xs, 0.5);

interface Ev {
  type: string;
  t: number;
  trusted: boolean;
  x: number;
  y: number;
  rect?: { x: number; y: number; w: number; h: number };
}

/** Tells in one action's events: a press with < 2 moves before it, a click on the exact centre. */
function tellsOf(evs: Ev[]): { presses: number; teleports: number; centreClicks: number; untrusted: number } {
  let moves = 0;
  let presses = 0;
  let teleports = 0;
  let centreClicks = 0;
  for (const e of evs) {
    if (e.type === "pointermove") moves++;
    if (e.type === "pointerdown") {
      presses++;
      if (moves < 2) teleports++;
      moves = 0;
    }
    if (e.type === "click" && e.rect && e.trusted) {
      const cx = e.rect.x + e.rect.w / 2;
      const cy = e.rect.y + e.rect.h / 2;
      if (Math.abs(e.x - cx) <= 1 && Math.abs(e.y - cy) <= 1) centreClicks++;
    }
  }
  return { presses, teleports, centreClicks, untrusted: evs.filter((e) => !e.trusted).length };
}

interface ActionRow {
  i: number;
  kind: Step["kind"];
  account: boolean;
  commit: boolean;
  mode: PacingMode | "none";
  reason: string;
  ms: number;
  success: boolean;
  tells: ReturnType<typeof tellsOf>;
}

interface RunOpts {
  /** HYPERCRAWL_HUMANIZE_ESCALATION for this run (unset = the config default). */
  escalation?: string;
  /** Step indices before which one friction incident is injected (default: --friction-at). */
  frictionSteps?: number[];
}

async function runMode(url: string, humanize: HumanizeSetting, steps: Step[], sessionTag = "", ro: RunOpts = {}) {
  const drivable = await withDrivablePage({ backend: BACKEND, headless: true });
  try {
    let dp: AriaCapablePage;
    if (BACKEND === "puppeteer") {
      const raw = drivable.page as unknown as PuppeteerPage;
      await raw.goto(url, { waitUntil: "load" });
      dp = createPuppeteerDriverPage(raw);
    } else {
      const raw = drivable.page as unknown as PlaywrightPage;
      await raw.goto(url, { waitUntil: "load" });
      dp = createPlaywrightDriverPage(raw);
    }
    const env = {
      ...process.env,
      HYPERCRAWL_HUMANIZE: humanize,
      HYPERCRAWL_QUIET_HOURS: "off",
      HYPERCRAWL_ACTION_DAILY_CAP: "0",
      ...(ro.escalation ? { HYPERCRAWL_HUMANIZE_ESCALATION: ro.escalation } : {}),
    };
    const session = `${SEED}:${humanize}${sessionTag}`;
    // One pacer (one seeded stream, cursor, friction memory) behind both drivers: the
    // anonymous one and the account-bound one act on the same page in the same session.
    const pacer = humanize === "off" ? undefined : pacerFromEnv({ account: "fixture-account", session, env, profile: humanize });
    const build = (account: boolean): PageDriver =>
      pacer
        ? createActDriver(dp, { pacer, profile: humanize, env, ...(account ? { account: "fixture-account" } : {}) })
        : createActDriver(dp, { env, profile: "off" });
    const anon = build(false);
    const acct = build(true);
    const host = new URL(url).hostname;
    const frictionAt = new Set(ro.frictionSteps ?? [Math.floor(steps.length * FRICTION_AT)]);
    const ev = <T>(expr: string): Promise<T> => dp.evaluate<T>(expr);
    const rows: ActionRow[] = [];
    let driverMs = 0;
    const failures: string[] = [];
    for (const [i, a] of steps.entries()) {
      if (frictionAt.has(i)) anon.pacing?.noteFriction(host, "challenge");
      const driver = a.account ? acct : anon;
      await ev(`window.__hc.mark(${JSON.stringify(`${i}:${a.kind}`)})`);
      const n0 = await ev<number>("window.__hc.events().length");
      const before = a.kind === "click" ? (await ev<Record<string, number>>("window.__hc.counts()"))[a.id] ?? 0 : 0;
      const y0 = a.kind === "scroll" ? await ev<number>("window.scrollY") : 0;
      const t0 = performance.now();
      try {
        if (a.kind === "click") await driver.click({ selector: `#${a.id}`, ...(a.commit ? { commit: true } : {}) });
        else if (a.kind === "type") await driver.type({ selector: `#${a.id}`, text: a.text, ...(a.commit ? { submit: true } : {}) });
        else await driver.scroll({ direction: a.direction, amount: a.amount });
      } catch (e) {
        failures.push(`${i}:${a.kind}: ${(e as Error).message.split("\n")[0]}`);
      }
      const ms = performance.now() - t0;
      driverMs += ms;
      const decision = driver.pacing?.last;
      let success = false;
      if (a.kind === "click") success = ((await ev<Record<string, number>>("window.__hc.counts()"))[a.id] ?? 0) === before + 1;
      else if (a.kind === "type") success = (await ev<string>(`window.__hc.value(${JSON.stringify(a.id)})`)) === a.text;
      else {
        const maxY = await ev<number>("document.documentElement.scrollHeight - window.innerHeight");
        const want = Math.max(0, Math.min(maxY, y0 + (a.direction === "down" ? a.amount : -a.amount)));
        let y = await ev<number>("window.scrollY");
        for (let k = 0; k < 40 && Math.abs(y - want) > 2; k++) {
          await new Promise((r) => setTimeout(r, 50));
          y = await ev<number>("window.scrollY");
        }
        success = Math.abs(y - want) <= 2;
      }
      if (!success && !failures.some((f) => f.startsWith(`${i}:`))) failures.push(`${i}:${a.kind}: check failed`);
      const evs = await ev<Ev[]>(`window.__hc.events().slice(${n0})`);
      rows.push({
        i,
        kind: a.kind,
        account: a.account,
        commit: a.commit,
        mode: decision?.mode ?? "none",
        reason: decision?.reason ?? "unpaced (off)",
        ms,
        success,
        tells: tellsOf(evs),
      });
    }
    const metrics = await ev<Record<string, number>>("window.__hc.metrics()");
    return { humanize, rows, driverMs, failures, metrics, success: rows.filter((r) => r.success).length };
  } finally {
    await drivable.close();
  }
}

function summarise(run: Awaited<ReturnType<typeof runMode>>, base?: Awaited<ReturnType<typeof runMode>>) {
  const rows = run.rows;
  const byMode: Record<string, unknown> = {};
  for (const m of ["off", "light", "full", "none"] as const) {
    const rs = rows.filter((r) => r.mode === m);
    if (!rs.length) continue;
    const added = base ? rs.map((r) => r.ms - base.rows[r.i]!.ms) : [];
    byMode[m] = {
      n: rs.length,
      share: rs.length / rows.length,
      latencyMs: { median: median(rs.map((r) => r.ms)), p95: pct(rs.map((r) => r.ms), 0.95) },
      ...(base ? { addedVsOffMs: { median: median(added), p95: pct(added, 0.95), mean: added.reduce((a, b) => a + b, 0) / added.length } } : {}),
      presses: rs.reduce((s, r) => s + r.tells.presses, 0),
      teleportPresses: rs.reduce((s, r) => s + r.tells.teleports, 0),
      centreClicks: rs.reduce((s, r) => s + r.tells.centreClicks, 0),
      untrustedEvents: rs.reduce((s, r) => s + r.tells.untrusted, 0),
    };
  }
  const reasons: Record<string, number> = {};
  for (const r of rows) {
    const key = r.reason.replace(/\(.*\)/, "(...)");
    reasons[key] = (reasons[key] ?? 0) + 1;
  }
  const added = base ? rows.map((r) => r.ms - base.rows[r.i]!.ms) : [];
  return {
    humanize: run.humanize,
    actions: rows.length,
    success: run.success,
    failures: run.failures,
    driverMsTotal: run.driverMs,
    latencyMs: { median: median(rows.map((r) => r.ms)), p95: pct(rows.map((r) => r.ms), 0.95), mean: run.driverMs / rows.length },
    ...(base ? { addedVsOffMs: { median: median(added), p95: pct(added, 0.95), mean: added.reduce((a, b) => a + b, 0) / added.length } } : {}),
    byMode,
    reasons,
    fixtureMetrics: run.metrics,
  };
}

async function main(): Promise<void> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/`;
  const steps = planSteps(N);
  try {
    const runs: Partial<Record<HumanizeSetting, Awaited<ReturnType<typeof runMode>>>> = {};
    for (const m of ESC_ONLY ? [] : MODES) runs[m] = await runMode(url, m, steps);
    const base = runs.off;
    const modes = Object.fromEntries((ESC_ONLY ? [] : MODES).map((m) => [m, summarise(runs[m]!, base)]));
    const task: Record<string, unknown> = {};
    const escalation: Record<string, unknown> = {};
    if (ESC_REPEATS > 0) {
      const taskSteps = planSteps(TASK_STEPS, "task");
      const cells: Array<{ arm: string; humanize: HumanizeSetting; escalation?: string; scenario: string; frictionSteps: number[] }> = [];
      for (const scenario of FRICTION_SCENARIOS) {
        const frictionSteps = scenario === "none" ? [] : scenario.split("+").map(Number);
        for (const e of ESCALATIONS) cells.push({ arm: `auto/${e}`, humanize: "auto", escalation: e, scenario, frictionSteps });
      }
      // All-light reference: a fixed mode, so friction changes nothing; one scenario is enough.
      cells.push({ arm: "light", humanize: "light", scenario: "any", frictionSteps: [] });
      for (const c of cells) {
        const wall: number[] = [];
        const driverMs: number[] = [];
        const success: number[] = [];
        const teleports: number[] = [];
        const centreClicks: number[] = [];
        const untrusted: number[] = [];
        const modeCounts: Array<Record<string, number>> = [];
        const failures: string[] = [];
        for (let k = 0; k < ESC_REPEATS; k++) {
          const t0 = performance.now();
          const r = await runMode(url, c.humanize, taskSteps, `:esc:${c.arm}:${c.scenario}:${k}`, {
            ...(c.escalation ? { escalation: c.escalation } : {}),
            frictionSteps: c.frictionSteps,
          });
          wall.push(performance.now() - t0);
          driverMs.push(r.driverMs);
          success.push(r.success);
          teleports.push(r.rows.reduce((s, x) => s + x.tells.teleports, 0));
          centreClicks.push(r.rows.reduce((s, x) => s + x.tells.centreClicks, 0));
          untrusted.push(r.rows.reduce((s, x) => s + x.tells.untrusted, 0));
          failures.push(...r.failures.map((f) => `#${k} ${f}`));
          const share: Record<string, number> = {};
          for (const row of r.rows) share[row.mode] = (share[row.mode] ?? 0) + 1;
          modeCounts.push(share);
        }
        escalation[`${c.arm}|${c.scenario}`] = {
          arm: c.arm,
          scenario: c.scenario,
          frictionBeforeSteps: c.frictionSteps,
          steps: TASK_STEPS,
          repeats: ESC_REPEATS,
          wallMsMedian: median(wall),
          wallMsMin: Math.min(...wall),
          wallMsMax: Math.max(...wall),
          driverMsMedian: median(driverMs),
          wallMs: wall,
          successPerRepeat: success,
          teleportPresses: teleports,
          centreClicks,
          untrustedEvents: untrusted,
          modeCounts: modeCounts[0],
          failures,
        };
      }
    }
    if (REPEATS > 0) {
      const taskSteps = planSteps(TASK_STEPS, "task");
      for (const m of MODES) {
        const totals: number[] = [];
        const driverMs: number[] = [];
        const success: number[] = [];
        const modeShare: Array<Record<string, number>> = [];
        const failures: string[] = [];
        for (let k = 0; k < REPEATS; k++) {
          const t0 = performance.now();
          const r = await runMode(url, m, taskSteps, `:task${k}`);
          totals.push(performance.now() - t0);
          driverMs.push(r.driverMs);
          success.push(r.success);
          failures.push(...r.failures.map((f) => `#${k} ${f}`));
          const share: Record<string, number> = {};
          for (const row of r.rows) share[row.mode] = (share[row.mode] ?? 0) + 1;
          modeShare.push(share);
        }
        task[m] = {
          steps: TASK_STEPS,
          repeats: REPEATS,
          wallMsMedian: median(totals),
          wallMsMin: Math.min(...totals),
          wallMsMax: Math.max(...totals),
          driverMsMedian: median(driverMs),
          wallMs: totals,
          successPerRepeat: success,
          modeCounts: modeShare[0],
          failures,
        };
      }
    }
    const report = {
      date: new Date().toISOString(),
      seed: SEED,
      backend: BACKEND,
      plan: {
        n: steps.length,
        clicks: steps.filter((a) => a.kind === "click").length,
        types: steps.filter((a) => a.kind === "type").length,
        scrolls: steps.filter((a) => a.kind === "scroll").length,
        accountBound: steps.filter((a) => a.account).length,
        commits: steps.filter((a) => a.commit).length,
        frictionInjectedBeforeStep: Math.floor(steps.length * FRICTION_AT),
      },
      modes,
      perActionAuto: runs.auto?.rows.map(({ tells, ...r }) => ({ ...r, ms: Math.round(r.ms), teleports: tells.teleports, centreClicks: tells.centreClicks })),
      task,
      escalation,
    };
    const text = JSON.stringify(report, null, 2);
    if (OUT) writeFileSync(OUT, text);
    console.log(text);
  } finally {
    server.close();
  }
}

main().then(() => process.exit(0)).catch((e) => {
  console.error(e);
  process.exit(1);
});
