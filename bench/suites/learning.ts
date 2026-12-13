/**
 * Suite — learning loop. Each case runs the data front door (runDataAcquire) TWICE
 * on two pages of the same path template, sharing one capability memory, with a
 * fake browser render (fixture HTML + recorded XHR traffic), a fake API (replay
 * table), a fake DOM agent and a canned toolgen model. Between runs the site may
 * change (stale cases) or offer nothing learnable (unlearnable cases).
 *
 * Metrics:
 *   learnedRate   learnable cases whose run 2 is answered by a cheap rung
 *                 (api-replay / hydration / extract) with the correct data
 *   costRatio     Σ run-2 simulated cost / Σ run-1 simulated cost over learnable cases
 *   staleWrong    runs (any case) that claimed success with data lacking a gold
 *                 marker, or succeeded where gold says no rung can — must be 0
 *   staleWrongNoNeedle  the staleWrong runs made WITHOUT a needle: a stale artifact
 *                 returning a well-shaped record for a different entity, caught
 *                 only by the record-identity check — must be 0
 *   staleRecovered stale cases whose run 2 still returned the correct data
 *   run2Correct   cases whose run 2 verdict + data match gold
 */
import * as path from "node:path";
import {
  newLearningMemory,
  runLearningAcquire,
  type CapturedRequest,
  type CapturedResponse,
  type FakeReplay,
  type LearningRunResult,
} from "../adapters.js";
import type { SuiteResult } from "../lib/types.js";
import { FIXTURES_DIR, errMsg, listDir, ratio, readJson, readText, round, safeStringify } from "../lib/util.js";

interface ApiEntry {
  method: string;
  url: string;
  body?: string;
  status: number;
  response: unknown;
}

interface RunSpec {
  url: string;
  html: string;
  needle?: string;
  captured?: CapturedResponse[];
  agentData: unknown | null;
  api?: ApiEntry[];
  gold: { success: boolean; relevant: string[] };
}

interface CompactTool {
  name: string;
  selectors: Record<string, { primary: string; fallbacks?: string[] }>;
}

interface LearningCase {
  id: string;
  note: string;
  category: "learnable" | "stale" | "unlearnable";
  llmTools?: CompactTool[];
  api?: ApiEntry[];
  runs: [RunSpec, RunSpec];
  dir: string;
}

const CHEAP_VIAS = new Set(["api-replay", "hydration", "extract"]);
const NOW = [new Date("2026-06-01T00:00:00.000Z"), new Date("2026-06-02T00:00:00.000Z")];

export function loadLearningFixtures(): LearningCase[] {
  const root = path.join(FIXTURES_DIR, "learning");
  return listDir(root).map((id) => {
    const dir = path.join(root, id);
    const c = readJson<Omit<LearningCase, "id" | "dir">>(path.join(dir, "case.json"));
    return { ...c, id, dir };
  });
}

/** Same compact → ToolDef JSON expansion the toolgen suite uses. */
function llmRawFor(url: string, tools: CompactTool[]): string {
  const u = new URL(url);
  return JSON.stringify({
    tools: tools.map((t) => ({
      name: t.name,
      description: `${t.name} for ${u.hostname}`,
      inputSchema: { type: "object", properties: {} },
      _ghost_meta: {
        domain: u.hostname,
        url_pattern: `${u.hostname}${u.pathname}`,
        type: "extract",
        version: 1,
        generated_at: "2026-01-01T00:00:00.000Z",
        selectors: Object.fromEntries(
          Object.entries(t.selectors).map(([field, s]) => [
            field,
            {
              primary: { method: "by_context", selector: s.primary, confidence: 0.9 },
              fallbacks: (s.fallbacks ?? []).map((sel, i) => ({ method: "by_context", selector: sel, confidence: 0.7 - i * 0.1 })),
            },
          ]),
        ),
      },
    })),
  });
}

function sameBody(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  try {
    return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));
  } catch {
    return a === b;
  }
}

