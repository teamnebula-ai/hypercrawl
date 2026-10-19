/**
 * Webhook signing + backoff — pure helpers, no database. A delivery body is
 * signed with HMAC-SHA256 under the webhook's secret so a receiver can verify
 * authenticity, and a failed delivery is retried on a fixed schedule (1m, 5m,
 * 25m, 2h, 10h) before it is terminal. Kept separate from the store so both are
 * unit-tested without Postgres or a network.
 */

import { createHmac } from "node:crypto";

/** HMAC-SHA256 hex digest of `body` under `secret` (the X-HyperCrawl-Signature). */
export function sign(body: string, secret: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

/**
 * Backoff schedule between delivery attempts, in milliseconds. Index i is the
 * wait BEFORE the (i+2)th attempt — i.e. applied after the (i+1)th attempt fails.
 */
export const WEBHOOK_BACKOFF_MS = [
  60_000, // 1m
  5 * 60_000, // 5m
  25 * 60_000, // 25m
  2 * 60 * 60_000, // 2h
  10 * 60 * 60_000, // 10h
] as const;

/** Five scheduled retries; a delivery can make six total attempts. */
export const MAX_WEBHOOK_ATTEMPTS = WEBHOOK_BACKOFF_MS.length;

/**
 * When to try again after `attemptsMade` attempts have failed, or null when the
 * schedule is exhausted (the delivery should be marked failed). `attemptsMade`
 * is 1-indexed: 1 after the first attempt fails, and so on.
 */
export function nextAttemptAt(attemptsMade: number, now: Date): Date | null {
  const offset = WEBHOOK_BACKOFF_MS[attemptsMade - 1];
  if (offset === undefined) return null;
  return new Date(now.getTime() + offset);
}
