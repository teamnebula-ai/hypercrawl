/**
 * @hypercrawl/mcp-server — rung-runners.ts
 *
 * The glue between acquire()'s ladder (core) and the real rung functions: pure
 * NORMALIZERS that map each rung's native result shape into acquire()'s
 * RungResult, plus classifyOutcome() — the capability-memory outcome classifier
 * that folds the F5 intent-aware success check and the F3 flake rule together.
 *
 * These are the pure mapping/classification pieces. The RungRunner that actually
 * CALLS a rung function (with its config), catches transient errors, and measures
 * slot-seconds wraps them. Kept pure so the tricky mapping is unit-tested with no
 * browser/LLM. Each MCP tool adopts acquire() by wiring a ladder of these runners
 * (Issue 1A: one tool at a time) — this is the shared normalization those runners
 * lean on so the seven rungs report a single, comparable result shape.
 */

import { succeeded, selectRelevantRecords, relevanceDisabled } from "@hypercrawl/core";
import type { RungResult, Intent, AcquireResult, ExtractResult } from "@hypercrawl/core";
import type { CapabilityOutcome } from "@hypercrawl/registry";
import type { AgentResult, VisionLoopResult, SomRungResult } from "@hypercrawl/agent";
import type { PlatformResult } from "@hypercrawl/platforms";

/**
 * Map waterfall.acquireData's result (rungs 0/1) into a RungResult. `source`
 * doubles as the via ("api-replay" | "hydration" | "markdown"). When there is no
 * top-level `data`, only the RELEVANT embedded records become the data — the
 * waterfall's `relevant` list when present, else the embedded records scored
 * here — so site-wide boilerplate (breadcrumbs, org/site JSON-LD, i18n/config
 * blobs) never passes for the page's data. `HYPERCRAWL_DATA_RELEVANCE=0`
 * restores the old all-records behaviour. The markdown floor is carried as
 * markdown — succeeded() rejects it for a data/extract intent (F5).
 */
export function normalizeWaterfall(
  r: AcquireResult,
  env: Record<string, string | undefined> = process.env,
): RungResult {
  let records = r.relevant;
  if (records === undefined && r.embedded && r.embedded.length > 0) {
    records = relevanceDisabled(env) ? r.embedded : selectRelevantRecords(r.embedded);
  }
  const data = r.data ?? (records && records.length > 0 ? records : undefined);
  return {
    via: r.source,
    data,
    markdown: r.markdown,
    ...(r.confidence !== undefined ? { confidence: r.confidence } : {}),
    ...(r.served ? { served: r.served } : {}),
    costUsd: 0,
    slotSeconds: 0,
  };
}

/** Map runExtractTool's result (rung 2) into a RungResult. */
export function normalizeExtract(r: ExtractResult): RungResult {
  return { via: "extract", data: r.fields, costUsd: 0, slotSeconds: 0 };
}

/** Agent stopped-reasons that are TRANSIENT (a flake), not a capability failure. */
const AGENT_TRANSIENT: ReadonlySet<string> = new Set(["error", "timeout"]);

/** Whether an agent stopped-reason should be treated as transient (flake), per F3. */
export function isTransientAgentStop(stoppedReason: string): boolean {
  return AGENT_TRANSIENT.has(stoppedReason);
}

/**
 * Map runAgent's result (rung 3, or rung 4 SoM) into a RungResult. Only
 * `finished` is a candidate success; anything else is blocked (with the
 * stopped-reason as the reason). usdSpent is the USD cost (0 for Hermes);
 * slotSeconds (agent wall-time) is measured by the runner and passed in — the
 * scarce Hermes resource the USD axis can't see (F2).
 */
