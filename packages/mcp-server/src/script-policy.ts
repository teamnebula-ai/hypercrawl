/**
 * The action policy for scripts run through the MCP server (hypercrawl_act
 * action=script). The runtime asks it once, right before a script's irreversible
 * step in a confirm run; a refusal stops the run with policy_blocked and nothing
 * is claimed or performed.
 *
 *  - HYPERCRAWL_SCRIPT_DAILY_CAP: irreversible actions per tenant and script in any
 *    rolling 24 hours (default 20; 0 = no cap).
 *  - HYPERCRAWL_SCRIPT_MIN_GAP_S: seconds between two irreversible actions of one
 *    tenant and script (default 60; 0 = no gap).
 *
 * History: with a database, the receipts table itself (every irreversible step
 * claims a row there first), so restarts and replicas share it; otherwise process memory.
 * Human-like pacing inside a run (the P7.4 behaviour layer) is a separate seam (Pacer).
 *
 * Check and claim are one atomic step (ActionPolicy.admit), so concurrent confirm runs
 * cannot all pass the cap or the gap before any of them has claimed:
 *  - Postgres: a transaction-scoped advisory lock per (tenant, script) is taken, the
 *    history counted and the receipt row inserted in that one transaction; a second
 *    replica waits on the lock and then sees the committed row.
 *  - In memory: the action is reserved synchronously, before any await, and dropped
 *    again if the claim does not succeed (a duplicate key).
 * Only a successful claim counts as an action, so a duplicate run uses no cap slot.
 */
import type { ActionAdmission, ActionPolicy, ActionPolicyContext, ActionPolicyDecision, ClaimRequest, ClaimResult } from "@hypercrawl/scripts";
import { PostgresIdempotencyStore, SCRIPT_RECEIPTS_TABLE } from "@hypercrawl/scripts";
import type { Queryable } from "@hypercrawl/scripts";
import type { TenantQueryRunner } from "./script-receipts.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ScriptPolicyLimits {
  dailyCap: number;
  minGapMs: number;
}

function nonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export function scriptPolicyLimits(env: NodeJS.ProcessEnv = process.env): ScriptPolicyLimits {
  return {
    dailyCap: nonNegativeInt(env.HYPERCRAWL_SCRIPT_DAILY_CAP, 20),
    minGapMs: nonNegativeInt(env.HYPERCRAWL_SCRIPT_MIN_GAP_S, 60) * 1000,
  };
}

/** Actions in the window, and the latest one's time. */
export interface HistorySummary {
  count: number;
  lastAt?: number;
}

/** Past irreversible actions, per tenant (scope) and script. */
export interface ActionHistory {
  /** Actions at or after `sinceMs` (epoch ms), and the latest one's time. */
  recent(scope: string, scriptId: string, sinceMs: number): Promise<HistorySummary>;
  /** An action is about to happen now (the non-atomic beforeIrreversible path). */
  record(scope: string, scriptId: string, atMs: number): Promise<void>;
  /**
   * Atomically per (req.scope, req.scriptId): read the history since `sinceMs`, ask
   * `decide`, and when it allows, claim. Only a successful claim counts as an action.
   */
  reserve(
    req: ClaimRequest,
    sinceMs: number,
    atMs: number,
    decide: (h: HistorySummary) => ActionPolicyDecision,
    claim: () => Promise<ClaimResult>,
  ): Promise<ActionAdmission>;
}

export class InMemoryActionHistory implements ActionHistory {
  private times = new Map<string, number[]>();

  /** The live (pruned) list for a pair; synchronous. */
  private window(scope: string, scriptId: string, sinceMs: number): number[] {
    const k = `${scope}\u0000${scriptId}`;
    const list = (this.times.get(k) ?? []).filter((t) => t >= sinceMs);
    this.times.set(k, list);
    return list;
  }

  private static summary(list: number[]): HistorySummary {
    return list.length ? { count: list.length, lastAt: Math.max(...list) } : { count: 0 };
  }

  async recent(scope: string, scriptId: string, sinceMs: number) {
    return InMemoryActionHistory.summary(this.window(scope, scriptId, sinceMs));
  }

  async record(scope: string, scriptId: string, atMs: number) {
    const k = `${scope}\u0000${scriptId}`;
    this.times.set(k, [...(this.times.get(k) ?? []), atMs]);
  }

