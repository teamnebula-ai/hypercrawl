/**
 * agent-browser (vercel-labs, a Rust CLI over CDP that returns accessibility snapshots
 * with @eN refs; no model inside) vs HyperCrawl's browser layer. Bench code only:
 * agent-browser is NOT a dependency; pass the binary of an install made outside the repo.
 *
 *   npx tsx bench/exp/ab/run.ts --agent-browser-bin <path> --out <dir outside the repo>
 *     [--sections reads,actions,bot,resources] [--n 64] [--resource-reps 5] [--limit k]
 *     [--gold <dev gold.json>] [--h2h <h2h router.jsonl>] [--db <postgres url>]
 *
 * reads:     dev gold pages that need a browser, one page at a time, systems alternating
 *            which goes first. HyperCrawl: hypercrawl_read fetchFirst=false (the render
 *            path) on one MCP server. agent-browser: open, then snapshot -i, snapshot,
 *            get text body, read (rendered tab) on one session.
 * actions:   the 15 h2h action tasks on loopback fixtures. HyperCrawl: the h2h router
 *            driver (session open, author, dry run, commit, close) with
 *            HYPERCRAWL_HUMANIZE=off and =auto. agent-browser: a fixed role/name plan.
 * bot:       sannysoft, CreepJS, BrowserScan, Pixelscan, once per system, headless defaults.
 * resources: fresh start to first output and peak RSS, a loopback page, repeated.
 * snapreads: (opt-in, HYPERCRAWL_SNAPSHOT=1) HyperCrawl hypercrawl_read format=snapshot
 *            and markdown on one server, plus agent-browser read and snapshot -i, on the
 *            same pages (--pages <read-pages.json> to reuse a page list), rotating order.
 * refactions:(opt-in) the 15 h2h action tasks with ref steps (hypercrawl_act observe/step)
 *            under abActionSpec's fixed role/name plan, HYPERCRAWL_HUMANIZE=off and =auto.
 *
 * Raw rows: <out>/*.jsonl; report: <out>/report.md (regenerated from every file present).
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MemoryRouteLogStore } from "@hypercrawl/router";
import { parseCrawlResult } from "../arms.js";
import { loadGold } from "../live-run.js";
import { startFixtureServer } from "../render-latency.js";
import { actionEnv } from "../h2h/fixtures.js";
import { gradeAction } from "../h2h/grade.js";
import { runRouterTask } from "../h2h/router-driver.js";
import { RecordingSession, openToolSession, type ToolSession } from "../h2h/session.js";
import { actionTasks } from "../h2h/tasks.js";
import type { ExpGold } from "../types.js";
import { runAbAction } from "./actions.js";
import { parseSnapshotRead, runRefAction } from "./ref-actions.js";
import { scoreBotProbe, type BotProbeRaw, type BotSummary, type ProbePage } from "./bot-score.js";
import { needleReturned, readKeysHit } from "./metrics.js";
import { renderAbReport, type ActionRow, type ReadRow, type ReadSystem, type ResourceRow } from "./report.js";
import { abCli, abDaemonPids, firstSystem, parseAbArgs, psSnapshot, rssSampler, type AbArgs } from "./run-lib.js";
import { browserRoutedFromH2h, selectAbReadPages } from "./select.js";
import { approxTokens } from "./snapshot.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const tag = Date.now().toString(36);
const log = (s: string) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${s}\n`);

function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).flatMap((l) => {
    try {
      return [JSON.parse(l) as T];
    } catch {
      return [];
    }
  });
}

/** Every agent-browser daemon this run started is closed on exit, whatever happened. */
const startedSessions = new Set<string>();
async function closeAllAb(bin: string): Promise<void> {
  for (const s of startedSessions) await abCli(bin, s, { timeoutMs: 20_000 }).close();
  startedSessions.clear();
}
function abSession(bin: string, name: string, timeoutMs?: number) {
  startedSessions.add(name);
  return abCli(bin, name, timeoutMs ? { timeoutMs } : {});
}

// ------------------------------------------------------------------ reads

const AB_FORMS: Array<{ form: string; args: string[] }> = [
  { form: "snapshot-i", args: ["snapshot", "-i"] },
  { form: "snapshot", args: ["snapshot"] },
  { form: "text", args: ["get", "text", "body"] },
  { form: "read", args: ["read"] },
];

