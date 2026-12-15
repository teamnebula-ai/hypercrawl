/**
 * Suite — learn settle (Phase 4 R3). Each fixture is a scripted page timeline after the load
 * event (t = 0): DOM states and network requests, including long polls, repeating beacons and
 * event streams. The real `settlePage` + `NetworkActivity` run over it on a virtual clock, so
 * the suite is offline and deterministic. The legacy recording wait it replaces
 * (`waitUntil: "networkidle"` capped at 10 s, then a fixed 2.5 s pause) is modelled beside it.
 *
 * Metrics:
 *   spaLearnedRate           SPA fixtures whose late data endpoint finished before the settle ended
 *   staticAddedWait.p95Ms    p95 wait the settle adds after load on non-SPA fixtures
 *   staticAddedWait.maxMs    worst non-SPA wait
 *   spaWait.p95Ms/maxMs      SPA waits (bounded by the cap)
 *   targetsMet               1 when spaLearnedRate >= 0.9 and staticAddedWait.p95Ms <= 1500
 *   legacy.*                 the same figures for the legacy fixed wait
 */
import * as path from "node:path";
import { NetworkActivity, SETTLE_DEFAULTS, settlePage, type PageSignals, type SettleProbe } from "../adapters.js";
import type { SuiteResult } from "../lib/types.js";
import { FIXTURES_DIR, errMsg, percentile, ratio, readJson, round } from "../lib/util.js";
import * as fs from "node:fs";

interface DomState {
  at: number;
  textLength: number;
  domSize?: number;
  markers?: string[];
  busy?: boolean;
  scripts?: number;
  /** The DOM changes every `tick` ms from `at` on (a ticker that never goes quiet). */
  tick?: number;
}
interface ReqSpec {
  at: number;
  url: string;
  type?: string;
  /** null = never finishes. */
  duration: number | null;
  every?: number;
  until?: number;
}
export interface LearnSettleCase {
  id: string;
  kind: "spa" | "static";
  note: string;
  dataUrl?: string;
  dom: DomState[];
  requests: ReqSpec[];
}

const LEGACY_IDLE_MS = 500;
const LEGACY_IDLE_CAP_MS = 10_000;
const LEGACY_FIXED_MS = 2_500;
const STEP = 10;

export function loadLearnSettleFixtures(): LearnSettleCase[] {
  const dir = path.join(FIXTURES_DIR, "learn-settle");
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => ({ ...readJson<Omit<LearnSettleCase, "id">>(path.join(dir, f)), id: f.replace(/\.json$/, "") }));
}

interface Req {
  at: number;
  url: string;
  type: string;
  end: number;
}

function expand(reqs: ReqSpec[]): Req[] {
  const out: Req[] = [];
  for (const r of reqs) {
    const starts = r.every ? Array.from({ length: Math.floor(((r.until ?? r.at) - r.at) / r.every) + 1 }, (_, i) => r.at + i * r.every!) : [r.at];
    for (const at of starts) out.push({ at, url: r.every ? `${r.url}?n=${at}` : r.url, type: r.type ?? "fetch", end: r.duration === null ? Infinity : at + r.duration });
  }
  return out;
}

function domAt(dom: DomState[], t: number): PageSignals {
  let cur = dom[0]!;
  for (const d of dom) if (d.at <= t) cur = d;
  const ticks = cur.tick ? Math.floor((t - cur.at) / cur.tick) : 0;
  return {
    markers: cur.markers ?? [],
    textLength: cur.textLength + ticks,
    domSize: cur.domSize ?? cur.textLength,
    busy: cur.busy ?? false,
    scripts: cur.scripts ?? 1,
  };
}

/** Adaptive settle over the timeline: returns the wait and whether the data endpoint landed. */
async function runAdaptive(c: LearnSettleCase): Promise<{ waitedMs: number; learned: boolean; reason: string }> {
  const reqs = expand(c.requests);
  let t = 0;
  const activity = new NetworkActivity(() => t);
  const keys = reqs.map(() => ({}));
  const state = reqs.map(() => 0); // 0 pending, 1 started, 2 finished
  const apply = (): void => {
    reqs.forEach((r, i) => {
      if (state[i] === 0 && r.at <= t) {
        state[i] = 1;
        activity.request(keys[i]!, r.url, r.type);
      }
      if (state[i] === 1 && r.end <= t) {
        state[i] = 2;
        activity.finished(keys[i]!);
      }
    });
  };
  apply();
  const probe: SettleProbe = {
    now: () => t,
    sleep: async (ms) => {
      const end = t + ms;
      while (t < end) {
        t = Math.min(end, t + STEP);
        apply();
      }
    },
    inspect: async () => domAt(c.dom, t),
    network: () => activity.snapshot(),
  };
  const r = await settlePage(probe);
  const learned = c.dataUrl ? reqs.some((q, i) => q.url === c.dataUrl && state[i] === 2) : false;
  return { waitedMs: r.waitedMs, learned, reason: r.reason };
}

