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
 *   - CapabilityMemory: the Postgres-backed store (mirrors Registry — every
 *     method runs through `inTenant` (RLS-bound app role, FORCE RLS) unless a
 *     client is injected; tenantId-first, explicit tenant filter as well).
 *
 * Learning loop (Phase 2): rows are keyed by host + PATH TEMPLATE (pageType =
 * `/p/:id`) and a rung's row can carry the LEARNED ARTIFACT it runs (replay
 * template on tier 1, generated extractor on tier 2) with its last verification;
 * a failed verification demotes the artifact. InMemoryCapabilityMemory is the
 * same contract without a database.
 *
 * Net-new table (finding F3): the registry stored only extraction templates, so
 * capability memory has its own home, with tenant_id from day one so one
 * tenant's routing never leaks into another's. Wired into acquire() when the MCP
 * tools adopt the router (T5); ships standalone.
 */

import { and, eq, isNotNull, sql } from "@hypercrawl/db/orm";
import { capabilityMemory, type Db } from "@hypercrawl/db";
import { inTenant } from "./tenant-db.js";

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
// Learned artifacts (learning loop) — pure logic
// ---------------------------------------------------------------------------

/**
 * A learned artifact for one (tenant, host, path template): a replay template
 * (`api`, run by the waterfall rung, tier 1) or a generated extractor
 * (`extractor`, run by the learned-extract rung, tier 2). Memory is keyed by the
 * PATH TEMPLATE (`/p/:id`), so what one page taught serves its siblings.
 */
export interface LearnedArtifact {
  /**
   * `api` replay (tier 1), generated `extractor` (tier 2), or a read `recipe`
   * (Phase 7 read scripts): run before the ladder, stored on tier 0, which no
   * ladder rung uses, so its row never mixes with a rung's stats.
   */
  kind: "api" | "extractor" | "recipe";
  /** Ladder tier that runs this artifact (recipe → 0, api → 1, extractor → 2). */
  tier: number;
  /** api: a parameterized CapturedRequest; extractor: a ToolDef. Opaque here. */
  payload: unknown;
  /**
   * Set when the artifact could not be generalized to the template (e.g. a replay
   * whose request does not carry the page's id): it is only valid on this path.
   */
  exactPath?: string;
  /** The rung/via whose win taught this artifact (e.g. "agent"). */
  learnedFrom?: string;
  /**
   * Record-identity relations learned with the artifact (core `IdentityRelation[]`,
   * opaque here): which record fields agreed with the page's own identifiers. Every
   * reuse re-checks them so a well-shaped record for a different entity is caught
   * without a needle. Absent on artifacts learned before Phase 3.
   */
  identity?: unknown[];
  /** Epoch ms when learned. */
  learnedAt: number;
  /** Epoch ms of the last re-verification on a live page, or null. */
  lastVerifiedAt: number | null;
  /** Verdict of the last verification (null = only the learn-time check so far). */
  lastVerifyOk: boolean | null;
  /** Consecutive failed verifications. */
  failures: number;
  /** A demoted artifact is never used again; the ladder re-learns from the next win. */
  demoted: boolean;
}

/** Everything capability memory knows about one host + path template. */
export interface CapabilityEntry {
  stats: TierStats[];
  artifacts: LearnedArtifact[];
  /** The tier of the most recent success, or null. */
  wonTier: number | null;
}

/** The tier whose last success is the most recent (the rung that won last). */
export function lastWonTier(stats: TierStats[]): number | null {
  let best: TierStats | null = null;
  for (const s of stats) {
    if (s.lastSuccessMs === null) continue;
    if (best === null || s.lastSuccessMs > (best.lastSuccessMs ?? 0)) best = s;
  }
  return best ? best.tier : null;
}

/**
 * The artifacts a run on `path` may use: not demoted, not pinned to another
 * exact path, and verified (or learned) within the decay window.
 */
export function usableArtifacts(
  artifacts: LearnedArtifact[],
  path: string,
  nowMs: number,
  cfg: Pick<StartRungConfig, "decayMs"> = DEFAULT_START_RUNG_CONFIG,
): LearnedArtifact[] {
  return artifacts.filter((a) => {
    if (a.demoted) return false;
    if (a.exactPath !== undefined && a.exactPath !== path) return false;
    const seen = a.lastVerifiedAt ?? a.learnedAt;
    return nowMs - seen <= cfg.decayMs;
  });
}

