/**
 * Webhook store — subscriptions and their delivery lifecycle. `forEvent` finds
 * the enabled subscriptions to notify when a run finishes; `enqueue` records a
 * pending delivery due immediately; `claimDue` returns due pending deliveries
 * joined with their webhook so the worker has the url/secret/event it needs; and
 * markDelivered / reschedule / markFailed advance a delivery. Tenant-facing
 * calls inject the RLS app transaction. Delivery scans omit it and use the
 * service client.
 */

import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, lte, or, sql } from "drizzle-orm";
import {
  getDb,
  webhooks,
  webhookDeliveries,
  type Db,
  type WebhookRow,
  type WebhookDeliveryRow,
} from "@hypercrawl/db";
import {
  validateWebhookUrl,
  type ValidatedWebhookUrl,
} from "./webhook-url-guard.js";

export type WebhookEvent = "run.succeeded" | "run.failed";
export type PublicWebhook = Omit<WebhookRow, "secret">;

export interface CreateWebhookInput {
  event: WebhookEvent;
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
  claimToken: string;
  event: string;
  url: string;
  secret: string;
}

export class WebhookStore {
  private _db: Db | undefined;

  constructor(db?: Db) {
    this._db = db;
  }

  private get db(): Db {
    if (!this._db) this._db = getDb();
    return this._db;
  }

  /** Create a webhook subscription. */
  async create(
    tenantId: string,
    input: CreateWebhookInput,
  ): Promise<PublicWebhook> {
    if (input.event !== "run.succeeded" && input.event !== "run.failed") {
      throw new Error(`unsupported webhook event '${input.event as string}'`);
    }
    const url = await validateWebhookUrl(input.url);
    return this.createValidated(tenantId, { ...input, url });
  }

  /** Insert a subscription after the caller supplies a branded, validated URL. */
  async createValidated(
    tenantId: string,
    input: Omit<CreateWebhookInput, "url"> & { url: ValidatedWebhookUrl },
  ): Promise<PublicWebhook> {
    const [row] = await this.db
      .insert(webhooks)
      .values({
        tenantId,
        event: input.event,
        url: input.url,
        secret: input.secret,
        enabled: input.enabled ?? true,
      })
      .returning({
        id: webhooks.id,
        tenantId: webhooks.tenantId,
        event: webhooks.event,
        url: webhooks.url,
        enabled: webhooks.enabled,
        createdAt: webhooks.createdAt,
      });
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
          eq(webhooks.enabled, true),
        ),
      );
  }

  /** The tenant's webhooks, newest first. */
  async list(tenantId: string, limit = 100): Promise<PublicWebhook[]> {
    return this.db
      .select({
        id: webhooks.id,
        tenantId: webhooks.tenantId,
        event: webhooks.event,
        url: webhooks.url,
        enabled: webhooks.enabled,
        createdAt: webhooks.createdAt,
      })
      .from(webhooks)
      .where(eq(webhooks.tenantId, tenantId))
      .orderBy(sql`${webhooks.createdAt} DESC`)
      .limit(limit);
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
    now: Date = new Date(),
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
  async claimDue(
    now: Date,
    limit = 50,
    leaseMs = 30_000,
  ): Promise<PendingDelivery[]> {
    return this.db.transaction(async (tx) => {
      const picked = await tx
        .select({ id: webhookDeliveries.id })
        .from(webhookDeliveries)
        .where(
          or(
            and(
              eq(webhookDeliveries.status, "pending"),
              lte(webhookDeliveries.nextAttemptAt, now),
            ),
            and(
              eq(webhookDeliveries.status, "processing"),
              lte(webhookDeliveries.claimExpiresAt, now),
            ),
          ),
        )
        .orderBy(asc(webhookDeliveries.nextAttemptAt))
        .limit(limit)
        .for("update", { skipLocked: true });
      if (picked.length === 0) return [];

      const claimToken = randomUUID();
      await tx
        .update(webhookDeliveries)
        .set({
          status: "processing",
          claimToken,
          claimExpiresAt: new Date(now.getTime() + leaseMs),
        })
        .where(
          inArray(
            webhookDeliveries.id,
            picked.map((row) => row.id),
          ),
        );

      return tx
        .select({
          id: webhookDeliveries.id,
          tenantId: webhookDeliveries.tenantId,
          webhookId: webhookDeliveries.webhookId,
          runId: webhookDeliveries.runId,
          attempt: webhookDeliveries.attempt,
          claimToken: webhookDeliveries.claimToken,
          event: webhooks.event,
          url: webhooks.url,
          secret: webhooks.secret,
        })
        .from(webhookDeliveries)
        .innerJoin(webhooks, eq(webhookDeliveries.webhookId, webhooks.id))
        .where(
          and(
            inArray(
              webhookDeliveries.id,
              picked.map((row) => row.id),
            ),
            eq(webhookDeliveries.claimToken, claimToken),
          ),
        )
        .orderBy(asc(webhookDeliveries.nextAttemptAt))
        .limit(limit) as Promise<PendingDelivery[]>;
    });
  }

  /** Mark a delivery delivered, recording the response status. */
  async markDelivered(
    deliveryId: string,
    claimToken: string,
    responseStatus: number,
  ): Promise<void> {
    await this.db
      .update(webhookDeliveries)
      .set({
        status: "delivered",
        responseStatus,
        claimToken: null,
        claimExpiresAt: null,
      })
      .where(
        and(
          eq(webhookDeliveries.id, deliveryId),
          eq(webhookDeliveries.status, "processing"),
          eq(webhookDeliveries.claimToken, claimToken),
        ),
      );
  }

  /** Keep a delivery pending for another attempt at `nextAttemptAt`. */
  async reschedule(
    deliveryId: string,
    claimToken: string,
    attempt: number,
    nextAttemptAt: Date,
    responseStatus?: number,
  ): Promise<void> {
    await this.db
      .update(webhookDeliveries)
      .set({
        status: "pending",
        attempt,
        nextAttemptAt,
        claimToken: null,
        claimExpiresAt: null,
        ...(responseStatus !== undefined ? { responseStatus } : {}),
      })
      .where(
        and(
          eq(webhookDeliveries.id, deliveryId),
          eq(webhookDeliveries.status, "processing"),
          eq(webhookDeliveries.claimToken, claimToken),
        ),
      );
  }

  /** Mark a delivery terminally failed. */
  async markFailed(
    deliveryId: string,
    claimToken: string,
    responseStatus?: number,
  ): Promise<void> {
    await this.db
      .update(webhookDeliveries)
      .set({
        status: "failed",
        claimToken: null,
        claimExpiresAt: null,
        ...(responseStatus !== undefined ? { responseStatus } : {}),
      })
      .where(
        and(
          eq(webhookDeliveries.id, deliveryId),
          eq(webhookDeliveries.status, "processing"),
          eq(webhookDeliveries.claimToken, claimToken),
        ),
      );
  }

  /** A single delivery scoped to its tenant, or null. */
  async getDelivery(
    tenantId: string,
    deliveryId: string,
  ): Promise<WebhookDeliveryRow | null> {
    const rows = await this.db
      .select()
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.tenantId, tenantId),
          eq(webhookDeliveries.id, deliveryId),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }
}