export function normalizeAgent(
  r: AgentResult,
  opts: { slotSeconds?: number; via?: "agent" | "som" } = {},
): RungResult {
  const blocked = r.stoppedReason !== "finished";
  // The loop records finalText only when the run ended on a prose turn; a real
  // finish call carries data without it.
  const prose = !blocked && r.finalText !== undefined && r.data === r.finalText;
  return {
    via: opts.via ?? "agent",
    ...(prose ? { prose: true } : {}),
    data: r.data,
    markdown: r.finalMarkdown,
    costUsd: r.usdSpent,
    slotSeconds: opts.slotSeconds ?? 0,
    blocked,
    reason: blocked ? r.stoppedReason : undefined,
    ...(blocked && r.error ? { detail: r.error } : {}),
  };
}

/**
 * Map runVisionLoop's result (rung 5) into a RungResult. Only `end_turn` (the
 * model finished its turn) is a candidate success; max_steps/max_usd are blocked.
 * Vision is $-priced, so costUsd is supplied by the runner from the loop's spend.
 */
export function normalizeVision(
  r: VisionLoopResult,
  opts: { costUsd: number; slotSeconds?: number },
): RungResult {
  const blocked = r.stoppedReason !== "end_turn";
  return {
    via: "vision",
    data: r.finalText,
    costUsd: opts.costUsd + (r.jevUsdSpent ?? 0),
    slotSeconds: opts.slotSeconds ?? 0,
    blocked,
    reason: blocked ? r.stoppedReason : undefined,
  };
}

/**
 * Map runSomRung's result (rung 4) into a RungResult, or null. A `fallthrough`
 * (no markable elements / an out-of-range mark) returns null so acquire() SKIPS
 * this rung and climbs to pure vision (rung 5) — the documented SoM->vision
 * escalation — unless the rung already spent money, in which case it is a failed
 * (blocked) attempt carrying that spend so the ledger and budget see it.
 * `finished` is a success carrying the data; `blocked` (max_steps / max_usd) is a
 * hard block. Cost is the rung's own `usdSpent` unless the runner overrides it;
 * slotSeconds (SoM agent wall-time) is measured by the runner.
 */
export function normalizeSomRung(
  r: SomRungResult,
  opts: { costUsd?: number; slotSeconds?: number } = {},
): RungResult | null {
  const costUsd = opts.costUsd ?? r.usdSpent ?? 0;
  const slotSeconds = opts.slotSeconds ?? 0;
  if (r.kind === "fallthrough") {
    if (costUsd <= 0) return null;
    return { via: "som", data: undefined, costUsd, slotSeconds, blocked: true, reason: r.reason };
  }
  if (r.kind === "finished") {
    return { via: "som", data: r.data, costUsd, slotSeconds, blocked: false };
  }
  return { via: "som", data: undefined, costUsd, slotSeconds, blocked: true, reason: r.reason };
}

/**
 * Map a platform provider result (rung 6). null means INAPPLICABLE for this URL
 * (no provider / no capability / no credential) -> return null so acquire()
 * records a skip and climbs.
 *
 * Unlike the HTML-only predecessor, `data` carries the STRUCTURED records and
 * `markdown` carries the optional rendering. The `via` tag stays "specialist"
 * so capability-memory rows written before this change keep matching.
 */
export function normalizePlatform(
  result: PlatformResult | null,
  costUsd = 0,
): RungResult | null {
  if (result === null) return null;
  return {
    via: "specialist",
    data: result.records,
    markdown: result.html,
    costUsd: result.costUsd || costUsd,
    slotSeconds: 0,
  };
}

/**
 * Classify one rung attempt for capability memory (F3). A transient error
 * (5xx/timeout/network — the runner catches it, or an agent stopped with
 * error/timeout) is a FLAKE and is never recorded, so a blip can't demote a good
 * rung. Otherwise the F5 intent-aware success check (succeeded) decides success
 * vs. a real failure. costUsd flows to the memory's running average.
 */
export function classifyOutcome(
  intent: Intent,
  r: RungResult,
  transient = false,
): CapabilityOutcome {
  if (transient) return { kind: "flake" };
  if (succeeded(intent, r)) return { kind: "success", costUsd: r.costUsd };
  return { kind: "failure", costUsd: r.costUsd };
}