async function runReads(a: AbArgs): Promise<void> {
  const file = join(a.out, "reads.jsonl");
  const done = new Set(readJsonl<ReadRow>(file).map((r) => `${r.system}\u0000${r.pageId}`));
  const gold = loadGold(a.gold);
  const routed = browserRoutedFromH2h(readJsonl(a.h2h));
  let pages = selectAbReadPages(gold, routed, { n: a.n });
  if (a.limit) pages = pages.slice(0, a.limit);
  writeFileSync(join(a.out, "read-pages.json"), JSON.stringify(pages.map((p) => ({ pageId: p.pageId, url: p.url, stratum: p.stratum, reason: p.reason })), null, 1));
  log(`reads: ${pages.length} pages (${pages.filter((p) => p.reason === "h2h-browser-routed").length} from h2h browser-routed)`);

  const hc: ToolSession = await openToolSession({ root: ROOT, dbUrl: a.db, fixture: false });
  const ab = abSession(a.bin, `abread${tag}`, 90_000);
  let hcCold = true;
  let abCold = true;
  const hostOf = (u: string) => new URL(u).hostname;
  try {
    for (let i = 0; i < pages.length; i++) {
      const g: ExpGold = pages[i]!;
      const first = firstSystem(i);
      const base = { pageId: g.pageId, host: hostOf(g.url), stratum: g.stratum, first };
      const doHc = async () => {
        if (done.has(`hypercrawl\u0000${g.pageId}`)) return;
        const t0 = performance.now();
        let text = "";
        let isError = true;
        try {
          const r = await hc.call("hypercrawl_read", { url: g.url, fetchFirst: false }, 120_000);
          text = r.text;
          isError = r.isError;
        } catch (e) {
          text = e instanceof Error ? e.message : String(e);
        }
        const ms = performance.now() - t0;
        const p = parseCrawlResult({ isError, text });
        const md = p.markdown;
        const row: ReadRow = {
          ...base, system: "hypercrawl", form: "markdown", cold: hcCold, ms, chars: md?.length ?? 0, tokens: approxTokens(md?.length ?? 0),
          needle: needleReturned(g, md), keys: readKeysHit(g, md), ...(md === null ? { error: (p.error ?? "no markdown").slice(0, 300) } : {}),
        };
        hcCold = false;
        appendFileSync(file, JSON.stringify(row) + "\n");
        log(`  hc  ${g.pageId} ${Math.round(ms)}ms ${row.chars}c needle=${row.needle}${row.error ? ` ERR ${row.error.slice(0, 80)}` : ""}`);
      };
      const doAb = async () => {
        if (done.has(`agent-browser\u0000${g.pageId}`)) return;
        const t0 = performance.now();
        const open = await ab.run(["open", g.url]);
        const openMs = performance.now() - t0;
        const cold = abCold;
        abCold = false;
        for (const f of AB_FORMS) {
          const t1 = performance.now();
          const r = open.ok ? await ab.run(f.args) : { ok: false, out: open.out };
          const cmdMs = performance.now() - t1;
          const out = r.ok ? r.out : null;
          const row: ReadRow = {
            ...base, system: "agent-browser", form: f.form, cold, ms: openMs + cmdMs, openMs, chars: out?.length ?? 0, tokens: approxTokens(out?.length ?? 0),
            needle: needleReturned(g, out), keys: readKeysHit(g, out),
            ...(out === null ? { error: `${open.ok ? f.args.join(" ") : "open"}: ${r.out.trim().slice(0, 240)}` } : {}),
          };
          appendFileSync(file, JSON.stringify(row) + "\n");
        }
        log(`  ab  ${g.pageId} open ${Math.round(openMs)}ms ${open.ok ? "" : `ERR ${open.out.trim().slice(0, 80)}`}`);
      };
      log(`[${i + 1}/${pages.length}] ${g.pageId} (${first} first)`);
      if (first === "hypercrawl") {
        await doHc();
        await doAb();
      } else {
        await doAb();
        await doHc();
      }
    }
  } finally {
    await ab.close();
    startedSessions.delete(ab.session);
    await hc.close();
  }
}

// ------------------------------------------------------------------ actions