  async reserve(
    req: ClaimRequest,
    sinceMs: number,
    atMs: number,
    decide: (h: HistorySummary) => ActionPolicyDecision,
    claim: () => Promise<ClaimResult>,
  ): Promise<ActionAdmission> {
    // Everything up to the claim is synchronous: no other reservation can interleave.
    const list = this.window(req.scope, req.scriptId, sinceMs);
    const decision = decide(InMemoryActionHistory.summary(list));
    if (!decision.allow) return decision;
    list.push(atMs);
    // Another call may have replaced the pair's list since: drop from the current one.
    const drop = () => {
      const current = this.times.get(`${req.scope}\u0000${req.scriptId}`) ?? [];
      const i = current.indexOf(atMs);
      if (i >= 0) current.splice(i, 1);
    };
    let result: ClaimResult;
    try {
      result = await claim();
    } catch (err) {
      drop();
      throw err;
    }
    if (!result.claimed) drop();
    return { allow: true, claim: result };
  }
}

async function countSince(q: Queryable, scope: string, scriptId: string, sinceMs: number): Promise<HistorySummary> {
  const { rows } = await q.query(
    `SELECT count(*)::int AS n, max(created_at) AS last FROM ${SCRIPT_RECEIPTS_TABLE}
     WHERE tenant_id = $1 AND script_id = $2 AND created_at >= $3`,
    [scope, scriptId, new Date(sinceMs).toISOString()],
  );
  const r = rows[0] ?? {};
  const last = r.last === null || r.last === undefined ? undefined : new Date(r.last as string).getTime();
  return { count: Number(r.n ?? 0), ...(last === undefined ? {} : { lastAt: last }) };
}

/**
 * History read from hypercrawl.script_action_receipts. `reserve` claims the receipt
 * row in its own locked transaction (the receipts table is the history), so pair it
 * only with the receipts store over the same database (tenantReceiptStore).
 */
export function pgActionHistory(run: TenantQueryRunner): ActionHistory {
  return {
    recent: (scope, scriptId, sinceMs) => run(scope, (q) => countSince(q, scope, scriptId, sinceMs)),
    record: async () => {},
    reserve: (req, sinceMs, _atMs, decide) =>
      run(req.scope, async (q): Promise<ActionAdmission> => {
        // Held until this transaction commits, so a concurrent reservation for the same
        // tenant and script counts after this one's receipt row is visible.
        await q.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [req.scope, `script-policy:${req.scriptId}`]);
        const decision = decide(await countSince(q, req.scope, req.scriptId, sinceMs));
        if (!decision.allow) return decision;
        return { allow: true, claim: await new PostgresIdempotencyStore(q).claim(req) };
      }),
  };
}

export function scriptActionPolicy(opts: { env?: NodeJS.ProcessEnv; history: ActionHistory; now?: () => number }): ActionPolicy {
  const now = opts.now ?? Date.now;
  const decide = (ctx: ActionPolicyContext, t: number, { count, lastAt }: HistorySummary): ActionPolicyDecision => {
    const { dailyCap, minGapMs } = scriptPolicyLimits(opts.env ?? process.env);
    if (dailyCap > 0 && count >= dailyCap)
      return { allow: false, reason: `${ctx.scriptId} already acted ${count} time(s) in the last 24 hours (HYPERCRAWL_SCRIPT_DAILY_CAP=${dailyCap})` };
    if (minGapMs > 0 && lastAt !== undefined && t - lastAt < minGapMs) {
      const wait = Math.ceil((minGapMs - (t - lastAt)) / 1000);
      return { allow: false, reason: `${ctx.scriptId} acted ${Math.round((t - lastAt) / 1000)} s ago; wait ${wait} s (HYPERCRAWL_SCRIPT_MIN_GAP_S=${minGapMs / 1000})` };
    }
    return { allow: true };
  };
  return {
    /** Non-atomic check-and-record, for callers without an idempotency store. */
    async beforeIrreversible(ctx: ActionPolicyContext) {
      const t = now();
      const decision = decide(ctx, t, await opts.history.recent(ctx.scope, ctx.scriptId, t - DAY_MS));
      if (decision.allow) await opts.history.record(ctx.scope, ctx.scriptId, t);
      return decision;
    },
    async admit(ctx: ActionPolicyContext, req: ClaimRequest, claim: () => Promise<ClaimResult>) {
      const t = now();
      return opts.history.reserve(req, t - DAY_MS, t, (h) => decide(ctx, t, h), claim);
    },
  };
}
