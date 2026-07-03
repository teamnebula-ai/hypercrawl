/**
 * @hypercrawl/core — acquire.ts
 *
 * `acquire(url, intent)` is the single front door of the capability ladder: it
 * runs cost-ordered rungs (cheap fetch/hydration → learned tool → DOM agent →
 * set-of-marks → vision → specialist), climbs when a rung does NOT satisfy the
 * caller's intent, accumulates cost, and either returns the payload or fails
 * LOUDLY with a reason. It is the orchestration core only: each rung is an
 * injected `RungRunner`, so this module has no browser/network/LLM of its own
 * and is fully unit-testable with fakes. The real rungs (waterfall.acquireData,
 * runExtractTool, runAgent, the vision loop, specialistFetch) are wired into the
 * ladder when the MCP tools adopt acquire() — kept out of here so acquire() ships
 * dark and behavior-neutral first.
 *
 * The load-bearing decision is `succeeded(intent, result)` — the INTENT-AWARE
 * success predicate. `waterfall.acquireData` ALWAYS returns a markdown floor
 * (even boilerplate, even empty on a fetch throw), so a ladder that climbs on
 * "the rung returned something" would treat rung 0 as success for a data intent
 * and never climb (finding F5). Here, the markdown floor and empty payloads are
 * FAILURES for a data/extract intent, so the loop keeps climbing to a rung that
 * actually gets the data.
 */
export type Tier = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/** Which method produced a result (mirrors the ladder rungs + reach vias). */
export type AcquireVia =
  | "api-replay"
  | "hydration"
  | "markdown"
  | "extract"
  | "agent"
  | "som"
  | "vision"
  | "specialist";

/**
 * What the caller wants from a URL. The success predicate is intent-aware:
 *  - `markdown`  — page text/markdown; the markdown floor IS success.
 *  - `data`      — structured data (API replay / hydration); the markdown floor
 *                  is NOT success. `needle`, when set, must appear in the data.
 *  - `extract`   — extracted fields (learned tool / agent); an empty extraction
 *                  is NOT success. `needle`, when set, must appear in the data.
 *  - `interact`  — drive the page toward `goal`; success = the agent FINISHED
 *                  with a non-empty answer (a max_steps/blocked run is a failure).
 *
 * Per-field requirements (e.g. "must contain both price AND sku") are expressed
 * today via `needle`; a richer `requires` list is a later intent extension.
 */
export type Intent =
  | { kind: "markdown" }
  | { kind: "data"; needle?: string }
  | { kind: "extract"; needle?: string }
  | { kind: "interact"; goal: string; needle?: string };

/**
 * A rung's result, normalized across the very different native shapes
 * (AcquireResult, ExtractResult, AgentResult, string|null). The rung runner owns
 * the mapping; acquire() only reads this normal form.
 */
export interface RungResult {
  /** How this rung produced the result. */
  via: AcquireVia;
  /** The acquired payload (shape depends on rung/intent); undefined when none. */
  data?: unknown;
  /** Page markdown when the rung has it (rung 0/1). */
  markdown?: string;
  /** Cost attributed to THIS rung attempt (USD; Hermes is 0 until F2/T3). */
  costUsd: number;
  /** The rung itself detected a hard block (authwall/captcha/max_steps/etc). */
  blocked?: boolean;
  /** Rung-level failure reason (surfaced on the loud-blocked outcome). */
  reason?: string;
}

/** Run one rung. Returns null when the rung is INAPPLICABLE (skip, not fail). */
export type RungRunner = (url: string, intent: Intent) => Promise<RungResult | null>;

/** A rung in the ladder: its cost tier + how to run it. */
export interface LadderRung {
  tier: Tier;
  run: RungRunner;
}

export interface LadderDeps {
  /** Cost-ordered rungs. Real rungs are wired when the MCP tools adopt acquire(). */
  ladder: LadderRung[];
  /**
   * Per-acquire USD budget. When the accumulated cost reaches this, the climb is
   * short-circuited (outcome `blocked`, reason `budget_exhausted`) BEFORE the
   * next rung runs — a budget that only reports after the fact is not a budget.
   */
  maxUsd?: number;
}

/** One rung attempt, for the cost ledger + observability. */
export interface AttemptRecord {
  tier: Tier;
  via: AcquireVia | "skip";
  costUsd: number;
  ok: boolean;
  reason?: string;
}

export interface AcquireOutcome {
  /** The acquired payload on success; undefined when blocked. */
  data?: unknown;
  /** Page markdown when a rung produced it. */
  markdown?: string;
  /** The rung that produced the result, or the highest rung tried on block. */
  tier: Tier;
  /** Total cost across every attempted rung. */
  costUsd: number;
  /** True when no rung satisfied the intent. */
  blocked: boolean;
  /** Why it is blocked (loud failure). Absent on success. */
  reason?: string;
  /** Which method produced the result, or "none" when blocked. */
  via: AcquireVia | "none";
  /** Per-rung ledger (cost attribution + why each rung was accepted/rejected). */
  attempts: AttemptRecord[];
}