async function runActions(a: AbArgs): Promise<void> {
  const file = join(a.out, "actions.jsonl");
  const done = new Set(readJsonl<ActionRow>(file).map((r) => `${r.system}\u0000${r.taskId}`));
  const tasks = a.limit ? actionTasks().slice(0, a.limit) : actionTasks();
  const systems = ["hypercrawl-off", "hypercrawl-auto", "agent-browser"] as const;
  const store = new MemoryRouteLogStore();
  for (let ti = 0; ti < tasks.length; ti++) {
    const task = tasks[ti]!;
    // Rotate which system runs first, task by task.
    const order = systems.map((_, k) => systems[(k + ti) % systems.length]!);
    for (const sys of order) {
      if (done.has(`${sys}\u0000${task.id}`)) continue;
      const env = await actionEnv(task, `ab-${tag}-${sys}`);
      let row: ActionRow;
      try {
        if (sys === "agent-browser") {
          // No authoring step here: the redesign (or sign-out) is in place before the driver starts.
          await env.afterCall?.({ tool: "hypercrawl_act", args: { action: "script", author: true }, isError: false, text: "", ms: 0 });
          const cli = abSession(a.bin, `abact${tag}${ti}`, 30_000);
          const t0 = performance.now();
          const o = await runAbAction(task, env.given, cli);
          const ms = performance.now() - t0;
          startedSessions.delete(cli.session);
          const g = gradeAction(task, env.truth(), o.claim);
          row = { system: sys, taskId: task.id, success: g.success, ms, commands: o.commands, tokens: approxTokens(o.snapshotChars), why: `${g.why}`, ...(o.error ? { error: o.error } : {}) };
        } else {
          const inner = await openToolSession({
            root: ROOT, dbUrl: a.db, fixture: true,
            extraEnv: { HYPERCRAWL_SCRIPT_MIN_GAP_S: "0", HYPERCRAWL_SCRIPT_DAILY_CAP: "1000", HYPERCRAWL_HUMANIZE: sys === "hypercrawl-off" ? "off" : "auto" },
          });
          const session = new RecordingSession(inner, env.afterCall);
          let o;
          try {
            o = await runRouterTask(task, { session, store, timeoutMs: 120_000, given: { ...env.given, idempotencyKey: `ab-${tag}-${sys}-${task.id}` } });
          } finally {
            await inner.close();
          }
          const g = gradeAction(task, env.truth(), o.claim);
          const chars = session.calls.reduce((s, c) => s + c.text.length, 0);
          row = { system: sys, taskId: task.id, success: g.success, ms: o.latencyMs, commands: o.toolCalls, tokens: approxTokens(chars), why: g.why, ...(o.error ? { error: o.error.slice(0, 300) } : {}) };
        }
      } finally {
        await env.close();
      }
      appendFileSync(file, JSON.stringify(row) + "\n");
      log(`${sys} ${task.id}: ${row.success ? "OK" : "FAIL"} ${Math.round(row.ms)}ms ${row.commands} cmds ${row.tokens} tok (${row.why})${row.error ? ` [${row.error.slice(0, 100)}]` : ""}`);
    }
  }
}

// ------------------------------------------------------------------ snapshot reads (opt-in)

const SNAP_UNITS = ["hc-markdown", "hc-snapshot", "ab"] as const;

