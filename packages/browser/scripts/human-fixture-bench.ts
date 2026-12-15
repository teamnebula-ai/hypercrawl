/**
 * Offline before/after measurement for the P7.4 behaviour layer.
 *
 * Serves the hand-written fixture (packages/browser/fixtures/human-behaviour) on
 * 127.0.0.1, opens it through the shipping `withDrivablePage` path, and runs the same
 * seeded action sequence (clicks, typed entries, scrolls) once per humanize mode
 * (default off, light, full; off is today's unpaced driver). For each mode it reports
 * the fixture's in-page bot-tell metrics, action success, per-action latency and the
 * latency added over off (per action, by kind). With --repeats R it also times a
 * --task-steps step mixed task R times per mode (fresh browser and session each time).
 *
 * Caps and quiet hours are switched off for the measurement (they gate, they do not
 * shape motion). Nothing here touches the network beyond loopback.
 *
 *   HYPERCRAWL_ALLOW_PRIVATE_NETWORK=1 npx tsx packages/browser/scripts/human-fixture-bench.ts \
 *     [--actions 60] [--backend playwright|puppeteer] [--seed s] [--out file.json]
 *     [--modes off,light,full] [--repeats 0] [--task-steps 50]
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
  type AriaCapablePage,
} from "@hypercrawl/browser";

const args = process.argv.slice(2);
const arg = (name: string, dflt: string): string => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : dflt;
};
const N = Number(arg("actions", "60"));
const BACKEND = arg("backend", "playwright") as "playwright" | "puppeteer";
const SEED = arg("seed", "fixture-bench");
const OUT = arg("out", "");
const MODES = arg("modes", "off,light,full").split(",").map((m) => m.trim()).filter(Boolean);
const REPEATS = Number(arg("repeats", "0"));
const TASK_STEPS = Number(arg("task-steps", "50"));

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, "..", "fixtures", "human-behaviour", "index.html"), "utf8");

type Action =
  | { kind: "click"; id: string }
  | { kind: "type"; id: string; text: string }
  | { kind: "scroll"; direction: "up" | "down"; amount: number };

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

/** The same seeded sequence for both modes: ~2/3 clicks, ~1/4 typing, rest scrolls. */
function planActions(n: number, tag = "plan"): Action[] {
  const rng = createHumanRng(`${SEED}:${tag}`);
  const out: Action[] = [];
  let scrolledDown = 0;
  for (let i = 0; i < n; i++) {
    const r = rng.next();
    if (r < 0.65) out.push({ kind: "click", id: `b${Math.floor(rng.next() * 10)}` });
    else if (r < 0.9)
      out.push({ kind: "type", id: `t${Math.floor(rng.next() * 5)}`, text: PHRASES[Math.floor(rng.next() * PHRASES.length)]! });
    else {
      const down = scrolledDown < 2 || rng.next() < 0.5;
      scrolledDown += down ? 1 : -1;
      out.push({ kind: "scroll", direction: down ? "down" : "up", amount: 200 + Math.round(rng.next() * 300) });
    }
  }
  return out;
}

const pct = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : NaN;
};