/**
 * Consecutive misses (failed verification or a structure `regenerate`) after
 * which a read recipe is demoted and relearned. A recipe never answers without
 * full verification on every visit, so one miss on an odd page of its template
 * (a category page under a product template) must not throw away a recipe that
 * keeps answering its siblings: that made recipes thrash between page kinds.
 */
export const RECIPE_MISS_LIMIT = 2;

/**
 * Apply one verification verdict. Success refreshes it; a single failure (the
 * artifact errored, returned nothing, or returned data the intent-aware check
 * rejected) DEMOTES it — a stale artifact must never answer again on its own.
 * Read recipes are demoted after RECIPE_MISS_LIMIT consecutive failures instead.
 */
export function applyVerification(a: LearnedArtifact, ok: boolean, nowMs: number): LearnedArtifact {
  if (ok) return { ...a, lastVerifiedAt: nowMs, lastVerifyOk: true, failures: 0, demoted: false };
  const failures = a.failures + 1;
  const demoted = a.kind === "recipe" ? failures >= RECIPE_MISS_LIMIT : true;
  return { ...a, lastVerifiedAt: nowMs, lastVerifyOk: false, failures, demoted };
}

/** Build a fresh artifact record (verified at learn time against its own page). */
export function newArtifact(
  kind: LearnedArtifact["kind"],
  payload: unknown,
  nowMs: number,
  opts: { exactPath?: string; learnedFrom?: string; identity?: unknown[] } = {},
): LearnedArtifact {
  return {
    kind,
    tier: kind === "recipe" ? 0 : kind === "api" ? 1 : 2,
    payload,
    ...(opts.exactPath !== undefined ? { exactPath: opts.exactPath } : {}),
    ...(opts.learnedFrom !== undefined ? { learnedFrom: opts.learnedFrom } : {}),
    ...(opts.identity !== undefined && opts.identity.length > 0 ? { identity: opts.identity } : {}),
    learnedAt: nowMs,
    lastVerifiedAt: nowMs,
    lastVerifyOk: true,
    failures: 0,
    demoted: false,
  };
}

/** The artifact half of capability memory (both stores implement it). */
export interface LearningMemory {
  getArtifacts(tenantId: string, domain: string, pathTemplate: string): Promise<LearnedArtifact[]>;
  /** Store (replace) the artifact of its kind for this host + template. */
  putArtifact(tenantId: string, domain: string, pathTemplate: string, artifact: LearnedArtifact): Promise<void>;
  /** Record a verification verdict for the artifact of `kind` (failure demotes it). */
  verifyArtifact(
    tenantId: string,
    domain: string,
    pathTemplate: string,
    kind: LearnedArtifact["kind"],
    ok: boolean,
    opts?: { now?: () => Date },
  ): Promise<void>;
  /** The path templates this tenant has any memory for on `domain` (sibling evidence for templating). */
  pageTypes?(tenantId: string, domain: string): Promise<string[]>;
}

function parseArtifact(v: unknown): LearnedArtifact | null {
  if (v === null || typeof v !== "object") return null;
  const a = v as Partial<LearnedArtifact>;
  if ((a.kind !== "api" && a.kind !== "extractor" && a.kind !== "recipe") || typeof a.tier !== "number") return null;
  return {
    kind: a.kind,
    tier: a.tier,
    payload: a.payload,
    ...(typeof a.exactPath === "string" ? { exactPath: a.exactPath } : {}),
    ...(typeof a.learnedFrom === "string" ? { learnedFrom: a.learnedFrom } : {}),
    ...(Array.isArray(a.identity) && a.identity.length > 0 ? { identity: a.identity } : {}),
    learnedAt: typeof a.learnedAt === "number" ? a.learnedAt : 0,
    lastVerifiedAt: typeof a.lastVerifiedAt === "number" ? a.lastVerifiedAt : null,
    lastVerifyOk: typeof a.lastVerifyOk === "boolean" ? a.lastVerifyOk : null,
    failures: typeof a.failures === "number" ? a.failures : 0,
    demoted: a.demoted === true,
  };
}

// ---------------------------------------------------------------------------
// In-memory store (no DATABASE_URL: local runs, tests, the bench)
// ---------------------------------------------------------------------------

/**
 * Process-local capability memory with the same contract as the Postgres store:
 * per-tier outcome stats (flakes ignored) plus learned artifacts, keyed by
 * (tenant, domain, pageType/path template). Used when no database is configured,
 * so the learning loop still makes the second run cheaper within a process.
 */
