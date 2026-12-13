/**
 * @hypercrawl/registry — capability.ts
 *
 * Capability memory: per-(tenant, domain, page-type, rung) outcome stats that let
 * the acquire() router START each site on the CHEAPEST rung that recently works,
 * instead of always climbing from rung 0. Two layers:
 *
 *   - PURE selection (pickStartRung / coldStartRung): the F3 correctness — cache
 *     the cheapest rung ABOVE a success-rate threshold, NOT the last rung that
 *     worked (one lucky rung-5 success must not pin a domain to vision forever);
 *     ignore stale stats (decay); a transient flake is NEVER recorded as a
 *     capability failure. Fully unit-tested with no DB.
 *   - CapabilityMemory: the Postgres-backed store (mirrors Registry — service
 *     client, tenantId-first, explicit tenant filter), backing the pure logic.
 *
 * Net-new table (finding F3): the registry stored only extraction templates, so
 * capability memory has its own home, with tenant_id from day one so one
 * tenant's routing never leaks into another's. Wired into acquire() when the MCP
 * tools adopt the router (T5); ships standalone.
 */

import { and, eq, sql } from "drizzle-orm";
import { getDb, capabilityMemory, type Db } from "@hypercrawl/db";

// ---------------------------------------------------------------------------
// Pure selection logic (no DB)
// ---------------------------------------------------------------------------

/** Per-rung outcome stats for one (tenant, domain, pageType). */
export interface TierStats {
  tier: number;
  successCount: number;
  attemptCount: number;
  totalCostUsd: number;
  /** Epoch ms of the last recorded outcome (drives decay). */
  lastOutcomeMs: number;
  /** Epoch ms of the last success, or null if never. */
  lastSuccessMs: number | null;
}

export interface StartRungConfig {
  /** Minimum recent success-rate for a rung to be trusted (default 0.6). */
  successThreshold: number;
  /** Minimum attempts before a rung's rate is trusted at all (default 3). */
  minAttempts: number;
  /** Stats older than this are ignored, so a changed site re-earns its rung (default 30d). */
  decayMs: number;
}

export const DEFAULT_START_RUNG_CONFIG: StartRungConfig = {
  successThreshold: 0.6,
  minAttempts: 3,
  decayMs: 30 * 24 * 60 * 60 * 1000,
};

/**
 * The CHEAPEST rung whose recent success-rate clears the threshold (F3) — NOT
 * the last-succeeded rung. Stale stats (older than decayMs) are ignored so a
 * changed site re-earns its rung from cheaper up. Demotion is emergent: repeated
 * REAL failures drop a rung's rate below the threshold, so it stops qualifying
 * and a costlier rung becomes the start. Returns null when nothing qualifies, so
 * the caller falls back to the cold-start heuristic.
 */
export function pickStartRung(
  stats: TierStats[],
  nowMs: number,
  cfg: StartRungConfig = DEFAULT_START_RUNG_CONFIG,
): number | null {
  let best: number | null = null;
  for (const s of stats) {
    if (nowMs - s.lastOutcomeMs > cfg.decayMs) continue; // stale → ignore
    if (s.attemptCount < cfg.minAttempts) continue; // not enough evidence
    if (s.successCount / s.attemptCount < cfg.successThreshold) continue; // below the bar
    if (best === null || s.tier < best) best = s.tier; // cheapest qualifying
  }
  return best;
}

/** Context the cold-start heuristic uses when memory has nothing to go on. */
export interface ColdStartCtx {
  /** A per-domain specialist (e.g. LinkedIn → Apify) handles this URL. */
  hasSpecialist?: boolean;
  /** A learned registry extraction tool already exists for this domain. */
  hasRegistryTool?: boolean;
}

/**
 * Cold-start rung when capability memory is empty: a specialist short-circuits to
 * rung 6, a learned tool to rung 2, otherwise start at the cheapest rung 0.
 */
export function coldStartRung(ctx: ColdStartCtx): number {
  if (ctx.hasSpecialist) return 6;
  if (ctx.hasRegistryTool) return 2;
  return 0;
}

