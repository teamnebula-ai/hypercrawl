/**
 * @hypercrawl/core — acquire.ts
 *
 * `acquire(url, intent)` is the single front door of the capability ladder: it
 * runs cost-ordered rungs (cheap fetch/hydration → learned tool → DOM agent →
 * set-of-marks → vision → specialist), climbs when a rung does NOT satisfy the
 * caller's intent, accumulates cost on TWO axes (USD and Hermes slot-seconds —
 * the scarce proxy the USD axis can't see, finding F2), short-circuits the climb
 * when either budget is hit, and either returns the payload or fails LOUDLY. It is the orchestration core only: each rung is an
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
import { classifyTunnelFailure, isProxyTunnelFailure, type TunnelFailureScope } from "./proxy.js";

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
  /** USD cost attributed to THIS rung attempt ($-priced tiers: vision, Apify, proxy). */
  costUsd: number;
  /**
   * Second cost axis: Hermes/agent SLOT-SECONDS (concurrency-time). The scarce
   * resource is the single-shot Hermes proxy (MAX_CONCURRENCY=2), which is flat
   * $0 in USD (finding F2) — pricing it in dollars hides the real constraint. A
   * rung runner that consumes a Hermes/agent slot reports its wall-time here;
   * cheap rungs leave it 0/undefined. Defaults to 0 in the ledger.
   */
  slotSeconds?: number;
  /** The rung itself detected a hard block (authwall/captcha/max_steps/etc). */
  blocked?: boolean;
  /** Rung-level failure reason (surfaced on the loud-blocked outcome). */
  reason?: string;
  /** The underlying error message behind `reason`, when the rung has one. */
  detail?: string;
  /**
   * An agent run that ended on a prose turn instead of a finish call. Its `data`
   * is the model's own sentence, not extracted data, so data/extract goals
   * reject it. Interact goals may still accept a text answer.
   */
  prose?: boolean;
}

/**
 * The budget still available when a rung is about to run: the per-acquire total
 * MINUS what the prior rungs already spent. A rung that enforces its own internal
 * cap (a $-priced agent/vision loop) must cap on THIS, not the full per-acquire
 * total — otherwise two expensive rungs each capped at the full maxUsd overshoot
 * it (the climb short-circuit alone stops the NEXT rung, never the current one, so
 * "a budget that only reports after the fact is not a budget"). An axis is absent
 * here exactly when the caller set no budget for it (the rung keeps its own default).
 */
export interface RemainingBudget {
  maxUsd?: number;
  maxSlotSeconds?: number;
}

/**
 * Run one rung. Returns null when the rung is INAPPLICABLE (skip, not fail).
 * `remaining` is the budget left after prior rungs — a self-capping rung should
 * bound its own spend by it (see RemainingBudget); rungs with no internal cost cap
 * ignore it.
 */
export type RungRunner = (url: string, intent: Intent, remaining: RemainingBudget) => Promise<RungResult | null>;

/** A rung in the ladder: its cost tier + how to run it. */
export interface LadderRung {
  tier: Tier;
  run: RungRunner;
}

export interface LadderDeps {
  /** Cost-ordered rungs. Real rungs are wired when the MCP tools adopt acquire(). */
  ladder: LadderRung[];
  /**
   * Per-acquire USD budget. When the accumulated USD cost reaches this, the climb
   * is short-circuited (outcome `blocked`, reason `usd_budget_exhausted`) BEFORE
   * the next rung runs — a budget that only reports after the fact is not a budget.
   */
  maxUsd?: number;
  /**
   * Per-acquire Hermes/agent SLOT-SECONDS budget — the second axis (finding F2).
   * The USD axis can't see the scarce Hermes proxy (it is $0), so a wide crawl
   * could funnel every URL through 2 Hermes slots invisibly. When accumulated
   * slot-seconds reach this, the climb short-circuits (reason
   * `slot_budget_exhausted`). Independent of maxUsd; either axis stops the climb.
   */
  maxSlotSeconds?: number;
  /**
   * How far a refused proxy tunnel on `url` reaches (see {@link TunnelFailureScope}).
   * Defaults to {@link classifyTunnelFailure} over `process.env`; injectable so the
   * ladder stays testable without touching the environment.
   */
  classifyTunnelFailure?: (url: string) => TunnelFailureScope;
}

/** One rung attempt, for the cost ledger + observability. */
export interface AttemptRecord {
  tier: Tier;
  via: AcquireVia | "skip";
  costUsd: number;
  /** Hermes/agent slot-seconds this attempt consumed (0 for cheap rungs). */
  slotSeconds: number;
  ok: boolean;
  reason?: string;
  /** The underlying error message behind `reason` (e.g. the agent's model error). */
  detail?: string;
}

