/**
 * Offline evaluation: synthetic hosts whose candidates have a TRUE success
 * rate and cost, and four policies routing the same request stream:
 *
 *   v0            rules plus counts (chooseRoute, version v0)
 *   v1            Thompson sampling (chooseRoute, version v1)
 *   cheapest      always the lowest list price
 *   most_reliable always the highest TRUE success rate (an oracle on reliability)
 *
 * Every policy logs through recordOutcome into its own MemoryRouteLogStore and
 * skips an arm once the log flags it needs_reauthoring. An arm with breaksAt
 * returns needs_reauthoring from that request index on (a site change).
 *
 * Common random numbers: the host sequence and each request's outcome draw come
 * from streams that do not depend on the policy, so policies are compared on
 * the same traffic. Regret per request = the best expected reward among the
 * host's working arms minus the chosen arm's expected reward, with
 * reward = p - lambda * usd / costScaleUsd (v1's objective; broken arm: p = 0).
 */
import { mulberry32 } from "./rng.js";
import { chooseRoute, DEFAULT_ROUTER_CONFIG, recordOutcome, type RouterConfig } from "./router.js";
import { summarize } from "./stats.js";
import { MemoryRouteLogStore } from "./store.js";
import type { RouteFeatures } from "./types.js";
import { expectedReward } from "./v1.js";

export interface SimArm {
  id: string;
  /** True success rate. */
  p: number;
  /** True $ per request. */
  usd: number;
  /** From this global request index on, the arm returns needs_reauthoring. */
  breaksAt?: number;
}

export interface SimHost {
  host: string;
  arms: SimArm[];
}

export const SIM_POLICIES = ["v0", "v1", "cheapest", "most_reliable"] as const;
export type SimPolicy = (typeof SIM_POLICIES)[number];

export interface SimOptions {
  hosts: SimHost[];
  requests: number;
  policy: SimPolicy;
  seed: number;
  config?: Partial<RouterConfig>;
}

export interface SimResult {
  policy: SimPolicy;
  requests: number;
  successes: number;
  successRate: number;
  usd: number;
  /** usd / successes (Infinity with no success). */
  usdPerSuccess: number;
  /** Sum over requests of (best expected reward - chosen expected reward). */
  regret: number;
  /** Requests routed to an arm after it broke. */
  reauthoringHits: number;
}

/** Synthetic hosts covering the cases the router must handle. Costs in $ per request. */
export const DEFAULT_SCENARIO: SimHost[] = [
  // Cheap route works: anything dearer is waste.
  { host: "easy.test", arms: [{ id: "fetch", p: 0.99, usd: 0.0001 }, { id: "render", p: 0.995, usd: 0.003 }, { id: "residential", p: 0.999, usd: 0.03 }] },
  // Only the dearest route clears 95%; the middle one is the better value.
  { host: "hard.test", arms: [{ id: "fetch", p: 0.3, usd: 0.0001 }, { id: "render", p: 0.9, usd: 0.003 }, { id: "residential", p: 0.98, usd: 0.03 }] },
  // Nothing clears 95%.
  { host: "flaky.test", arms: [{ id: "fetch", p: 0.85, usd: 0.0002 }, { id: "render", p: 0.9, usd: 0.004 }] },
  // The learned replay breaks a fifth of the way in.
  { host: "breaks.test", arms: [{ id: "replay", p: 0.99, usd: 0.0001, breaksAt: 1000 }, { id: "render", p: 0.97, usd: 0.003 }, { id: "residential", p: 0.99, usd: 0.03 }] },
  // Two good routes close in reliability, far apart in cost.
  { host: "api.test", arms: [{ id: "api", p: 0.97, usd: 0.0005 }, { id: "render", p: 0.99, usd: 0.004 }] },
  // Logged-in reads: anonymous fetch almost never works.
  { host: "social.test", arms: [{ id: "fetch", p: 0.05, usd: 0.0001 }, { id: "account", p: 0.96, usd: 0.02 }, { id: "residential", p: 0.9, usd: 0.04 }] },
];