async function runMode(url: string, humanize: string, actions: Action[], sessionTag = "") {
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
    const driver = createActDriver(dp, {
      account: "fixture-account",
      session: `${SEED}:${humanize}${sessionTag}`,
      env: {
        ...process.env,
        HYPERCRAWL_HUMANIZE: humanize,
        HYPERCRAWL_QUIET_HOURS: "off",
        HYPERCRAWL_ACTION_DAILY_CAP: "0",
      },
    });
    const ev = <T>(expr: string): Promise<T> => dp.evaluate<T>(expr);
    const latency: number[] = [];
    const byKind: Record<string, number[]> = { click: [], type: [], scroll: [] };
    let ok = 0;
    let driverMs = 0;
    const failures: string[] = [];
    for (const [i, a] of actions.entries()) {
      await ev(`window.__hc.mark(${JSON.stringify(`${i}:${a.kind}`)})`);
      const before = a.kind === "click" ? (await ev<Record<string, number>>("window.__hc.counts()"))[a.id] ?? 0 : 0;
      const y0 = a.kind === "scroll" ? await ev<number>("window.scrollY") : 0;
      const t0 = performance.now();
      if (process.env.BENCH_VERBOSE) console.error(`[${humanize}] ${i} ${a.kind}`);
      try {
        if (a.kind === "click") await driver.click({ selector: `#${a.id}` });
        else if (a.kind === "type") await driver.type({ selector: `#${a.id}`, text: a.text });
        else await driver.scroll({ direction: a.direction, amount: a.amount });
      } catch (e) {
        failures.push(`${i}:${a.kind}: ${(e as Error).message.split("\n")[0]}`);
      }
      const ms = performance.now() - t0;
      if (process.env.BENCH_VERBOSE) console.error(`  done ${Math.round(ms)}ms`);
      latency.push(ms);
      driverMs += ms;
      byKind[a.kind]!.push(ms);
      let success = false;
      if (a.kind === "click") success = ((await ev<Record<string, number>>("window.__hc.counts()"))[a.id] ?? 0) === before + 1;
      else if (a.kind === "type") success = (await ev<string>(`window.__hc.value(${JSON.stringify(a.id)})`)) === a.text;
      else {
        const y1 = await ev<number>("window.scrollY");
        const maxY = await ev<number>("document.documentElement.scrollHeight - window.innerHeight");
        const want = Math.max(0, Math.min(maxY, y0 + (a.direction === "down" ? a.amount : -a.amount)));
        // Smooth scrolling may still be settling; allow a short wait.
        let y = y1;
        for (let k = 0; k < 40 && Math.abs(y - want) > 2; k++) {
          await new Promise((r) => setTimeout(r, 50));
          y = await ev<number>("window.scrollY");
        }
        success = Math.abs(y - want) <= 2;
      }
      if (success) ok++;
      else if (!failures.some((f) => f.startsWith(`${i}:`))) failures.push(`${i}:${a.kind}: check failed`);
    }
    if (process.env.BENCH_VERBOSE) console.error("metrics");
    const metrics = await ev<Record<string, number>>("window.__hc.metrics()");
    if (process.env.BENCH_VERBOSE) console.error("metrics done");
    return {
      humanize,
      backend: BACKEND,
      actions: actions.length,
      success: ok,
      successRate: ok / actions.length,
      driverMsTotal: driverMs,
      failures,
      latencyMs: { median: pct(latency, 0.5), p95: pct(latency, 0.95) },
      latencyByKindMs: Object.fromEntries(
        Object.entries(byKind).map(([k, v]) => [k, { n: v.length, median: pct(v, 0.5), p95: pct(v, 0.95) }]),
      ),
      perAction: latency,
      metrics,
    };
  } finally {
    await drivable.close();
  }
}

async function main(): Promise<void> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/`;
  const actions = planActions(N);
  try {
    const runs: Record<string, Awaited<ReturnType<typeof runMode>>> = {};
    for (const m of MODES) runs[m] = await runMode(url, m, actions);
    const base = runs.off ?? runs[MODES[0]!]!;
    const added: Record<string, unknown> = {};
    for (const m of MODES) {
      const r = runs[m]!;
      const diff = r.perAction.map((v, i) => v - base.perAction[i]!);
      const byKind: Record<string, { n: number; median: number; p95: number }> = {};
      for (const kind of ["click", "type", "scroll"]) {
        const xs = diff.filter((_, i) => actions[i]!.kind === kind);
        byKind[kind] = { n: xs.length, median: pct(xs, 0.5), p95: pct(xs, 0.95) };
      }
      added[m] = { n: diff.length, median: pct(diff, 0.5), p95: pct(diff, 0.95), byKind };
    }
    const task: Record<string, unknown> = {};
    if (REPEATS > 0) {
      const steps = planActions(TASK_STEPS, "task");
      for (const m of MODES) {
        const totals: number[] = [];
        const success: number[] = [];
        const driverMs: number[] = [];
        const failures: string[] = [];
        for (let k = 0; k < REPEATS; k++) {
          const t0 = performance.now();
          const r = await runMode(url, m, steps, `:task${k}`);
          totals.push(performance.now() - t0);
          success.push(r.success);
          failures.push(...r.failures.map((f) => `#${k} ${f}`));
          if (process.env.BENCH_VERBOSE) console.error(`task ${m} #${k}: driver ${Math.round(r.driverMsTotal)}ms`);
          driverMs.push(r.driverMsTotal);
        }
        task[m] = {
          steps: TASK_STEPS,
          repeats: REPEATS,
          wallMsMedian: pct(totals, 0.5),
          wallMsMin: Math.min(...totals),
          wallMsMax: Math.max(...totals),
          driverMsMedian: pct(driverMs, 0.5),
          wallMs: totals,
          successPerRepeat: success,
          failures,
        };
      }
    }
    const report = {
      date: new Date().toISOString(),
      seed: SEED,
      backend: BACKEND,
      plan: {
        n: actions.length,
        clicks: actions.filter((a) => a.kind === "click").length,
        types: actions.filter((a) => a.kind === "type").length,
        scrolls: actions.filter((a) => a.kind === "scroll").length,
      },
      modes: Object.fromEntries(MODES.map((m) => [m, { ...runs[m]!, perAction: undefined }])),
      addedLatencyVsOffMs: added,
      task,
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