/** Legacy: networkidle (no request of any kind for 500 ms, capped at 10 s) + a fixed 2.5 s. */
function runLegacy(c: LearnSettleCase): { waitedMs: number; learned: boolean } {
  const reqs = expand(c.requests);
  let lastBusy = 0;
  let idleAt: number | null = null;
  for (let t = 0; t <= LEGACY_IDLE_CAP_MS; t += STEP) {
    if (reqs.some((r) => r.at <= t && t < r.end)) lastBusy = t;
    if (t - lastBusy >= LEGACY_IDLE_MS) {
      idleAt = t;
      break;
    }
  }
  const dataEnd = c.dataUrl ? Math.min(...reqs.filter((r) => r.url === c.dataUrl).map((r) => r.end)) : Infinity;
  if (idleAt === null) {
    // Idle timeout: the page is re-navigated to domcontentloaded, then the fixed pause.
    return { waitedMs: LEGACY_IDLE_CAP_MS + LEGACY_FIXED_MS, learned: dataEnd <= LEGACY_IDLE_CAP_MS };
  }
  const stop = idleAt + LEGACY_FIXED_MS;
  return { waitedMs: stop, learned: dataEnd <= stop };
}

export async function runLearnSettleSuite(): Promise<SuiteResult> {
  const t0 = performance.now();
  const fixtures = loadLearnSettleFixtures();
  const cases: SuiteResult["cases"] = [];
  let errors = 0, spa = 0, learned = 0, legacyLearned = 0, staticWaited = 0;
  const staticWaits: number[] = [], spaWaits: number[] = [], legacyStatic: number[] = [], legacySpa: number[] = [];
  for (const c of fixtures) {
    try {
      const a = await runAdaptive(c);
      const l = runLegacy(c);
      if (c.kind === "spa") {
        spa++;
        if (a.learned) learned++;
        if (l.learned) legacyLearned++;
        spaWaits.push(a.waitedMs);
        legacySpa.push(l.waitedMs);
      } else {
        staticWaits.push(a.waitedMs);
        legacyStatic.push(l.waitedMs);
        if (a.waitedMs > 0) staticWaited++;
      }
      cases.push({
        id: c.id,
        kind: c.kind,
        waitedMs: a.waitedMs,
        reason: a.reason,
        ...(c.kind === "spa" ? { learned: a.learned, legacyLearned: l.learned } : {}),
        legacyWaitedMs: l.waitedMs,
        correct: c.kind === "spa" ? a.learned : a.waitedMs <= 1_500,
      });
    } catch (e) {
      errors++;
      cases.push({ id: c.id, error: errMsg(e), correct: false });
    }
  }
  const sort = (xs: number[]): number[] => [...xs].sort((x, y) => x - y);
  const p95 = (xs: number[]): number => round(percentile(sort(xs), 95), 1);
  const max = (xs: number[]): number => (xs.length ? Math.max(...xs) : 0);
  const spaLearnedRate = ratio(learned, spa);
  const staticP95 = p95(staticWaits);
  return {
    name: "learn-settle",
    metrics: {
      fixtures: fixtures.length,
      spaCases: spa,
      staticCases: staticWaits.length,
      settleCapMs: SETTLE_DEFAULTS.maxMs,
      spaLearnedRate,
      "staticAddedWait.p95Ms": staticP95,
      "staticAddedWait.maxMs": max(staticWaits),
      staticWaited,
      "spaWait.p95Ms": p95(spaWaits),
      "spaWait.maxMs": max(spaWaits),
      targetsMet: spaLearnedRate >= 0.9 && staticP95 <= 1_500 ? 1 : 0,
      "legacy.spaLearnedRate": ratio(legacyLearned, spa),
      "legacy.staticAddedWait.p95Ms": p95(legacyStatic),
      "legacy.spaWait.p95Ms": p95(legacySpa),
      errors,
    },
    cases,
    durationMs: Math.round(performance.now() - t0),
  };
}