async function runSnapReads(a: AbArgs): Promise<void> {
  const file = join(a.out, "reads.jsonl");
  const done = new Set(readJsonl<ReadRow>(file).map((r) => `${r.system}\u0000${r.form}\u0000${r.pageId}`));
  const gold = loadGold(a.gold);
  let pages: ExpGold[];
  if (a.pages) {
    const byId = new Map(gold.map((g) => [g.pageId, g]));
    pages = (JSON.parse(readFileSync(a.pages, "utf8")) as Array<{ pageId: string }>).flatMap((p) => (byId.has(p.pageId) ? [byId.get(p.pageId)!] : []));
  } else {
    pages = selectAbReadPages(gold, browserRoutedFromH2h(readJsonl(a.h2h)), { n: a.n });
  }
  if (a.limit) pages = pages.slice(0, a.limit);
  writeFileSync(join(a.out, "read-pages.json"), JSON.stringify(pages.map((p) => ({ pageId: p.pageId, url: p.url, stratum: p.stratum })), null, 1));
  log(`snapreads: ${pages.length} pages`);
  const hc = await openToolSession({ root: ROOT, dbUrl: a.db, fixture: false, extraEnv: { HYPERCRAWL_SNAPSHOT: "1" } });
  const ab = abSession(a.bin, `absnap${tag}`, 90_000);
  const cold = new Set<string>(["hypercrawl\u0000markdown", "hypercrawl\u0000snapshot", "agent-browser"]);
  const hostOf = (u: string) => new URL(u).hostname;
  try {
    for (let i = 0; i < pages.length; i++) {
      const g = pages[i]!;
      const order = SNAP_UNITS.map((_, k) => SNAP_UNITS[(k + i) % SNAP_UNITS.length]!);
      const first: ReadSystem = order[0] === "ab" ? "agent-browser" : "hypercrawl";
      const base = { pageId: g.pageId, host: hostOf(g.url), stratum: g.stratum, first };
      const hcRead = async (form: "markdown" | "snapshot") => {
        if (done.has(`hypercrawl\u0000${form}\u0000${g.pageId}`)) return;
        const t0 = performance.now();
        let r: { isError: boolean; text: string };
        try {
          r = await hc.call("hypercrawl_read", { url: g.url, fetchFirst: false, ...(form === "snapshot" ? { format: "snapshot" } : {}) }, 120_000);
        } catch (e) {
          r = { isError: true, text: e instanceof Error ? e.message : String(e) };
        }
        const ms = performance.now() - t0;
        let out: string | null;
        let error: string | undefined;
        if (form === "markdown") {
          const p = parseCrawlResult(r);
          out = p.markdown;
          if (out === null) error = (p.error ?? "no markdown").slice(0, 300);
        } else {
          const p = parseSnapshotRead(r);
          out = p.text;
          error = p.error;
        }
        const key = `hypercrawl\u0000${form}`;
        const row: ReadRow = {
          ...base, system: "hypercrawl", form, cold: cold.delete(key), ms, chars: out?.length ?? 0, tokens: approxTokens(out?.length ?? 0),
          needle: needleReturned(g, out), keys: readKeysHit(g, out), ...(out === null ? { error: error ?? "no output" } : {}),
        };
        appendFileSync(file, JSON.stringify(row) + "\n");
        log(`  hc ${form} ${g.pageId} ${Math.round(ms)}ms ${row.chars}c needle=${row.needle} keys=${row.keys}${row.error ? ` ERR ${row.error.slice(0, 80)}` : ""}`);
      };
      const abRead = async () => {
        if (done.has(`agent-browser\u0000read\u0000${g.pageId}`)) return;
        const t0 = performance.now();
        const open = await ab.run(["open", g.url]);
        const openMs = performance.now() - t0;
        const isCold = cold.delete("agent-browser");
        for (const f of AB_FORMS.filter((x) => x.form === "read" || x.form === "snapshot-i")) {
          const t1 = performance.now();
          const r = open.ok ? await ab.run(f.args) : { ok: false, out: open.out };
          const out = r.ok ? r.out : null;
          const row: ReadRow = {
            ...base, system: "agent-browser", form: f.form, cold: isCold, ms: openMs + performance.now() - t1, openMs, chars: out?.length ?? 0, tokens: approxTokens(out?.length ?? 0),
            needle: needleReturned(g, out), keys: readKeysHit(g, out), ...(out === null ? { error: `${open.ok ? f.args.join(" ") : "open"}: ${r.out.trim().slice(0, 240)}` } : {}),
          };
          appendFileSync(file, JSON.stringify(row) + "\n");
        }
        log(`  ab ${g.pageId} open ${Math.round(openMs)}ms ${open.ok ? "" : `ERR ${open.out.trim().slice(0, 80)}`}`);
      };
      log(`[${i + 1}/${pages.length}] ${g.pageId} (${order.join(" > ")})`);
      for (const u of order) {
        if (u === "hc-markdown") await hcRead("markdown");
        else if (u === "hc-snapshot") await hcRead("snapshot");
        else await abRead();
      }
    }
  } finally {
    await ab.close();
    startedSessions.delete(ab.session);
    await hc.close();
  }
}

// ------------------------------------------------------------------ ref-step actions (opt-in)