export interface AcquireOutcome {
  /** The acquired payload on success; undefined when blocked. */
  data?: unknown;
  /** Page markdown when a rung produced it. */
  markdown?: string;
  /** The rung that produced the result, or the highest rung tried on block. */
  tier: Tier;
  /** Total USD cost across every attempted rung. */
  costUsd: number;
  /** Total Hermes/agent slot-seconds across every attempted rung (finding F2). */
  slotSeconds: number;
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
      // A rung that reported a hard block (max_steps / max_usd / authwall) did NOT
      // cleanly produce its result — reject it even if it left behind data-shaped
      // chatter (e.g. a blocked vision rung whose finalText holds model narration).
      if (r.blocked) return false;
      // An agent's narration ("I'll read the page…") is not extracted data.
      if (r.prose) return false;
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

/**
 * Which budget axis (if any) is exhausted. USD guards $-priced tiers (vision,
 * Apify); slot-seconds guards the scarce Hermes proxy the USD axis can't see
 * (finding F2). Independent — either one stops the climb.
 */
function exceededBudget(
  deps: LadderDeps,
  totalUsd: number,
  totalSlotSeconds: number,
): string | null {
  if (deps.maxUsd !== undefined && totalUsd >= deps.maxUsd) return "usd_budget_exhausted";
  if (deps.maxSlotSeconds !== undefined && totalSlotSeconds >= deps.maxSlotSeconds) {
    return "slot_budget_exhausted";
  }
  return null;
}

function loudBlocked(
  attempts: AttemptRecord[],
  highestTier: Tier,
  costUsd: number,
  slotSeconds: number,
  reason: string,
): AcquireOutcome {
  return { tier: highestTier, costUsd, slotSeconds, blocked: true, reason, via: "none", attempts };
}

/** The loud-block reason for a refused tunnel no later rung can route around. */
function tunnelBlockedReason(scope: Exclude<TunnelFailureScope, "rotatable">, reason: string): string {
  const head = `proxy_tunnel_blocked: the configured proxy refused to tunnel to this host (${reason}). `;
  if (scope === "bypass_listed") {
    return (
      head +
      "The host is on HYPERCRAWL_PROXY_BYPASS, so the vendor refuses it on every exit and " +
      "rotation cannot reach it; the rung that sent it through the proxy should have gone direct."
    );
  }
  return (
    head +
    "Only one proxy exit is configured, so every rung would draw the same refusal. If the " +
    "vendor blocks this host, route it direct via HYPERCRAWL_PROXY_BYPASS; if the exit is " +
    "dead, add exits to HYPERCRAWL_PROXIES."
  );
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
  let totalUsd = 0;
  let totalSlotSeconds = 0;
  let highestTier: Tier = deps.ladder[0]?.tier ?? 0;
  let lastFailReason: string | undefined;

  for (const rung of deps.ladder) {
    // Budget short-circuits the climb BEFORE running the next (possibly expensive
    // or slow) rung — this is what makes cost first-class, not observed. Both
    // axes are checked: USD and Hermes slot-seconds (finding F2).
    const budgetReason = exceededBudget(deps, totalUsd, totalSlotSeconds);
    if (budgetReason) {
      return loudBlocked(attempts, highestTier, totalUsd, totalSlotSeconds, budgetReason);
    }

    highestTier = rung.tier;

    // Hand the rung the budget still LEFT (total minus prior spend) so a $-priced
    // rung caps its own spend by it, not by the full per-acquire total. An axis is
    // included only when the caller set it. Both are > 0 here: the short-circuit
    // above already returned when either axis was exhausted.
    const remaining: RemainingBudget = {
      ...(deps.maxUsd !== undefined ? { maxUsd: Math.max(0, deps.maxUsd - totalUsd) } : {}),
      ...(deps.maxSlotSeconds !== undefined
        ? { maxSlotSeconds: Math.max(0, deps.maxSlotSeconds - totalSlotSeconds) }
        : {}),
    };

    let r: RungResult | null;
    try {
      r = await rung.run(url, intent, remaining);
    } catch (err) {
      const reason = `error: ${err instanceof Error ? err.message : String(err)}`;
      attempts.push({ tier: rung.tier, via: "skip", costUsd: 0, slotSeconds: 0, ok: false, reason });
      // A refused proxy tunnel stops the climb only when no later rung can draw a
      // different exit: the host is on the bypass list (the vendor refuses it on every
      // exit), or at most one exit is configured. Climbing there re-collects one error per
      // rung and spends the whole slot budget doing it (observed on sbir.gov, 2026-09-14).
      // With a multi-exit pool each rung resolves its own proxy, so one dead exit is the
      // failure rotation exists for: record it and climb.
      if (isProxyTunnelFailure(err)) {
        const scope = (deps.classifyTunnelFailure ?? classifyTunnelFailure)(url);
        if (scope !== "rotatable") {
          return loudBlocked(
            attempts,
            highestTier,
            totalUsd,
            totalSlotSeconds,
            tunnelBlockedReason(scope, reason),
          );
        }
      }
      lastFailReason = reason;
      continue;
    }

    // null = the rung is inapplicable for this URL (e.g. no specialist match, no
    // registry tool). Record a skip and climb; it is not a block.
    if (r === null) {
      attempts.push({
        tier: rung.tier,
        via: "skip",
        costUsd: 0,
        slotSeconds: 0,
        ok: false,
        reason: "inapplicable",
      });
      continue;
    }

    const slot = r.slotSeconds ?? 0;
    totalUsd += r.costUsd;
    totalSlotSeconds += slot;
    const ok = succeeded(intent, r);
    attempts.push({
      tier: rung.tier,
      via: r.via,
      costUsd: r.costUsd,
      slotSeconds: slot,
      ok,
      reason: ok ? undefined : (r.reason ?? "intent_not_satisfied"),
      ...(!ok && r.detail ? { detail: r.detail } : {}),
    });

    if (ok) {
      return {
        data: r.data,
        markdown: r.markdown,
        tier: rung.tier,
        costUsd: totalUsd,
        slotSeconds: totalSlotSeconds,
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

  return loudBlocked(
    attempts,
    highestTier,
    totalUsd,
    totalSlotSeconds,
    lastFailReason ?? "no_rung_satisfied_intent",
  );
}