/** The classified result of one rung attempt, fed to CapabilityMemory.record. */
export type CapabilityOutcome =
  | { kind: "success"; costUsd: number }
  /** A REAL capability failure (intent not satisfied / hard block). */
  | { kind: "failure"; costUsd: number }
  /** A transient error (5xx / timeout / network). NEVER recorded (F3 flake rule). */
  | { kind: "flake" };

// ---------------------------------------------------------------------------
// Postgres-backed store
// ---------------------------------------------------------------------------

export class CapabilityMemory {
  private _db: Db | undefined;

  /**
   * @param db Service-role drizzle client (BYPASSRLS). Omitted → lazy getDb() on
   *   first call, so `new CapabilityMemory()` needs no DATABASE_URL until queried.
   *   Tests inject a client bound to an ephemeral Postgres, exactly like Registry.
   */
  constructor(db?: Db) {
    this._db = db;
  }

  private get db(): Db {
    if (!this._db) this._db = getDb();
    return this._db;
  }

  /**
   * Record one rung outcome. A `flake` is a NO-OP (F3: a transient error must not
   * demote a good rung). success/failure both bump attemptCount + totalCostUsd;
   * only success bumps successCount and lastSuccessAt.
   */
  async record(
    tenantId: string,
    domain: string,
    pageType: string,
    tier: number,
    outcome: CapabilityOutcome,
    opts?: { now?: () => Date },
  ): Promise<void> {
    if (outcome.kind === "flake") return; // transient — never touches the stats
    const now = (opts?.now ?? (() => new Date()))();
    const success = outcome.kind === "success";
    const costUsd = outcome.costUsd;
    await this.db
      .insert(capabilityMemory)
      .values({
        tenantId,
        domain,
        pageType,
        tier,
        successCount: success ? 1 : 0,
        attemptCount: 1,
        totalCostUsd: costUsd,
        lastOutcomeAt: now,
        lastSuccessAt: success ? now : null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          capabilityMemory.tenantId,
          capabilityMemory.domain,
          capabilityMemory.pageType,
          capabilityMemory.tier,
        ],
        set: {
          successCount: sql`${capabilityMemory.successCount} + ${success ? 1 : 0}`,
          attemptCount: sql`${capabilityMemory.attemptCount} + 1`,
          totalCostUsd: sql`${capabilityMemory.totalCostUsd} + ${costUsd}`,
          lastOutcomeAt: now,
          // Keep the prior lastSuccessAt on a failure (references the existing row).
          lastSuccessAt: success ? now : sql`${capabilityMemory.lastSuccessAt}`,
          updatedAt: now,
        },
      });
  }

  /** All per-rung stats for one (tenant, domain, pageType). */
  async getStats(tenantId: string, domain: string, pageType: string): Promise<TierStats[]> {
    const rows = await this.db
      .select()
      .from(capabilityMemory)
      .where(
        and(
          eq(capabilityMemory.tenantId, tenantId),
          eq(capabilityMemory.domain, domain),
          eq(capabilityMemory.pageType, pageType),
        ),
      );
    return rows.map((r) => ({
      tier: r.tier,
      successCount: r.successCount,
      attemptCount: r.attemptCount,
      totalCostUsd: r.totalCostUsd,
      lastOutcomeMs: r.lastOutcomeAt.getTime(),
      lastSuccessMs: r.lastSuccessAt ? r.lastSuccessAt.getTime() : null,
    }));
  }

  /**
   * The rung to START the ladder on for this (domain, pageType): the cheapest
   * remembered rung above the success threshold (pickStartRung), else the
   * cold-start heuristic. Reads memory, so it is per-tenant isolated.
   */
  async startRung(
    tenantId: string,
    domain: string,
    pageType: string,
    coldCtx: ColdStartCtx,
    opts?: { now?: () => Date; config?: StartRungConfig },
  ): Promise<number> {
    const stats = await this.getStats(tenantId, domain, pageType);
    const nowMs = (opts?.now ?? (() => new Date()))().getTime();
    return pickStartRung(stats, nowMs, opts?.config) ?? coldStartRung(coldCtx);
  }
}
