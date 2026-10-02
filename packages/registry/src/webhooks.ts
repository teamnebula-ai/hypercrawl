/** Tenant-scoped subscriptions and leased deliveries; acknowledgments follow. */
import { randomUUID } from "node:crypto";
import { and, desc, eq, getTableColumns, isNull, sql, type SQL } from "drizzle-orm";
import { getDb, runs, tenants, webhooks, webhookDeliveries, type Db, type WebhookRow, type WebhookDeliveryRow } from "@hypercrawl/db";
import { validateWebhookUrl, type ValidatedWebhookUrl } from "./webhook-url-guard.js";

export type WebhookEvent = "run.succeeded" | "run.failed";
export type PublicWebhook = Omit<WebhookRow, "secret">;
export interface CreateWebhookInput {
  event: WebhookEvent;
  url: string;
  secret: string;
  enabled?: boolean;
}

export interface PendingDelivery {
  id: string;
  tenantId: string;
  webhookId: string;
  runId: string | null;
  attempt: number;
  claimToken: string;
  event: string;
  url: string;
  secret: string;
}

const publicColumns = {
  id: webhooks.id, tenantId: webhooks.tenantId, event: webhooks.event,
  url: webhooks.url, enabled: webhooks.enabled, createdAt: webhooks.createdAt,
};

function validateTenant(tenantId: string): void {
  if (typeof tenantId !== "string" || tenantId.trim().length === 0)
    throw new Error("Webhook tenant must be a non-empty string");
}

function validateDeliveryId(value: string): void {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
    throw new Error("Invalid delivery identifier");
}

/** Snapshot injected clocks; production time comes from PostgreSQL after waits. */
function deliveryClock(now?: Date): SQL {
  if (now === undefined) return sql`clock_timestamp()`;
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error("Invalid delivery clock");
  return sql`${now.toISOString()}::timestamptz`;
}

export class WebhookStore {
  constructor(private _db?: Db) {}
  private get db(): Db { return this._db ??= getDb(); }

  private async lockLiveTenant(db: Db, tenantId: string): Promise<void> {
    const [tenant] = await db.select({ id: tenants.id }).from(tenants)
      .where(and(eq(tenants.id, tenantId), isNull(tenants.deletedAt))).for("share");
    if (!tenant) throw new Error("Webhook tenant is unavailable");
  }

  /** Capture validated fields before DNS or database waits. */
  async create(tenantId: string, input: CreateWebhookInput): Promise<PublicWebhook> {
    validateTenant(tenantId);
    if (input === null || typeof input !== "object" || Array.isArray(input))
      throw new Error("Webhook input must be an object");
    const { event, url: rawUrl, secret, enabled = true } = input;
    if (event !== "run.succeeded" && event !== "run.failed")
      throw new Error("Unsupported webhook event");
    if (typeof rawUrl !== "string" || rawUrl.trim().length === 0)
      throw new Error("Webhook URL must be a non-empty string");
    if (typeof secret !== "string" || secret.trim().length === 0)
      throw new Error("Webhook secret must be a non-empty string");
    if (typeof enabled !== "boolean") throw new Error("Webhook enabled must be a boolean");
    const url = await validateWebhookUrl(rawUrl);
    return this.db.transaction(async (tx) => {
      await this.lockLiveTenant(tx as unknown as Db, tenantId);
      try {
        const [row] = await tx.insert(webhooks).values({ tenantId, event, url, secret, enabled })
          .returning(publicColumns);
        return row!;
      } catch {
        // ORM insert errors include bound values, including the signing secret.
        throw new Error("Webhook subscription could not be stored");
      }
    });
  }

  /** Revalidate public branded values because runtime callers can forge a cast. */
  async createValidated(
    tenantId: string,
    input: Omit<CreateWebhookInput, "url"> & { url: ValidatedWebhookUrl },
  ): Promise<PublicWebhook> {
    return this.create(tenantId, input);
  }

  /** Worker subscriptions include the signing secret and remain tenant-scoped. */
  async forEvent(tenantId: string, event: string): Promise<WebhookRow[]> {
    validateTenant(tenantId);
    return this.db.select(getTableColumns(webhooks)).from(webhooks)
      .innerJoin(tenants, eq(tenants.id, webhooks.tenantId))
      .where(and(eq(webhooks.tenantId, tenantId), eq(webhooks.event, event),
        eq(webhooks.enabled, true), isNull(tenants.deletedAt)));
  }

  /** Public subscription listing hides secrets and deleted tenants. */
  async list(tenantId: string, limit = 100): Promise<PublicWebhook[]> {
    validateTenant(tenantId);
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new Error("Webhook limit must be a positive integer");
    return this.db.select(publicColumns).from(webhooks)
      .innerJoin(tenants, eq(tenants.id, webhooks.tenantId))
      .where(and(eq(webhooks.tenantId, tenantId), isNull(tenants.deletedAt)))
      .orderBy(desc(webhooks.createdAt), desc(webhooks.id)).limit(limit);
  }