/** JSON stringify that never throws (circular refs → best effort). */
function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return String(v);
  }
}

/**
 * Is a payload "empty" for the purpose of the success predicate? undefined/null,
 * blank strings, empty arrays, empty objects, and objects/arrays whose every
 * value is itself empty (e.g. an extract result `{price: [], sku: []}`). Numbers
 * and booleans are never empty.
 */
export function isEmptyData(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v === "string") return v.trim().length === 0;
  if (typeof v === "number" || typeof v === "boolean") return false;
  if (Array.isArray(v)) return v.length === 0 || v.every(isEmptyData);
  if (typeof v === "object") {
    const keys = Object.keys(v as Record<string, unknown>);
    if (keys.length === 0) return true;
    return keys.every((k) => isEmptyData((v as Record<string, unknown>)[k]));
  }
  return false;
}

/**
 * The INTENT-AWARE success predicate (F5). Given the caller's intent and a rung's
 * normalized result, decide whether the intent was actually satisfied — this is
 * the climb trigger, NOT "the rung returned a non-error object".
 */
export function succeeded(intent: Intent, r: RungResult): boolean {
  switch (intent.kind) {
    case "markdown":
      // The floor is legitimate here: any non-empty page markdown satisfies it.
      return typeof r.markdown === "string" && r.markdown.trim().length > 0;

    case "data":
    case "extract": {
      // The markdown floor is NOT structured data — keep climbing.
      if (r.via === "markdown") return false;
      if (isEmptyData(r.data)) return false;
      if (intent.needle && !safeStringify(r.data).includes(intent.needle)) return false;
      return true;
    }

    case "interact": {
      // The agent must have FINISHED with a non-empty answer. The rung runner
      // sets `blocked` for a max_steps / error / authwall run (not a success).
      if (r.blocked) return false;
      if (isEmptyData(r.data)) return false;
      if (intent.needle && !safeStringify(r.data).includes(intent.needle)) return false;
      return true;
    }
  }
}

function loudBlocked(
  attempts: AttemptRecord[],
  highestTier: Tier,
  costUsd: number,
  reason: string,
): AcquireOutcome {
  return { tier: highestTier, costUsd, blocked: true, reason, via: "none", attempts };
}

/**
 * Run the capability ladder for one URL + intent. Rungs are tried in the order
 * given (cost-ordered by the caller); the loop returns the first rung whose
 * result SATISFIES the intent, climbs past rungs that don't, records cost per
 * rung, short-circuits when the budget is exhausted, and fails loudly (with a
 * reason) when every rung is exhausted. Never throws: a rung that throws is
 * recorded as a failed attempt and the climb continues.
 */
export async function acquire(
  url: string,
  intent: Intent,
  deps: LadderDeps,
): Promise<AcquireOutcome> {
  const attempts: AttemptRecord[] = [];
  let total = 0;
  let highestTier: Tier = deps.ladder[0]?.tier ?? 0;
  let lastFailReason: string | undefined;

  for (const rung of deps.ladder) {
    // Budget short-circuits the climb BEFORE running the next (possibly
    // expensive) rung — this is what makes cost first-class, not observed.
    if (deps.maxUsd !== undefined && total >= deps.maxUsd) {
      return loudBlocked(attempts, highestTier, total, "budget_exhausted");
    }

    highestTier = rung.tier;

    let r: RungResult | null;
    try {
      r = await rung.run(url, intent);
    } catch (err) {
      const reason = `error: ${err instanceof Error ? err.message : String(err)}`;
      attempts.push({ tier: rung.tier, via: "skip", costUsd: 0, ok: false, reason });
      lastFailReason = reason;
      continue;
    }

    // null = the rung is inapplicable for this URL (e.g. no specialist match, no
    // registry tool). Record a skip and climb; it is not a block.
    if (r === null) {
      attempts.push({ tier: rung.tier, via: "skip", costUsd: 0, ok: false, reason: "inapplicable" });
      continue;
    }

    total += r.costUsd;
    const ok = succeeded(intent, r);
    attempts.push({
      tier: rung.tier,
      via: r.via,
      costUsd: r.costUsd,
      ok,
      reason: ok ? undefined : (r.reason ?? "intent_not_satisfied"),
    });

    if (ok) {
      return {
        data: r.data,
        markdown: r.markdown,
        tier: rung.tier,
        costUsd: total,
        blocked: false,
        via: r.via,
        attempts,
      };
    }

    // Remember the most informative failure reason for the loud outcome:
    // the rung's own reason if it gave one, else "blocked" for a hard block.
    if (r.reason) lastFailReason = r.reason;
    else if (r.blocked) lastFailReason = "blocked";
  }

  return loudBlocked(attempts, highestTier, total, lastFailReason ?? "no_rung_satisfied_intent");
}