export async function simulate(opts: SimOptions): Promise<SimResult> {
  const cfg: RouterConfig = { ...DEFAULT_ROUTER_CONFIG, ...opts.config };
  const reward = (p: number, usd: number) => expectedReward(p, usd, 0, { lambda: cfg.lambda, costScaleUsd: cfg.costScaleUsd });
  const store = new MemoryRouteLogStore({ maxRecords: Math.max(opts.requests, 1) });
  const hostRng = mulberry32(opts.seed), outcomeRng = mulberry32(opts.seed ^ 0x9e3779b9), routerRng = mulberry32(opts.seed + 1);
  let successes = 0, usd = 0, regret = 0, reauthoringHits = 0;

  for (let i = 0; i < opts.requests; i++) {
    const host = opts.hosts[Math.floor(hostRng() * opts.hosts.length)]!;
    const u = outcomeRng();
    const features: RouteFeatures = { host: host.host, pathTemplate: "/item/:id", intent: "data", authState: "anonymous", hour: i % 24 };
    const broken = (a: SimArm) => a.breaksAt !== undefined && i >= a.breaksAt;
    const candidates = host.arms.map((a) => ({ id: a.id, expectedUsd: a.usd }));

    let chosen: string | null;
    if (opts.policy === "v0" || opts.policy === "v1") {
      const d = await chooseRoute({ store, tenantId: "sim", features, candidates, config: { ...cfg, version: opts.policy }, rng: routerRng });
      chosen = d.candidateId;
    } else {
      const stats = summarize(await store.recent("sim", features, 1), 1);
      const usable = host.arms.filter((a) => !stats.get(a.id)?.needsReauthoring);
      usable.sort(opts.policy === "cheapest" ? (a, b) => a.usd - b.usd : (a, b) => b.p - a.p);
      chosen = usable[0]?.id ?? null;
    }
    const working = host.arms.filter((a) => !broken(a));
    const best = Math.max(...working.map((a) => reward(a.p, a.usd)), 0);
    const arm = host.arms.find((a) => a.id === chosen);
    if (!arm) {
      regret += best;
      continue;
    }
    const isBroken = broken(arm);
    if (isBroken) reauthoringHits++;
    const ok = !isBroken && u < arm.p;
    if (ok) successes++;
    usd += arm.usd;
    regret += best - reward(isBroken ? 0 : arm.p, arm.usd);
    await recordOutcome(store, "sim", {
      features, candidateId: arm.id, outcome: isBroken ? "needs_reauthoring" : ok ? "success" : "fail",
      failureKind: isBroken ? "selector_miss" : ok ? null : "blocked", latencyMs: 0, modelUsd: arm.usd, at: i,
    });
  }
  return {
    policy: opts.policy,
    requests: opts.requests,
    successes,
    successRate: opts.requests ? successes / opts.requests : 0,
    usd,
    usdPerSuccess: successes ? usd / successes : Infinity,
    regret,
    reauthoringHits,
  };
}

export async function compareRouters(opts: Omit<SimOptions, "policy">): Promise<SimResult[]> {
  const out: SimResult[] = [];
  for (const policy of SIM_POLICIES) out.push(await simulate({ ...opts, policy }));
  return out;
}

/** The comparison as a markdown table. */
export function formatSimTable(rows: SimResult[]): string {
  const lines = [
    "| Policy | Requests | Success | $ total | $ per success | Regret | Regret per request | Broken-arm hits |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const r of rows) {
    lines.push(`| ${r.policy} | ${r.requests} | ${(100 * r.successRate).toFixed(1)}% | ${r.usd.toFixed(3)} | ${r.usdPerSuccess.toFixed(5)} | ${r.regret.toFixed(1)} | ${(r.regret / r.requests).toFixed(4)} | ${r.reauthoringHits} |`);
  }
  return lines.join("\n");
}
