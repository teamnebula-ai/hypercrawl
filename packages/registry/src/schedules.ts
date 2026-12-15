/** Tenant-scoped cron schedules with atomic background firing. */
import { and, asc, desc, eq, getTableColumns, isNull, lte, sql } from "@hypercrawl/db/orm";
import { getDb, runs, schedules, tenants, type Db, type ScheduleRow } from "@hypercrawl/db";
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
  constructor(db?: Db) { this._db = db; }
  private get db(): Db { return this._db ??= getDb(); }

  private async activeTenant(db: Db, tenantId: string): Promise<void> {
    if (typeof tenantId !== "string" || tenantId.trim().length === 0)
      throw new Error("schedule tenant must be a non-empty string");
    const [tenant] = await db.select({ id: tenants.id }).from(tenants)
      .where(and(eq(tenants.id, tenantId), isNull(tenants.deletedAt))).for("share");
    if (!tenant) throw new Error("schedule tenant is unavailable");
  }

  /** Validate the cron before storing its first occurrence strictly after now. */
  async create(tenantId: string, input: CreateScheduleInput, now = new Date()): Promise<ScheduleRow> {
    if (input === null || typeof input !== "object" || Array.isArray(input))
      throw new Error("schedule input must be an object");
    const { cron, timezone = "UTC", runKind, enabled = true, runInput = {} } = input;
    if (typeof enabled !== "boolean")
      throw new Error("schedule enabled must be a boolean");
    if (runInput === null || typeof runInput !== "object" || Array.isArray(runInput))
      throw new Error("schedule runInput must be an object");
    const payload = JSON.stringify(runInput);
    if (payload === undefined || JSON.parse(payload) === null || typeof JSON.parse(payload) !== "object" || Array.isArray(JSON.parse(payload)))
      throw new Error("schedule runInput must serialize to an object");
    const next = nextRun(cron, timezone, now);
    if (typeof runKind !== "string" || runKind.trim().length === 0)
      throw new Error("schedule runKind must be a non-empty string");
    return this.db.transaction(async (tx) => {
      await this.activeTenant(tx as unknown as Db, tenantId);
      const [row] = await tx.insert(schedules).values({ tenantId, cron,
        timezone, runKind, runInput: sql`${payload}::jsonb`,
        enabled, nextRunAt: next }).returning();
      return row!;
    });
  }

  /** Reads remain scoped even when injected with a worker's service client. */
  async get(tenantId: string, scheduleId: string): Promise<ScheduleRow | null> {
    const [row] = await this.db.select(getTableColumns(schedules)).from(schedules)
      .innerJoin(tenants, eq(tenants.id, schedules.tenantId))
      .where(and(eq(schedules.tenantId, tenantId), eq(schedules.id, scheduleId), isNull(tenants.deletedAt)))
      .limit(1);
    return row ?? null;
  }

  async list(tenantId: string, limit = 100): Promise<ScheduleRow[]> {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new Error("schedule limit must be a positive integer");
    return this.db.select(getTableColumns(schedules)).from(schedules)
      .innerJoin(tenants, eq(tenants.id, schedules.tenantId))
      .where(and(eq(schedules.tenantId, tenantId), isNull(tenants.deletedAt)))
      .orderBy(desc(schedules.createdAt), desc(schedules.id)).limit(limit);
  }

  async setEnabled(tenantId: string, scheduleId: string, enabled: boolean): Promise<void> {
    if (typeof enabled !== "boolean") throw new Error("schedule enabled must be a boolean");
    await this.db.transaction(async (tx) => {
      await this.activeTenant(tx as unknown as Db, tenantId);
      await tx.update(schedules).set({ enabled })
        .where(and(eq(schedules.tenantId, tenantId), eq(schedules.id, scheduleId)));
    });
  }

  /** Delete one of the tenant's schedules. Returns rows removed: 0 when no such schedule exists for this tenant. */
  async delete(tenantId: string, scheduleId: string): Promise<number> {
    return this.db.transaction(async (tx) => {
      await this.activeTenant(tx as unknown as Db, tenantId);
      const rows = await tx.delete(schedules)
        .where(and(eq(schedules.tenantId, tenantId), eq(schedules.id, scheduleId)))
        .returning({ id: schedules.id });
      return rows.length;
    });
  }

  private clock(now?: Date) {
    if (now === undefined) return sql`clock_timestamp()`;
    if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
      throw new Error("schedule clock must be a valid date");
    return sql`${now.toISOString()}::timestamptz`;
  }

  private limit(limit: number): void {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2_147_483_647)
      throw new Error("schedule firing limit must be a supported positive integer");
  }

  /** Diagnostic scan; firing uses a separate locked transaction. */
  async due(now?: Date, limit = 100): Promise<ScheduleRow[]> {
    this.limit(limit);
    return this.db.select(getTableColumns(schedules)).from(schedules)
      .innerJoin(tenants, eq(tenants.id, schedules.tenantId))
      .where(and(isNull(tenants.deletedAt), eq(schedules.enabled, true), lte(schedules.nextRunAt, this.clock(now))))
      .orderBy(asc(schedules.nextRunAt), asc(schedules.id)).limit(limit);
  }

  /** Tenant SHARE precedes schedule UPDATE; peer schedulers skip locked rows. */
  async fireDue(now?: Date, limit = 100): Promise<number> {
    this.limit(limit);
    const clock = this.clock(now);
    const instant = now === undefined ? undefined : new Date(now.getTime());
    return this.db.transaction(async (tx) => {
      const selected = await tx.execute<{ id: string; tenant_id: string }>(sql`
        SELECT s.id, s.tenant_id FROM hypercrawl.tenants t
        JOIN hypercrawl.schedules s ON s.tenant_id=t.id
        WHERE t.deleted_at IS NULL AND s.enabled AND s.next_run_at <= ${clock}
        ORDER BY s.next_run_at, s.id LIMIT ${limit}
        FOR SHARE OF t SKIP LOCKED FOR UPDATE OF s SKIP LOCKED`);
      for (const ref of selected.rows) {
        const scope = and(eq(schedules.tenantId, ref.tenant_id), eq(schedules.id, ref.id));
        const [row] = await tx.select().from(schedules).where(scope);
        if (!row) throw new Error("locked schedule disappeared");
        const firedAt = instant ?? new Date((await tx.execute<{ at: string }>(sql`SELECT clock_timestamp()::text AS at`)).rows[0]!.at);
        const next = nextRun(row.cron, row.timezone, firedAt);
        await tx.insert(runs).values({ tenantId: ref.tenant_id, kind: row.runKind, input: row.runInput });
        await tx.update(schedules).set({ lastRunAt: firedAt, nextRunAt: next }).where(scope);
      }
      return selected.rows.length;
    });
  }

  /** Lock the scoped schedule before reading its cron and rearming it. */
  async advance(tenantId: string, scheduleId: string, firedAt: Date): Promise<void> {
    const milliseconds = firedAt instanceof Date ? firedAt.getTime() : NaN;
    if (!Number.isFinite(milliseconds)) throw new Error("schedule rearm clock must be a valid date");
    const instant = new Date(milliseconds);
    await this.db.transaction(async (tx) => {
      await this.activeTenant(tx as unknown as Db, tenantId);
      const [row] = await tx.select({ cron: schedules.cron, timezone: schedules.timezone }).from(schedules)
        .where(and(eq(schedules.tenantId, tenantId), eq(schedules.id, scheduleId)))
        .for("update");
      if (!row) return;
      await tx.update(schedules).set({ lastRunAt: instant,
        nextRunAt: nextRun(row.cron, row.timezone, instant) })
        .where(and(eq(schedules.tenantId, tenantId), eq(schedules.id, scheduleId)));
    });
  }
}