async function runRefActions(a: AbArgs): Promise<void> {
  const file = join(a.out, "actions.jsonl");
  const done = new Set(readJsonl<ActionRow>(file).map((r) => `${r.system}\u0000${r.taskId}`));
  const tasks = a.limit ? actionTasks().slice(0, a.limit) : actionTasks();
  const systems = ["hypercrawl-ref-off", "hypercrawl-ref-auto"] as const;
  for (let ti = 0; ti < tasks.length; ti++) {
    const task = tasks[ti]!;
    const order = ti % 2 === 0 ? systems : [...systems].reverse();
    for (const sys of order) {
      if (done.has(`${sys}\u0000${task.id}`)) continue;
      const env = await actionEnv(task, `rf-${tag}-${sys}`);
      let row: ActionRow;
      try {
        // As for agent-browser: no authoring step, the redesign (or sign-out) is in place first.
        await env.afterCall?.({ tool: "hypercrawl_act", args: { action: "script", author: true }, isError: false, text: "", ms: 0 });
        const inner = await openToolSession({
          root: ROOT, dbUrl: a.db, fixture: true,
          extraEnv: { HYPERCRAWL_SNAPSHOT: "1", HYPERCRAWL_HUMANIZE: sys === "hypercrawl-ref-off" ? "off" : "auto" },
        });
        let o;
        const t0 = performance.now();
        try {
          o = await runRefAction(task, env.given, inner, { timeoutMs: 60_000 });
        } finally {
          await inner.close();
        }
        const ms = performance.now() - t0;
        const g = gradeAction(task, env.truth(), o.claim);
        row = {
          system: sys, taskId: task.id, success: g.success, ms, commands: o.calls, tokens: approxTokens(o.outputChars), why: g.why,
          steps: o.steps, confirmations: o.confirmations, ...(o.error ? { error: o.error.slice(0, 300) } : {}),
        } as ActionRow;
      } finally {
        await env.close();
      }
      appendFileSync(file, JSON.stringify(row) + "\n");
      log(`${sys} ${task.id}: ${row.success ? "OK" : "FAIL"} ${Math.round(row.ms)}ms ${row.commands} calls ${row.tokens} tok (${row.why})${row.error ? ` [${row.error.slice(0, 100)}]` : ""}`);
    }
  }
}

// ------------------------------------------------------------------ bot detection

// Navigator facts (the W0/W2 profiler's probe, trimmed), read-only.
const PROBE = `(async () => { const n = navigator; const r = { ua: n.userAgent, platform: n.platform, webdriver: n.webdriver, languages: n.languages,
  hardwareConcurrency: n.hardwareConcurrency, deviceMemory: n.deviceMemory, plugins: n.plugins.length, tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  screen: [screen.width, screen.height], window: [innerWidth, innerHeight, outerWidth, outerHeight] };
  try { const c = document.createElement('canvas').getContext('webgl'); const d = c.getExtension('WEBGL_debug_renderer_info'); r.webglRenderer = c.getParameter(d.UNMASKED_RENDERER_WEBGL); } catch (e) {}
  r.uaData = n.userAgentData ? n.userAgentData.brands.map((b) => b.brand + ' ' + b.version) : null; return JSON.stringify(r); })()`;
const TEXT = "document.body ? document.body.innerText : ''";
const SANNY_ROWS = `JSON.stringify(Array.from(document.querySelectorAll('td[id$="-result"], td.result, tr td:last-child')).map(td => ({id: td.id, cls: td.className, t: td.innerText.slice(0,80), row: (td.parentElement && td.parentElement.firstElementChild ? td.parentElement.firstElementChild.innerText.slice(0,60) : '')})).slice(0,80))`;
const RED = `JSON.stringify((() => { const out = []; for (const el of document.querySelectorAll('body *')) { if (el.children.length) continue; const t = (el.innerText || '').trim(); if (!t || t.length > 60) continue; const r = el.getBoundingClientRect(); if (!r.width || !r.height) continue; const m = /rgba?\\((\\d+), (\\d+), (\\d+)/.exec(getComputedStyle(el).color); if (m && +m[1] > 170 && +m[2] < 110 && +m[3] < 110) out.push(t); } return out; })())`;
const TARGETS: Array<[string, string, number]> = [
  ["sannysoft", "https://bot.sannysoft.com", 8000],
  ["creepjs", "https://abrahamjuliot.github.io/creepjs/", 25000],
  ["browserscan", "https://www.browserscan.net/bot-detection", 20000],
  ["pixelscan-fp", "https://pixelscan.net/fingerprint-check", 30000],
  ["pixelscan-bot", "https://pixelscan.net/bot-check", 30000],
];

interface ProbeDriver {
  goto(url: string): Promise<void>;
  evalString(js: string): Promise<string>;
}