export class InMemoryCapabilityMemory implements LearningMemory {
  private readonly stats = new Map<string, Map<number, TierStats>>();
  private readonly artifacts = new Map<string, Map<LearnedArtifact["kind"], LearnedArtifact>>();

  private key(tenantId: string, domain: string, pageType: string): string {
    return JSON.stringify([tenantId, domain, pageType]);
  }

  async record(
    tenantId: string,
    domain: string,
    pageType: string,
    tier: number,
    outcome: CapabilityOutcome,
    opts?: { now?: () => Date },
  ): Promise<void> {
    if (outcome.kind === "flake") return;
    const nowMs = (opts?.now ?? (() => new Date()))().getTime();
    const k = this.key(tenantId, domain, pageType);
    let byTier = this.stats.get(k);
    if (!byTier) this.stats.set(k, (byTier = new Map()));
    const prev = byTier.get(tier) ?? {
      tier, successCount: 0, attemptCount: 0, totalCostUsd: 0, lastOutcomeMs: nowMs, lastSuccessMs: null,
    };
    const success = outcome.kind === "success";
    byTier.set(tier, {
      tier,
      successCount: prev.successCount + (success ? 1 : 0),
      attemptCount: prev.attemptCount + 1,
      totalCostUsd: prev.totalCostUsd + outcome.costUsd,
      lastOutcomeMs: nowMs,
      lastSuccessMs: success ? nowMs : prev.lastSuccessMs,
    });
  }

  async getStats(tenantId: string, domain: string, pageType: string): Promise<TierStats[]> {
    return [...(this.stats.get(this.key(tenantId, domain, pageType))?.values() ?? [])].map((s) => ({ ...s }));
  }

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

  async getArtifacts(tenantId: string, domain: string, pathTemplate: string): Promise<LearnedArtifact[]> {
    return [...(this.artifacts.get(this.key(tenantId, domain, pathTemplate))?.values() ?? [])].map((a) => ({ ...a }));
  }

  async putArtifact(tenantId: string, domain: string, pathTemplate: string, artifact: LearnedArtifact): Promise<void> {
    const k = this.key(tenantId, domain, pathTemplate);
    let byKind = this.artifacts.get(k);
    if (!byKind) this.artifacts.set(k, (byKind = new Map()));
    byKind.set(artifact.kind, { ...artifact });
  }

  async verifyArtifact(
    tenantId: string,
    domain: string,
    pathTemplate: string,
    kind: LearnedArtifact["kind"],
    ok: boolean,
    opts?: { now?: () => Date },
  ): Promise<void> {
    const byKind = this.artifacts.get(this.key(tenantId, domain, pathTemplate));
    const a = byKind?.get(kind);
    if (!byKind || !a) return;
    byKind.set(kind, applyVerification(a, ok, (opts?.now ?? (() => new Date()))().getTime()));
  }

  async pageTypes(tenantId: string, domain: string): Promise<string[]> {
    const out = new Set<string>();
    for (const k of [...this.stats.keys(), ...this.artifacts.keys()]) {
      const [t, d, p] = JSON.parse(k) as [string, string, string];
      if (t === tenantId && d === domain) out.add(p);
    }
    return [...out];
  }

  async getEntry(tenantId: string, domain: string, pathTemplate: string): Promise<CapabilityEntry> {
    const stats = await this.getStats(tenantId, domain, pathTemplate);
    return { stats, artifacts: await this.getArtifacts(tenantId, domain, pathTemplate), wonTier: lastWonTier(stats) };
  }
}

// ---------------------------------------------------------------------------
// Postgres-backed store
// ---------------------------------------------------------------------------

export class CapabilityMemory implements LearningMemory {
  private _db: Db | undefined;

  /**
   * @param db Optional client used as-is (an enclosing withTenantContext tx, or a
   *   test/maintenance client). When omitted — the production request path — every
   *   method runs inside withTenantContext(tenantId) as the RLS-bound app role
   *   (tenant-db.ts `inTenant`), so FORCE RLS on capability_memory confines it to
   *   that tenant even if a query forgot its tenant filter. Nothing connects until a
   *   method is called, so `new CapabilityMemory()` needs no DATABASE_URL up front.
   */
  constructor(db?: Db) {
    this._db = db;
  }