  /** Nullable run association preserves generic manual admission. */
  async enqueue(
    tenantId: string, input: { webhookId: string; runId: string | null }, now?: Date,
  ): Promise<WebhookDeliveryRow> {
    validateTenant(tenantId);
    if (input === null || typeof input !== "object" || Array.isArray(input))
      throw new Error("Delivery input must be an object");
    const { webhookId, runId } = input;
    validateDeliveryId(webhookId);
    if (runId !== null) validateDeliveryId(runId);
    const clock = deliveryClock(now);
    return this.db.transaction(async (tx) => {
      await this.lockLiveTenant(tx as unknown as Db, tenantId);
      // Match run publication: tenant → optional run → webhook → delivery.
      if (runId !== null) {
        const [run] = await tx.select({ id: runs.id }).from(runs)
          .where(and(eq(runs.tenantId, tenantId), eq(runs.id, runId))).for("share");
        if (!run) throw new Error("Delivery run is unavailable");
      }
      const [hook] = await tx.select({ id: webhooks.id }).from(webhooks)
        .where(and(eq(webhooks.tenantId, tenantId), eq(webhooks.id, webhookId))).for("share");
      if (!hook) throw new Error("Delivery webhook is unavailable");
      const [row] = await tx.insert(webhookDeliveries)
        .values({ tenantId, webhookId, runId, status: "pending", attempt: 0, nextAttemptAt: clock })
        .onConflictDoNothing({ target: [webhookDeliveries.webhookId, webhookDeliveries.runId] }).returning();
      if (row) return row;
      if (runId !== null) {
        const [existing] = await tx.select().from(webhookDeliveries).where(and(
          eq(webhookDeliveries.tenantId, tenantId), eq(webhookDeliveries.webhookId, webhookId), eq(webhookDeliveries.runId, runId)));
        if (existing) return existing;
      }
      throw new Error("Delivery could not be queued");
    });
  }

  async getDelivery(tenantId: string, deliveryId: string): Promise<WebhookDeliveryRow | null> {
    validateTenant(tenantId);
    validateDeliveryId(deliveryId);
    const [row] = await this.db.select(getTableColumns(webhookDeliveries)).from(webhookDeliveries)
      .innerJoin(tenants, eq(tenants.id, webhookDeliveries.tenantId))
      .where(and(eq(webhookDeliveries.tenantId, tenantId), eq(webhookDeliveries.id, deliveryId), isNull(tenants.deletedAt)))
      .limit(1);
    return row ?? null;
  }

  /** Claim live, enabled subscriptions; workers may scan across tenant scopes. */
  async claimDue(now?: Date, limit = 50, leaseMs = 30_000): Promise<PendingDelivery[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2_147_483_647)
      throw new Error("Delivery claim limit must be a supported positive integer");
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0)
      throw new Error("Delivery lease must be positive integer milliseconds");
    const clock = deliveryClock(now);
    return this.db.transaction(async (tx) => {
      // Row marks follow relation order: tenant SHARE → webhook SHARE → delivery UPDATE.
      const picked = await tx.execute<{
        id: string; tenant_id: string; event: string; url: string; secret: string;
      }>(sql`
        SELECT d.id,d.tenant_id,w.event,w.url,w.secret FROM hypercrawl.tenants t
        JOIN hypercrawl.webhooks w ON w.tenant_id=t.id
        JOIN hypercrawl.webhook_deliveries d ON d.tenant_id=w.tenant_id AND d.webhook_id=w.id
        WHERE t.deleted_at IS NULL AND w.enabled=true AND
          ((d.status='pending' AND d.next_attempt_at<=${clock}) OR
           (d.status='processing' AND d.claim_expires_at<=${clock}))
        ORDER BY d.next_attempt_at,d.id LIMIT ${limit}
        FOR SHARE OF t SKIP LOCKED FOR SHARE OF w SKIP LOCKED FOR UPDATE OF d SKIP LOCKED`);
      const claimed: PendingDelivery[] = [];
      for (const candidate of picked.rows) {
        const token = randomUUID();
        const [row] = await tx.update(webhookDeliveries).set({ status: "processing",
          claimToken: token, claimExpiresAt: sql`${clock} + ${leaseMs} * interval '1 millisecond'` })
          .where(and(eq(webhookDeliveries.tenantId, candidate.tenant_id), eq(webhookDeliveries.id, candidate.id),
            sql`((${webhookDeliveries.status}='pending' AND ${webhookDeliveries.nextAttemptAt}<=${clock}) OR
              (${webhookDeliveries.status}='processing' AND ${webhookDeliveries.claimExpiresAt}<=${clock}))`))
          .returning({ id: webhookDeliveries.id, tenantId: webhookDeliveries.tenantId,
            webhookId: webhookDeliveries.webhookId, runId: webhookDeliveries.runId,
            attempt: webhookDeliveries.attempt, claimToken: webhookDeliveries.claimToken });
        if (row) claimed.push({ ...row, claimToken: row.claimToken!,
          event: candidate.event, url: candidate.url, secret: candidate.secret });
      }
      return claimed;
    });
  }
}
