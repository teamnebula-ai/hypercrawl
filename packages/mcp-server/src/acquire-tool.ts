/**
 * @hypercrawl/mcp-server — acquire-tool.ts
 *
 * The data-acquisition FRONT DOOR: run acquire()'s ladder over the cheap data
 * rungs (waterfall -> per-domain specialist) with a `data` intent, so the markdown
 * floor becomes a LOUD `blocked` outcome instead of a silent boilerplate return
 * (finding F5). This is the first MCP-tool adoption of acquire() (Issue 1A): it
 * ships as a NEW `hypercrawl_acquire` tool, leaving the existing data/crawl/agent
 * tools untouched. The ladder spans waterfall (1) -> learned extract (2) ->
 * DOM agent (3) -> set-of-marks (4) -> vision (5) -> specialist (6); the
 * extract/agent/SoM/vision rungs are OPTIONAL (present only when the handler wires
 * them). Every acquire runs under a USD cap: the caller's `maxUsd`, else
 * `HYPERCRAWL_ACQUIRE_MAX_USD` (default $0.50), so the $-priced rungs can never
 * run unbounded.
 *
 * The rung functions are INJECTED (runWaterfall / runSpecialist), so this
 * orchestration is unit-tested with no browser/network/registry. Capability
 * memory (F3) is OPTIONAL and also injected: when present it picks the cheapest
 * recently-working START rung and records each rung outcome so the ladder learns
 * (cheap-rung failures push the start up; the winning rung is reinforced); when
 * absent (e.g. no DB) the pure cold-start heuristic picks the start and nothing is
 * recorded. Memory calls are non-fatal — a DB hiccup never breaks acquisition.
 */

import { acquire, defaultAcquireMaxUsd } from "@hypercrawl/core";
import type { AcquireResult, AcquireOutcome, Intent, LadderRung, RungResult, RemainingBudget } from "@hypercrawl/core";
import { coldStartRung } from "@hypercrawl/registry";
import type { CapabilityOutcome, ColdStartCtx } from "@hypercrawl/registry";
import type { PlatformResult } from "@hypercrawl/platforms";
import { normalizeWaterfall, normalizePlatform, isTransientAgentStop } from "./rung-runners.js";

export { defaultAcquireMaxUsd };

/**
 * The slice of @hypercrawl/registry's CapabilityMemory the data front door uses.
 * Structural, so tests inject a fake and the real store satisfies it directly.
 */
export interface DataAcquireMemory {
  startRung(tenantId: string, domain: string, pageType: string, coldCtx: ColdStartCtx): Promise<number>;
  record(
    tenantId: string,
    domain: string,
    pageType: string,
    tier: number,
    outcome: CapabilityOutcome,
  ): Promise<void>;
}

export interface DataAcquireDeps {
  /** Run the data waterfall (rungs 0/1) for url+needle. Real: core.acquireData. */
  runWaterfall: (url: string, needle: string) => Promise<AcquireResult>;
  /** Run the platform provider (rung 6); null when inapplicable. Real: platformFetch. */
  runSpecialist: (url: string) => Promise<PlatformResult | null>;
  /**
   * Optional rung 2: run a learned extract tool (registry selectors). Returns a
   * normalized RungResult, or null when no tool applies (skip). Present only when
   * the handler wires it.
   */
  runExtract?: (url: string) => Promise<RungResult | null>;
  /**
   * Optional rung 3: drive the DOM agent to extract the data (normalized RungResult).
   * `remaining` is the budget left after cheaper rungs — the agent caps its own
   * spend by it so two $-priced rungs can't each spend the full per-acquire total.
   */
  runAgent?: (url: string, remaining?: RemainingBudget) => Promise<RungResult>;
  /** Optional rung 4: the set-of-marks agent; null = fallthrough to vision (rung 5).
   *  `remaining` is the budget left after cheaper rungs (see runAgent). */
  runSom?: (url: string, remaining?: RemainingBudget) => Promise<RungResult | null>;
  /** Optional rung 5: drive the computer-use vision loop (normalized RungResult).
   *  `remaining` is the budget left after cheaper rungs (see runAgent). */
  runVision?: (url: string, remaining?: RemainingBudget) => Promise<RungResult>;
  /** Per-call cost estimate for the specialist rung (USD). Default 0 for native. */
  specialistCostUsd?: number;
  /**
   * Per-acquire USD budget (short-circuits the climb, and is threaded to the
   * $-priced rungs as `remaining`). Unset = `defaultAcquireMaxUsd()`
   * (env `HYPERCRAWL_ACQUIRE_MAX_USD`, default 0.50).
   */
  maxUsd?: number;
  /** Per-acquire Hermes slot-seconds budget (F2). */
  maxSlotSeconds?: number;
  /** True when a per-domain specialist handles this URL — steers the cold-start rung. */
  hasSpecialist?: boolean;
  /**
   * Optional capability memory (F3). When present, `startRung` picks the start
   * rung and every non-skip rung outcome is recorded. When omitted, the pure
   * cold-start heuristic picks the start and nothing is recorded.
   */
  memory?: { store: DataAcquireMemory; tenantId: string; domain: string; pageType: string };
}