  private scope<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
    return inTenant(this._db, tenantId, fn);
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
    await this.scope(tenantId, (db) => db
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
      }));
  }

  /** All per-rung stats for one (tenant, domain, pageType). */
  async getStats(tenantId: string, domain: string, pageType: string): Promise<TierStats[]> {
    return this.scope(tenantId, (db) => this.statsIn(db, tenantId, domain, pageType));
  }

  private async statsIn(db: Db, tenantId: string, domain: string, pageType: string): Promise<TierStats[]> {
    const rows = await db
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
  /** Learned artifacts for one (tenant, domain, path template). */
  async getArtifacts(tenantId: string, domain: string, pathTemplate: string): Promise<LearnedArtifact[]> {
    return this.scope(tenantId, (db) => this.artifactsIn(db, tenantId, domain, pathTemplate));
  }

  private async artifactsIn(db: Db, tenantId: string, domain: string, pathTemplate: string): Promise<LearnedArtifact[]> {
    const rows = await db
      .select({ artifact: capabilityMemory.artifact })
      .from(capabilityMemory)
      .where(
        and(
          eq(capabilityMemory.tenantId, tenantId),
          eq(capabilityMemory.domain, domain),
          eq(capabilityMemory.pageType, pathTemplate),
          isNotNull(capabilityMemory.artifact),
        ),
      );
    return rows.map((r) => parseArtifact(r.artifact)).filter((a): a is LearnedArtifact => a !== null);
  }

  /**
   * Store the artifact on its tier's row (creating the row without counting an
   * attempt, so the success-rate stats are untouched).
   */
  async putArtifact(tenantId: string, domain: string, pathTemplate: string, artifact: LearnedArtifact): Promise<void> {
    const now = new Date();
    const verifiedAt = artifact.lastVerifiedAt !== null ? new Date(artifact.lastVerifiedAt) : null;
    await this.scope(tenantId, (db) => db
      .insert(capabilityMemory)
      .values({
        tenantId,
        domain,
        pageType: pathTemplate,
        tier: artifact.tier,
        successCount: 0,
        attemptCount: 0,
        totalCostUsd: 0,
        lastOutcomeAt: now,
        lastSuccessAt: null,
        artifact: artifact as unknown,
        lastVerifiedAt: verifiedAt,
        lastVerifyOk: artifact.lastVerifyOk,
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
        set: { artifact: artifact as unknown, lastVerifiedAt: verifiedAt, lastVerifyOk: artifact.lastVerifyOk, updatedAt: now },
      }));
  }

  /** Record a verification verdict; a failure demotes the artifact. */
  async verifyArtifact(
    tenantId: string,
    domain: string,
    pathTemplate: string,
    kind: LearnedArtifact["kind"],
    ok: boolean,
    opts?: { now?: () => Date },
  ): Promise<void> {
    const now = (opts?.now ?? (() => new Date()))();
    // Read-modify-write in ONE tenant transaction.
    await this.scope(tenantId, async (db) => {
    const current = (await this.artifactsIn(db, tenantId, domain, pathTemplate)).find((a) => a.kind === kind);
    if (!current) return;
    const next = applyVerification(current, ok, now.getTime());
    await db
      .update(capabilityMemory)
      .set({ artifact: next as unknown, lastVerifiedAt: now, lastVerifyOk: ok, updatedAt: now })
      .where(
        and(
          eq(capabilityMemory.tenantId, tenantId),
          eq(capabilityMemory.domain, domain),
          eq(capabilityMemory.pageType, pathTemplate),
          eq(capabilityMemory.tier, current.tier),
        ),
      );
    });
  }

  /** The path templates this tenant has rows for on `domain`. */
  async pageTypes(tenantId: string, domain: string): Promise<string[]> {
    return this.scope(tenantId, async (db) => {
      const rows = await db
        .selectDistinct({ pageType: capabilityMemory.pageType })
        .from(capabilityMemory)
        .where(and(eq(capabilityMemory.tenantId, tenantId), eq(capabilityMemory.domain, domain)))
        .limit(500);
      return rows.map((r) => r.pageType);
    });
  }

  /** Stats, artifacts and last-won tier for one host + path template. */
  async getEntry(tenantId: string, domain: string, pathTemplate: string): Promise<CapabilityEntry> {
    return this.scope(tenantId, async (db) => {
      const stats = await this.statsIn(db, tenantId, domain, pathTemplate);
      return { stats, artifacts: await this.artifactsIn(db, tenantId, domain, pathTemplate), wonTier: lastWonTier(stats) };
    });
  }
}
