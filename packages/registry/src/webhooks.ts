/**
 * Webhook store — subscriptions and their delivery lifecycle. `forEvent` finds
 * the enabled subscriptions to notify when a run finishes; `enqueue` records a
 * pending delivery due immediately; `claimDue` returns due pending deliveries
 * joined with their webhook so the worker has the url/secret/event it needs; and
 * markDelivered / reschedule / markFailed advance a delivery. Backed by the
 * SERVICE client (BYPASSRLS); tenant isolation on reads is enforced in code.
 */

import { and, asc, eq, lte, sql } from "drizzle-orm";
import {
  getDb,
  webhooks,
  webhookDeliveries,
  type Db,
  type WebhookRow,
  type WebhookDeliveryRow,
} from "@hypercrawl/db";
import { assertSafeWebhookUrl, type WebhookDnsResolver } from "./webhook-url-guard.js";

export interface CreateWebhookInput {
  event: string;
  url: string;
  secret: string;
  enabled?: boolean;
}

/** A due delivery joined with the webhook it targets — everything the worker needs. */
export interface PendingDelivery {
  id: string;
  tenantId: string;
  webhookId: string;
  runId: string | null;
  attempt: number;
  event: string;
  url: string;
  secret: string;
}

export class WebhookStore {
  private _db: Db | undefined;
  private readonly resolve: WebhookDnsResolver | undefined;

  constructor(db?: Db, resolve?: WebhookDnsResolver) {
    this._db = db;
    this.resolve = resolve;
  }

  private get db(): Db {
    if (!this._db) this._db = getDb();
    return this._db;
  }

  /** Create a webhook subscription. */
  async create(tenantId: string, input: CreateWebhookInput): Promise<WebhookRow> {
    await assertSafeWebhookUrl(input.url, this.resolve);
    const [row] = await this.db
      .insert(webhooks)
      .values({
        tenantId,
        event: input.event,
        url: input.url,
        secret: input.secret,
        enabled: input.enabled ?? true,
      })
      .returning();
    return row!;
  }

  /** Enabled webhooks for the tenant subscribed to `event`. */
  async forEvent(tenantId: string, event: string): Promise<WebhookRow[]> {
    return this.db
      .select()
      .from(webhooks)
      .where(
        and(
          eq(webhooks.tenantId, tenantId),
          eq(webhooks.event, event),
          eq(webhooks.enabled, true)
        )
      );
  }

  /** The tenant's webhooks, newest first. */
  async list(tenantId: string): Promise<WebhookRow[]> {
    return this.db
      .select()
      .from(webhooks)
      .where(eq(webhooks.tenantId, tenantId))
      .orderBy(sql`${webhooks.createdAt} DESC`);
  }

  /**
   * Enqueue a pending delivery due at `now` (attempt 0). `next_attempt_at` is
   * set from the caller's clock, not the DB default, so every due-comparison
   * (enqueue, reschedule, claimDue) stays in one clock domain — the DB server
   * clock can skew from the app clock (e.g. a VM host), which would otherwise
   * make a just-enqueued delivery look not-yet-due.
   */
  async enqueue(
    tenantId: string,
    input: { webhookId: string; runId: string | null },
    now: Date = new Date()
  ): Promise<WebhookDeliveryRow> {
    const [row] = await this.db
      .insert(webhookDeliveries)
      .values({
        tenantId,
        webhookId: input.webhookId,
        runId: input.runId,
        status: "pending",
        attempt: 0,
        nextAttemptAt: now,
      })
      .returning();
    return row!;
  }

  /**
   * Due pending deliveries (next_attempt_at <= now) joined with their webhook,
   * across all tenants — the worker's claim scan (service role).
   */
  async claimDue(now: Date, limit = 50): Promise<PendingDelivery[]> {
    return this.db
      .select({
        id: webhookDeliveries.id,
        tenantId: webhookDeliveries.tenantId,
        webhookId: webhookDeliveries.webhookId,
        runId: webhookDeliveries.runId,
        attempt: webhookDeliveries.attempt,
        event: webhooks.event,
        url: webhooks.url,
        secret: webhooks.secret,
      })
      .from(webhookDeliveries)
      .innerJoin(webhooks, eq(webhookDeliveries.webhookId, webhooks.id))
      .where(
        and(
          eq(webhookDeliveries.status, "pending"),
          lte(webhookDeliveries.nextAttemptAt, now)
        )
      )
      .orderBy(asc(webhookDeliveries.nextAttemptAt))
      .limit(limit);
  }

  /** Mark a delivery delivered, recording the response status. */
  async markDelivered(deliveryId: string, responseStatus: number): Promise<void> {
    await this.db
      .update(webhookDeliveries)
      .set({ status: "delivered", responseStatus })
      .where(eq(webhookDeliveries.id, deliveryId));
  }

  /** Keep a delivery pending for another attempt at `nextAttemptAt`. */
  async reschedule(
    deliveryId: string,
    attempt: number,
    nextAttemptAt: Date,
    responseStatus?: number
  ): Promise<void> {
    await this.db
      .update(webhookDeliveries)
      .set({
        status: "pending",
        attempt,
        nextAttemptAt,
        ...(responseStatus !== undefined ? { responseStatus } : {}),
      })
      .where(eq(webhookDeliveries.id, deliveryId));
  }

  /** Mark a delivery terminally failed. */
  async markFailed(deliveryId: string, responseStatus?: number): Promise<void> {
    await this.db
      .update(webhookDeliveries)
      .set({ status: "failed", ...(responseStatus !== undefined ? { responseStatus } : {}) })
      .where(eq(webhookDeliveries.id, deliveryId));
  }

  /** A single delivery scoped to its tenant, or null. */
  async getDelivery(tenantId: string, deliveryId: string): Promise<WebhookDeliveryRow | null> {
    const rows = await this.db
      .select()
      .from(webhookDeliveries)
      .where(
        and(eq(webhookDeliveries.tenantId, tenantId), eq(webhookDeliveries.id, deliveryId))
      )
      .limit(1);
    return rows[0] ?? null;
  }
}
