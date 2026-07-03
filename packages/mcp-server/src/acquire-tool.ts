/**
 * @hypercrawl/mcp-server — acquire-tool.ts
 *
 * The data-acquisition FRONT DOOR: run acquire()'s ladder over the cheap data
 * rungs (waterfall -> per-domain specialist) with a `data` intent, so the markdown
 * floor becomes a LOUD `blocked` outcome instead of a silent boilerplate return
 * (finding F5). This is the first MCP-tool adoption of acquire() (Issue 1A): it
 * ships as a NEW `hypercrawl_acquire` tool, leaving the existing data/crawl/agent
 * tools untouched, and grows more rungs (extract, agent, SoM, vision) as they are
 * wired.
 *
 * The rung functions are INJECTED (runWaterfall / runSpecialist), so this
 * orchestration is unit-tested with no browser/network/registry; the tool handler
 * wires the real acquireData + specialistFetch.
 */

import { acquire } from "@hypercrawl/core";
import type { AcquireResult, AcquireOutcome, Intent, LadderRung } from "@hypercrawl/core";
import { normalizeWaterfall, normalizeSpecialist } from "./rung-runners.js";

export interface DataAcquireDeps {
  /** Run the data waterfall (rungs 0/1) for url+needle. Real: core.acquireData. */
  runWaterfall: (url: string, needle: string) => Promise<AcquireResult>;
  /** Run the per-domain specialist (rung 6); null when inapplicable. Real: specialistFetch. */
  runSpecialist: (url: string) => Promise<string | null>;
  /** Apify per-call cost estimate for the specialist rung (USD). Default 0. */
  specialistCostUsd?: number;
  /** Per-acquire USD budget (short-circuits the climb). */
  maxUsd?: number;
  /** Per-acquire Hermes slot-seconds budget (F2). */
  maxSlotSeconds?: number;
}

/**
 * Run the data front door. The ladder is cost-ordered [waterfall (tier 1) ->
 * specialist (tier 6)]; acquire() climbs to the specialist only when the
 * waterfall did NOT satisfy the data intent (a markdown floor / empty payload
 * fails the intent-aware success check, F5). Returns the AcquireOutcome.
 */
export async function runDataAcquire(
  url: string,
  opts: { needle?: string },
  deps: DataAcquireDeps,
): Promise<AcquireOutcome> {
  const needle = opts.needle ?? "";
  const intent: Intent = { kind: "data", ...(opts.needle ? { needle: opts.needle } : {}) };
  const ladder: LadderRung[] = [
    {
      tier: 1,
      run: async (u) => normalizeWaterfall(await deps.runWaterfall(u, needle)),
    },
    {
      tier: 6,
      run: async (u) => normalizeSpecialist(await deps.runSpecialist(u), deps.specialistCostUsd ?? 0),
    },
  ];
  return acquire(url, intent, {
    ladder,
    ...(deps.maxUsd !== undefined ? { maxUsd: deps.maxUsd } : {}),
    ...(deps.maxSlotSeconds !== undefined ? { maxSlotSeconds: deps.maxSlotSeconds } : {}),
  });
}
