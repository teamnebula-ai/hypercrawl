import { and, eq, sql } from "@hypercrawl/db/orm";
import { runs, webhooks, webhookDeliveries, type Db, type RunRow } from "@hypercrawl/db";
import { activeRunWhere, runClock, withActiveRun, type RunTransaction } from "./run-claim.js";

export class RunClaimLost extends Error {}

export function validateRunCost(costUsd: number): void {
  if (!Number.isFinite(costUsd) || costUsd < 0) throw new RangeError("Run cost must be finite and nonnegative");
}

/** Expiry after result writes rolls back the whole transaction before returning. */
export async function publishClaim(
  db: Db, runId: string, token: string, now: Date | undefined,
  write: (tx: RunTransaction, run: RunRow, now?: Date) => Promise<void>,
): Promise<void> {
  try { await withActiveRun(db, runId, token, now, write); }
  catch (error) { if (!(error instanceof RunClaimLost)) throw error; }
}

export async function commitRunEvent(
  tx: RunTransaction, run: RunRow, token: string, event: "run.succeeded" | "run.failed",
  values: { status: "succeeded" | "failed"; error?: string | null; datasetId?: string }, costUsd: number, now?: Date,
): Promise<void> {
  const [finished] = await tx.update(runs).set({ ...values,
    costUsd: sql`${runs.costUsd} + ${costUsd}`, finishedAt: runClock(now),
    claimToken: null, claimExpiresAt: null,
  }).where(activeRunWhere(run, token, now)).returning({ id: runs.id });
  if (!finished) throw new RunClaimLost();
  const hooks = await tx.select({ id: webhooks.id }).from(webhooks).where(and(
    eq(webhooks.tenantId, run.tenantId), eq(webhooks.event, event), eq(webhooks.enabled, true))).orderBy(webhooks.id);
  for (let offset = 0; offset < hooks.length; offset += 1000) {
    await tx.insert(webhookDeliveries).values(hooks.slice(offset, offset + 1000).map((hook) => ({
      tenantId: run.tenantId, webhookId: hook.id, runId: run.id, status: "pending",
    }))).onConflictDoNothing({ target: [webhookDeliveries.webhookId, webhookDeliveries.runId] });
  }
}

export async function failRun(
  db: Db, runId: string, token: string, error: string, costUsd = 0, now?: Date,
): Promise<void> {
  validateRunCost(costUsd);
  await publishClaim(db, runId, token, now, (tx, run, instant) =>
    commitRunEvent(tx, run, token, "run.failed", { status: "failed", error }, costUsd, instant));
}
