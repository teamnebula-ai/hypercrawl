/**
 * Schedule store — cron → run. A schedule holds a cron expression in a stored
 * timezone plus the run kind/input to enqueue when it fires. `next_run_at` is
 * the precomputed instant the scheduler tick compares against; `advance()`
 * re-arms it from the cron after a fire. Tenant-facing calls inject the RLS app
 * transaction. Scheduler scans omit it and use the service client.
 */

import { and, asc, eq, lte, sql } from "drizzle-orm";
import { getDb, schedules, type Db, type ScheduleRow } from "@hypercrawl/db";
import { nextRun } from "./cron.js";

export interface CreateScheduleInput {
  cron: string;
  timezone?: string;
  runKind: string;
  runInput?: Record<string, unknown>;
  enabled?: boolean;
}

export class ScheduleStore {
  private _db: Db | undefined;

  constructor(db?: Db) {
    this._db = db;
  }

  private get db(): Db {
    if (!this._db) this._db = getDb();
    return this._db;
  }

  /**
   * Create a schedule, validating the cron and computing the first `next_run_at`
   * strictly after `now`.
   */
  async create(
    tenantId: string,
    input: CreateScheduleInput,
    now: Date = new Date()
  ): Promise<ScheduleRow> {
    const timezone = input.timezone ?? "UTC";
    // nextRun throws on an invalid cron — surface it before we insert.
    const next = nextRun(input.cron, timezone, now);
    const [row] = await this.db
      .insert(schedules)
      .values({
        tenantId,
        cron: input.cron,
        timezone,
        runKind: input.runKind,
        runInput: input.runInput ?? {},
        enabled: input.enabled ?? true,
        nextRunAt: next,
      })
      .returning();
    return row!;
  }

  /**
   * Enabled schedules due at `now` (next_run_at <= now), across all tenants —
   * this is the scheduler tick's claim scan (service role).
   */
  async due(now: Date): Promise<ScheduleRow[]> {
    return this.db
      .select()
      .from(schedules)
      .where(and(eq(schedules.enabled, true), lte(schedules.nextRunAt, now)))
      .orderBy(asc(schedules.nextRunAt));
  }

  /** Record a fire at `firedAt` and re-arm next_run_at from the cron. */
  async advance(scheduleId: string, firedAt: Date): Promise<void> {
    const rows = await this.db
      .select({ cron: schedules.cron, timezone: schedules.timezone })
      .from(schedules)
      .where(eq(schedules.id, scheduleId))
      .limit(1);
    const row = rows[0];
    if (!row) return;
    const next = nextRun(row.cron, row.timezone, firedAt);
    await this.db
      .update(schedules)
      .set({ lastRunAt: firedAt, nextRunAt: next })
      .where(eq(schedules.id, scheduleId));
  }

  /** A single schedule scoped to its tenant, or null. */
  async get(tenantId: string, scheduleId: string): Promise<ScheduleRow | null> {
    const rows = await this.db
      .select()
      .from(schedules)
      .where(and(eq(schedules.tenantId, tenantId), eq(schedules.id, scheduleId)))
      .limit(1);
    return rows[0] ?? null;
  }

  /** The tenant's schedules, newest first. */
  async list(tenantId: string): Promise<ScheduleRow[]> {
    return this.db
      .select()
      .from(schedules)
      .where(eq(schedules.tenantId, tenantId))
      .orderBy(sql`${schedules.createdAt} DESC`);
  }

  /** Enable or disable a schedule (tenant-scoped). */
  async setEnabled(tenantId: string, scheduleId: string, enabled: boolean): Promise<void> {
    await this.db
      .update(schedules)
      .set({ enabled })
      .where(and(eq(schedules.tenantId, tenantId), eq(schedules.id, scheduleId)));
  }
}