function fakeReplay(table: ApiEntry[]): (req: CapturedRequest) => FakeReplay {
  return (req) => {
    const hit = table.find(
      (e) => e.method.toUpperCase() === req.method.toUpperCase() && e.url === req.url && sameBody(e.body, req.body),
    );
    if (!hit) return { ok: false, status: 404, data: null };
    return { ok: hit.status < 400, status: hit.status, data: hit.response };
  };
}

function judge(run: RunSpec, r: LearningRunResult): { correct: boolean; wrong: boolean } {
  const blob = safeStringify(r.data);
  const relevantOk = run.gold.relevant.every((m) => blob.includes(m));
  if (!run.gold.success) return { correct: !r.success, wrong: r.success };
  return { correct: r.success && relevantOk, wrong: r.success && !relevantOk };
}

export async function runLearningSuite(): Promise<SuiteResult> {
  const t0 = performance.now();
  const fixtures = loadLearningFixtures();
  let learnable = 0, learned = 0, staleCases = 0, staleRecovered = 0, staleWrong = 0, staleWrongNoNeedle = 0;
  let run2Correct = 0, unlearnableReplayed = 0, errors = 0;
  let cost1 = 0, cost2 = 0;
  const cases: SuiteResult["cases"] = [];
  for (const c of fixtures) {
    try {
      const memory = newLearningMemory();
      const results: LearningRunResult[] = [];
      const verdicts: Array<{ correct: boolean; wrong: boolean }> = [];
      for (let i = 0; i < 2; i++) {
        const run = c.runs[i]!;
        const r = await runLearningAcquire({
          page: {
            url: run.url,
            html: readText(path.join(c.dir, run.html)),
            ...(run.captured ? { captured: run.captured } : {}),
            agentData: run.agentData,
            ...(run.needle ? { needle: run.needle } : {}),
          },
          memory,
          replay: fakeReplay(run.api ?? c.api ?? []),
          ...(c.llmTools ? { llmRaw: llmRawFor(c.runs[0].url, c.llmTools) } : {}),
          now: NOW[i]!,
        });
        results.push(r);
        const v = judge(run, r);
        verdicts.push(v);
        if (v.wrong) staleWrong++;
        if (v.wrong && !run.needle) staleWrongNoNeedle++;
      }
      const [r1, r2] = results as [LearningRunResult, LearningRunResult];
      const ok2 = verdicts[1]!.correct;
      if (ok2) run2Correct++;
      const cheap2 = ok2 && CHEAP_VIAS.has(r2.via);
      if (c.category === "learnable") {
        learnable++;
        if (cheap2) learned++;
        cost1 += r1.costUsd;
        cost2 += r2.costUsd;
      } else if (c.category === "stale") {
        staleCases++;
        if (ok2) staleRecovered++;
      } else if (r2.via === "api-replay" || r2.via === "extract") {
        unlearnableReplayed++;
      }
      cases.push({
        id: c.id,
        category: c.category,
        run1: { via: r1.via, success: r1.success, costUsd: round(r1.costUsd, 5), learnedApi: r1.learnedApi, learnedExtractor: r1.learnedExtractor, correct: verdicts[0]!.correct },
        run2: { via: r2.via, success: r2.success, costUsd: round(r2.costUsd, 5), attempts: r2.attempts, correct: ok2 },
        wrong: verdicts.some((v) => v.wrong),
        correct: verdicts.every((v) => v.correct),
      });
    } catch (e) {
      errors++;
      cases.push({ id: c.id, error: errMsg(e), correct: false });
    }
  }
  return {
    name: "learning",
    metrics: {
      fixtures: fixtures.length,
      learnableCases: learnable,
      learnedRate: ratio(learned, learnable),
      costRatio: cost1 === 0 ? 1 : round(cost2 / cost1),
      staleWrong,
      staleWrongNoNeedle,
      staleCases,
      staleRecovered,
      run2CorrectRate: ratio(run2Correct, fixtures.length),
      unlearnableReplayed,
      errors,
    },
    cases,
    durationMs: Math.round(performance.now() - t0),
  };
}
