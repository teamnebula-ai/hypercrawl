/** Tenant-scoped subscriptions, leased deliveries and fenced acknowledgments. */
import { randomUUID } from "node:crypto";
import type { SQL } from "drizzle-orm";
import { and, desc, eq, getTableColumns, isNull, sql } from "@hypercrawl/db/orm";
import { getDb, runs, tenants, webhooks, webhookDeliveries, type Db, type WebhookRow, type WebhookDeliveryRow } from "@hypercrawl/db";
import { validateWebhookUrl, type ValidatedWebhookUrl } from "./webhook-url-guard.js";
import { openText, sealText } from "./crypto.js";

/** AEAD binding for a webhook signing secret: tenant + subscription id. */
export const webhookSecretBinding = (tenantId: string, webhookId: string) =>
  ({ purpose: "webhooks.secret", tenantId, recordId: webhookId });

export type WebhookEvent = "run.succeeded" | "run.failed";
export type PublicWebhook = Omit<WebhookRow, "secret">;
export interface CreateWebhookInput {
  event: WebhookEvent;
  url: string;
  secret: string;
  enabled?: boolean;
}

declare const preparedWebhookBrand: unique symbol;
export interface PreparedWebhook { readonly [preparedWebhookBrand]: true }
const preparedWebhooks = new WeakMap<PreparedWebhook, Readonly<CreateWebhookInput & { tenantId: string }>>();

/** Validate before acquiring a tenant transaction; the opaque receipt carries no secret fields. */
export async function prepareWebhook(tenantId: string, input: CreateWebhookInput): Promise<PreparedWebhook> {
  validateTenant(tenantId);
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw new Error("Webhook input must be an object");
  const { event, url: rawUrl, secret, enabled = true } = input;
  if (event !== "run.succeeded" && event !== "run.failed") throw new Error("Unsupported webhook event");
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) throw new Error("Webhook URL must be a non-empty string");
  if (typeof secret !== "string" || secret.trim().length === 0) throw new Error("Webhook secret must be a non-empty string");
  if (typeof enabled !== "boolean") throw new Error("Webhook enabled must be a boolean");
  const url = await validateWebhookUrl(rawUrl);
  const receipt = Object.freeze({}) as PreparedWebhook;
  preparedWebhooks.set(receipt, Object.freeze({ tenantId, event, url, secret, enabled }));
  return receipt;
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