async function probeWith(system: string, d: ProbeDriver, dir: string): Promise<BotProbeRaw> {
  const pages: Record<string, ProbePage> = {};
  const raw: BotProbeRaw & { probe?: unknown } = { system, pages };
  try {
    await d.goto("https://example.com");
    raw.probe = JSON.parse(await d.evalString(PROBE));
  } catch (e) {
    raw.probe = { error: String(e).slice(0, 300) };
  }
  for (const [name, url, wait] of TARGETS) {
    const p: ProbePage = {};
    try {
      await d.goto(url);
      await new Promise((r) => setTimeout(r, wait));
      p.text = await d.evalString(TEXT);
      if (name === "sannysoft") p.rows = JSON.parse(await d.evalString(SANNY_ROWS));
      if (name === "browserscan" || name === "pixelscan-bot") p.red = JSON.parse(await d.evalString(RED));
      writeFileSync(join(dir, `${name}-${system}.txt`), p.text ?? "");
    } catch (e) {
      p.error = String(e instanceof Error ? e.message : e).slice(0, 300);
    }
    pages[name] = p;
    log(`  ${system} ${name}: ${p.error ? `ERR ${p.error.slice(0, 100)}` : `${p.text?.length ?? 0} chars`}`);
  }
  writeFileSync(join(dir, `bot-${system}.json`), JSON.stringify(raw, null, 1));
  return raw;
}

async function runBot(a: AbArgs): Promise<void> {
  const dir = join(a.out, "bot");
  mkdirSync(dir, { recursive: true });
  // HyperCrawl default: withDrivablePage with no options but headless (the profiler's call).
  const { withDrivablePage } = await import("@hypercrawl/core");
  const dp = await withDrivablePage({ headless: true });
  const page = dp.page as unknown as { goto(u: string, o: object): Promise<unknown>; evaluate(js: string): Promise<unknown> };
  try {
    await probeWith("hypercrawl", {
      goto: async (u) => void (await page.goto(u, { waitUntil: "domcontentloaded", timeout: 45_000 })),
      evalString: async (js) => String(await page.evaluate(js)),
    }, dir);
  } finally {
    await dp.close();
  }
  const ab = abSession(a.bin, `abbot${tag}`, 60_000);
  const abJson = abCli(a.bin, ab.session, { timeoutMs: 60_000, json: true });
  try {
    await probeWith("agent-browser", {
      goto: async (u) => {
        const r = await ab.run(["open", u]);
        if (!r.ok) throw new Error(r.out.trim().slice(0, 200));
      },
      evalString: async (js) => {
        const r = await abJson.run(["eval", js]);
        const j = JSON.parse(r.out) as { success: boolean; data?: { result?: unknown }; error?: unknown };
        if (!j.success) throw new Error(String(j.error));
        return typeof j.data?.result === "string" ? j.data.result : JSON.stringify(j.data?.result ?? "");
      },
    }, dir);
  } finally {
    await ab.close();
    startedSessions.delete(ab.session);
  }
}

// ------------------------------------------------------------------ resources