/**
 * Run the data front door. The ladder is cost-ordered [waterfall (tier 1) ->
 * specialist (tier 6)]; acquire() climbs to the specialist only when the
 * waterfall did NOT satisfy the data intent (a markdown floor / empty payload
 * fails the intent-aware success check, F5). The START rung comes from capability
 * memory when available (cheapest-that-recently-works), else the cold-start
 * heuristic (a matched specialist -> start at the specialist, skipping the
 * waterfall). Returns the AcquireOutcome.
 */
export async function runDataAcquire(
  url: string,
  opts: { needle?: string },
  deps: DataAcquireDeps,
): Promise<AcquireOutcome> {
  const needle = opts.needle ?? "";
  const intent: Intent = { kind: "data", ...(opts.needle ? { needle: opts.needle } : {}) };
  // Cost-ordered ladder: waterfall (1) -> learned extract (2) -> DOM agent (3) ->
  // vision (5) -> per-domain specialist (6). The extract/agent/vision rungs are
  // present only when the handler wires them; acquire() climbs through whichever
  // exist until the data intent is satisfied.
  const fullLadder: LadderRung[] = [
    {
      tier: 1,
      run: async (u) => normalizeWaterfall(await deps.runWaterfall(u, needle)),
    },
  ];
  if (deps.runExtract) fullLadder.push({ tier: 2, run: (u) => deps.runExtract!(u) });
  if (deps.runAgent) fullLadder.push({ tier: 3, run: (u, _i, rem) => deps.runAgent!(u, rem) });
  if (deps.runSom) fullLadder.push({ tier: 4, run: (u, _i, rem) => deps.runSom!(u, rem) });
  if (deps.runVision) fullLadder.push({ tier: 5, run: (u, _i, rem) => deps.runVision!(u, rem) });
  fullLadder.push({
    tier: 6,
    run: async (u) => normalizePlatform(await deps.runSpecialist(u), deps.specialistCostUsd ?? 0),
  });
  // hasRegistryTool is false here: this ladder has no extract rung, so the
  // heuristic only chooses between waterfall (0/1) and the specialist (6).
  const coldCtx: ColdStartCtx = { hasSpecialist: deps.hasSpecialist ?? false };

  // Pick the START rung: learned memory when available (cheapest recently-working
  // rung), else the pure cold-start heuristic. A memory failure is non-fatal.
  let startTier = coldStartRung(coldCtx);
  if (deps.memory) {
    try {
      startTier = await deps.memory.store.startRung(
        deps.memory.tenantId,
        deps.memory.domain,
        deps.memory.pageType,
        coldCtx,
      );
    } catch {
      // keep the cold-start tier
    }
  }
  // Start at the cheapest ladder rung whose tier >= startTier; never empty.
  const sliced = fullLadder.filter((r) => r.tier >= startTier);
  const ladder = sliced.length > 0 ? sliced : [fullLadder[fullLadder.length - 1]!];

  const outcome = await acquire(url, intent, {
    ladder,
    maxUsd: deps.maxUsd ?? defaultAcquireMaxUsd(),
    ...(deps.maxSlotSeconds !== undefined ? { maxSlotSeconds: deps.maxSlotSeconds } : {}),
  });

  // Record each non-skip rung attempt so memory learns: a cheap rung that failed
  // the intent pushes the start rung up next time; the winning rung is reinforced.
  // Non-fatal — a record failure must never break the acquisition result.
  if (deps.memory) {
    const m = deps.memory;
    for (const attempt of outcome.attempts) {
      if (attempt.via === "skip") continue;
      // F3 flake rule: a transient agent/vision stop (timeout / error) is a blip,
      // NOT a capability failure — never record it, so a network hiccup can't
      // demote a rung that normally works. The agent/vision normalizers fold such
      // stops into blocked + reason, so the attempt's reason carries the signal.
      if (!attempt.ok && attempt.reason !== undefined && isTransientAgentStop(attempt.reason)) {
        continue;
      }
      const capOutcome: CapabilityOutcome = attempt.ok
        ? { kind: "success", costUsd: attempt.costUsd }
        : { kind: "failure", costUsd: attempt.costUsd };
      try {
        await m.store.record(m.tenantId, m.domain, m.pageType, attempt.tier, capOutcome);
      } catch {
        // non-fatal
      }
    }
  }

  return outcome;
}