function validateWebhookId(value: string): void {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
    throw new Error("Invalid webhook identifier");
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

function validateResponseStatus(value: number): void {
  if (!Number.isInteger(value) || value < 100 || value > 599)
    throw new Error("Invalid delivery response status");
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
    return this.createPrepared(tenantId, await prepareWebhook(tenantId, input));
  }

  /** Accept only this module's tenant-bound validation receipt, without DNS inside a transaction. */
  async createPrepared(tenantId: string, receipt: PreparedWebhook): Promise<PublicWebhook> {
    validateTenant(tenantId);
    const prepared = preparedWebhooks.get(receipt);
    if (!prepared || prepared.tenantId !== tenantId) throw new Error("Invalid prepared webhook for tenant");
    const { event, url, secret, enabled } = prepared;
    // The id is chosen here so the stored secret can be sealed to it (AAD).
    const id = randomUUID();
    const sealed = sealText(secret, webhookSecretBinding(tenantId, id));
    return this.db.transaction(async (tx) => {
      await this.lockLiveTenant(tx as unknown as Db, tenantId);
      try {
        const [row] = await tx.insert(webhooks).values({ id, tenantId, event, url, secret: sealed, enabled })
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
    const rows = await this.db.select(getTableColumns(webhooks)).from(webhooks)
      .innerJoin(tenants, eq(tenants.id, webhooks.tenantId))
      .where(and(eq(webhooks.tenantId, tenantId), eq(webhooks.event, event),
        eq(webhooks.enabled, true), isNull(tenants.deletedAt)));
    return rows.map((row) => ({ ...row, secret: openText(row.secret, webhookSecretBinding(row.tenantId, row.id)) }));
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

  /** Pause or resume one subscription; null when the tenant has no such webhook. Never returns the secret. */
  async setEnabled(tenantId: string, webhookId: string, enabled: boolean): Promise<PublicWebhook | null> {
    validateTenant(tenantId);
    validateWebhookId(webhookId);
    if (typeof enabled !== "boolean") throw new Error("Webhook enabled must be a boolean");
    return this.db.transaction(async (tx) => {
      await this.lockLiveTenant(tx as unknown as Db, tenantId);
      const [row] = await tx.update(webhooks).set({ enabled })
        .where(and(eq(webhooks.tenantId, tenantId), eq(webhooks.id, webhookId)))
        .returning(publicColumns);
      return row ?? null;
    });
  }

  /** Delete one subscription and, by cascade, its delivery history. Returns rows removed. */
  async delete(tenantId: string, webhookId: string): Promise<number> {
    validateTenant(tenantId);
    validateWebhookId(webhookId);
    return this.db.transaction(async (tx) => {
      await this.lockLiveTenant(tx as unknown as Db, tenantId);
      const rows = await tx.delete(webhooks)
        .where(and(eq(webhooks.tenantId, tenantId), eq(webhooks.id, webhookId)))
        .returning({ id: webhooks.id });
      return rows.length;
    });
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
        id: string; tenant_id: string; webhook_id: string; event: string; url: string; secret: string;
      }>(sql`
        SELECT d.id,d.tenant_id,d.webhook_id,w.event,w.url,w.secret FROM hypercrawl.tenants t
        JOIN hypercrawl.webhooks w ON w.tenant_id=t.id
        JOIN hypercrawl.webhook_deliveries d ON d.tenant_id=w.tenant_id AND d.webhook_id=w.id
        WHERE t.deleted_at IS NULL AND w.enabled=true AND
          ((d.status='pending' AND d.next_attempt_at<=${clock}) OR
           (d.status='processing' AND d.claim_expires_at<=${clock}))
        ORDER BY d.next_attempt_at,d.id LIMIT ${limit}
        FOR SHARE OF t SKIP LOCKED FOR SHARE OF w SKIP LOCKED FOR UPDATE OF d SKIP LOCKED`);
      const claimed: PendingDelivery[] = [];
      for (const candidate of picked.rows) {
        let secret: string;
        try {
          secret = openText(candidate.secret, webhookSecretBinding(candidate.tenant_id, candidate.webhook_id));
        } catch {
          // Unreadable secret (missing key id, or a row copied across tenants): never
          // sign with it, and never log it. The delivery stays pending.
          console.warn(`[hypercrawl:webhooks] delivery ${candidate.id}: signing secret does not decrypt; skipped`);
          continue;
        }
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
          event: candidate.event, url: candidate.url, secret });
      }
      return claimed;
    });
  }

  /** Acknowledge only the current, unexpired lease and report an actual write. */
  async markDelivered(
    deliveryId: string, claimToken: string, responseStatus: number, now?: Date,
  ): Promise<boolean> {
    validateResponseStatus(responseStatus);
    return this.writeOutcome(deliveryId, claimToken, deliveryClock(now), { status: "delivered", responseStatus });
  }

  /** Return a live claim to pending without changing counters on a lost claim. */
  async reschedule(
    deliveryId: string, claimToken: string, attempt: number, nextAttemptAt: Date,
    responseStatus?: number, now?: Date,
  ): Promise<boolean> {
    if (!Number.isInteger(attempt) || attempt < 0 || attempt > 2_147_483_647)
      throw new Error("Invalid delivery attempt");
    if (!(nextAttemptAt instanceof Date)) throw new Error("Invalid delivery retry clock");
    const retryClock = deliveryClock(nextAttemptAt);
    if (responseStatus !== undefined) validateResponseStatus(responseStatus);
    return this.writeOutcome(deliveryId, claimToken, deliveryClock(now), {
      status: "pending", attempt, nextAttemptAt: retryClock, responseStatus,
    });
  }

  /** Fail a live claim; omitted response status preserves the previous result. */
  async markFailed(
    deliveryId: string, claimToken: string, responseStatus?: number, now?: Date,
  ): Promise<boolean> {
    if (responseStatus !== undefined) validateResponseStatus(responseStatus);
    return this.writeOutcome(deliveryId, claimToken, deliveryClock(now), { status: "failed", responseStatus });
  }

  private async writeOutcome(
    deliveryId: string, claimToken: string, clock: SQL,
    change: { status: "delivered" | "failed" | "pending"; responseStatus?: number; attempt?: number; nextAttemptAt?: SQL },
  ): Promise<boolean> {
    validateDeliveryId(deliveryId);
    validateDeliveryId(claimToken);
    return this.db.transaction(async (tx) => {
      // Derive trusted scope through the injected runtime role before locking.
      const [candidate] = await tx.select({ tenantId: webhookDeliveries.tenantId, webhookId: webhookDeliveries.webhookId })
        .from(webhookDeliveries).where(eq(webhookDeliveries.id, deliveryId));
      if (!candidate) return false;
      const [tenant] = await tx.select({ id: tenants.id }).from(tenants)
        .where(and(eq(tenants.id, candidate.tenantId), isNull(tenants.deletedAt))).for("share");
      if (!tenant) return false;
      const [hook] = await tx.select({ id: webhooks.id }).from(webhooks)
        .where(and(eq(webhooks.tenantId, candidate.tenantId), eq(webhooks.id, candidate.webhookId), eq(webhooks.enabled, true)))
        .for("share");
      if (!hook) return false;
      const scopedIdentity = and(eq(webhookDeliveries.tenantId, candidate.tenantId),
        eq(webhookDeliveries.id, deliveryId), eq(webhookDeliveries.webhookId, candidate.webhookId));
      const [delivery] = await tx.select({ id: webhookDeliveries.id }).from(webhookDeliveries)
        .where(scopedIdentity).for("update");
      if (!delivery) return false;
      // A separate statement evaluates PostgreSQL time after every lock wait.
      const [written] = await tx.update(webhookDeliveries)
        .set({ ...change, claimToken: null, claimExpiresAt: null })
        .where(and(scopedIdentity, eq(webhookDeliveries.status, "processing"),
          eq(webhookDeliveries.claimToken, claimToken), sql`${webhookDeliveries.claimExpiresAt}>${clock}`))
        .returning({ id: webhookDeliveries.id });
      return written !== undefined;
    });
  }
}