async function runResources(a: AbArgs): Promise<void> {
  const file = join(a.out, "resources.jsonl");
  const { server, base } = await startFixtureServer();
  const url = `${base}/static`;
  try {
    for (let rep = 0; rep < a.resourceReps; rep++) {
      const order: ReadSystem[] = rep % 2 === 0 ? ["hypercrawl", "agent-browser"] : ["agent-browser", "hypercrawl"];
      for (const sys of order) {
        let row: ResourceRow & { serverStartMs?: number; peakBrowserRssMb?: number; error?: string };
        if (sys === "hypercrawl") {
          const t0 = performance.now();
          const hc = await openToolSession({ root: ROOT, dbUrl: a.db, fixture: true });
          const serverStartMs = performance.now() - t0;
          // The server and its browsers: this process's children (this process itself, which
          // also serves the fixture page, is not counted).
          const roots = async () => (await psSnapshot()).split("\n").map((l) => l.trim().split(/\s+/)).filter((c) => Number(c[1]) === process.pid).map((c) => Number(c[0]));
          const all = rssSampler(roots);
          const br = rssSampler(roots, 100, /chrom/i);
          const t1 = performance.now();
          const r = await hc.call("hypercrawl_read", { url, fetchFirst: false }, 60_000);
          const launchMs = performance.now() - t1;
          // Hold briefly so the sampler sees the settled tree.
          await new Promise((res) => setTimeout(res, 300));
          const peakRssMb = await all.stop();
          const peakBrowserRssMb = await br.stop();
          await hc.close();
          row = { system: sys, rep, launchMs, peakRssMb, peakBrowserRssMb, serverStartMs, ...(r.isError ? { error: r.text.slice(0, 200) } : {}) };
        } else {
          const before = new Set(abDaemonPids(await psSnapshot()));
          const ab = abSession(a.bin, `abres${tag}${rep}`, 60_000);
          let daemon: number[] = [];
          const roots = async () => {
            if (!daemon.length) daemon = abDaemonPids(await psSnapshot()).filter((p) => !before.has(p));
            return daemon;
          };
          const all = rssSampler(roots);
          const br = rssSampler(roots, 100, /chrom/i);
          const t1 = performance.now();
          const o = await ab.run(["open", url]);
          const s = o.ok ? await ab.run(["snapshot", "-i"]) : o;
          const launchMs = performance.now() - t1;
          await new Promise((res) => setTimeout(res, 300));
          const peakRssMb = await all.stop();
          const peakBrowserRssMb = await br.stop();
          await ab.close();
          startedSessions.delete(ab.session);
          row = { system: sys, rep, launchMs, peakRssMb, peakBrowserRssMb, ...(s.ok ? {} : { error: s.out.slice(0, 200) }) };
        }
        appendFileSync(file, JSON.stringify(row) + "\n");
        log(`resources ${sys} #${rep}: launch ${Math.round(row.launchMs)}ms, peak RSS ${Math.round(row.peakRssMb)} MB (browser ${Math.round(row.peakBrowserRssMb ?? 0)})${row.error ? ` ERR ${row.error}` : ""}`);
      }
    }
  } finally {
    server.close();
  }
}

// ------------------------------------------------------------------ report

function writeReport(a: AbArgs): void {
  const reads = readJsonl<ReadRow>(join(a.out, "reads.jsonl"));
  const actions = readJsonl<ActionRow>(join(a.out, "actions.jsonl"));
  const resources = readJsonl<ResourceRow & { serverStartMs?: number; peakBrowserRssMb?: number }>(join(a.out, "resources.jsonl"));
  const bot: BotSummary[] = [];
  for (const s of ["hypercrawl", "agent-browser"]) {
    const f = join(a.out, "bot", `bot-${s}.json`);
    if (existsSync(f)) bot.push(scoreBotProbe(JSON.parse(readFileSync(f, "utf8")) as BotProbeRaw));
  }
  let version = "unknown";
  try {
    version = execFileSync(a.bin, ["--version"], { encoding: "utf8" }).trim();
  } catch {
    /* binary gone */
  }
  let head = "unknown";
  try {
    head = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    /* not a checkout */
  }
  const extra = existsSync(join(a.out, "notes.md")) ? readFileSync(join(a.out, "notes.md"), "utf8").split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2)) : [];
  writeFileSync(join(a.out, "report.md"), renderAbReport({
    reads, actions, bot, resources,
    meta: { "agent-browser": version, "HyperCrawl checkout": head, generated: new Date().toISOString(), machine: `${process.platform} ${process.arch}` },
    notes: [...extra],
  }));
}

async function main(): Promise<void> {
  const a = parseAbArgs(process.argv.slice(2));
  if (resolve(a.out).startsWith(ROOT)) throw new Error("--out must be outside the repository (results are never committed)");
  mkdirSync(a.out, { recursive: true });
  const stop = async () => {
    await closeAllAb(a.bin);
    process.exit(130);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
  try {
    if (a.sections.includes("resources")) await runResources(a);
    if (a.sections.includes("actions")) await runActions(a);
    if (a.sections.includes("bot")) await runBot(a);
    if (a.sections.includes("reads")) await runReads(a);
    if (a.sections.includes("refactions")) await runRefActions(a);
    if (a.sections.includes("snapreads")) await runSnapReads(a);
  } finally {
    await closeAllAb(a.bin);
    writeReport(a);
  }
  log(`wrote ${join(a.out, "report.md")}`);
  try {
    await (await import("@hypercrawl/db")).closeAppDb();
  } catch {
    /* no pool opened */
  }
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.stack : e);
    process.exit(1);
  });
}
