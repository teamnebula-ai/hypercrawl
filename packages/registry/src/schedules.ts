/** Tenant-scoped cron schedules. Background firing follows in the next slice. */
import { and, desc, eq, getTableColumns, isNull } from "drizzle-orm";
import { getDb, schedules, tenants, type Db, type ScheduleRow } from "@hypercrawl/db";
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
    if (input.enabled !== undefined && typeof input.enabled !== "boolean")
      throw new Error("schedule enabled must be a boolean");
    if (input.runInput !== undefined && (input.runInput === null || typeof input.runInput !== "object" || Array.isArray(input.runInput)))
      throw new Error("schedule runInput must be an object");
    const timezone = input.timezone ?? "UTC";
    const next = nextRun(input.cron, timezone, now);
    if (typeof input.runKind !== "string" || input.runKind.trim().length === 0)
      throw new Error("schedule runKind must be a non-empty string");
    return this.db.transaction(async (tx) => {
      await this.activeTenant(tx as unknown as Db, tenantId);
      const [row] = await tx.insert(schedules).values({ tenantId, cron: input.cron,
        timezone, runKind: input.runKind, runInput: input.runInput ?? {},
        enabled: input.enabled ?? true, nextRunAt: next }).returning();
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

  /** Lock the scoped schedule before reading its cron and rearming it. */
  async advance(tenantId: string, scheduleId: string, firedAt: Date): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.activeTenant(tx as unknown as Db, tenantId);
      const [row] = await tx.select({ cron: schedules.cron, timezone: schedules.timezone }).from(schedules)
        .where(and(eq(schedules.tenantId, tenantId), eq(schedules.id, scheduleId)))
        .for("update");
      if (!row) return;
      await tx.update(schedules).set({ lastRunAt: firedAt,
        nextRunAt: nextRun(row.cron, row.timezone, firedAt) })
        .where(and(eq(schedules.tenantId, tenantId), eq(schedules.id, scheduleId)));
    });
  }
}
