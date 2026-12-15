import { and, eq, ne, sql } from "@hypercrawl/db/orm";
import { datasets, datasetItems, runs, type Db, type RunRow, type DatasetRow } from "@hypercrawl/db";
import type { RunTransaction } from "./run-claim.js";
import { commitRunEvent, publishClaim, validateRunCost } from "./run-publication.js";

async function checkDatasetOwner(tx: RunTransaction, run: RunRow, dataset: DatasetRow): Promise<void> {
  if (dataset.tenantId !== run.tenantId || dataset.runId !== run.id ||
      (run.datasetId !== null && run.datasetId !== dataset.id)) throw new Error("Dataset does not belong to the claimed run");
  const linked = await tx.select({ id: runs.id }).from(runs).where(and(
    eq(runs.tenantId, run.tenantId), eq(runs.datasetId, dataset.id), ne(runs.id, run.id))).limit(1);
  if (linked.length) throw new Error("Dataset is linked to another run");
}

export async function completeRun(
  db: Db, runId: string, token: string, result: { datasetId: string; costUsd?: number }, now?: Date,
): Promise<void> {
  const cost = result.costUsd ?? 0, datasetId = result.datasetId; validateRunCost(cost);
  await publishClaim(db, runId, token, now, async (tx, run, instant) => {
    const [dataset] = await tx.select().from(datasets).where(and(
      eq(datasets.tenantId, run.tenantId), eq(datasets.id, datasetId), eq(datasets.runId, run.id))).for("update");
    if (!dataset) throw new Error("Dataset does not belong to the claimed run");
    await checkDatasetOwner(tx, run, dataset);
    await commitRunEvent(tx, run, token, "run.succeeded", { status: "succeeded", datasetId: dataset.id, error: null }, cost, instant);
  });
}

export async function completeRunWithResults(
  db: Db, runId: string, token: string, result: { datasetName: string; items: unknown[]; costUsd?: number }, now?: Date,
): Promise<void> {
  const cost = result.costUsd ?? 0; validateRunCost(cost);
  const datasetName = result.datasetName, inputItems = result.items;
  if (typeof datasetName !== "string" || datasetName.trim().length === 0) throw new Error("Run dataset name must be nonempty");
  if (!Array.isArray(inputItems)) throw new Error("Run results must be an array");
  if (inputItems.length > 2_147_483_647) throw new Error("Run result count exceeds the stored int32 range");
  // Private JSON strings capture nested values and array shape before any await.
  const encodedItems = Array.from(inputItems.slice(), (data) => {
    const encoded = JSON.stringify(data);
    if (encoded === undefined) throw new Error("Run results must be JSON values");
    return encoded;
  });
  await publishClaim(db, runId, token, now, async (tx, run, instant) => {
    const scope = and(eq(datasets.tenantId, run.tenantId), eq(datasets.runId, run.id));
    let [dataset] = await tx.select().from(datasets).where(scope).for("update");
    if (dataset) await checkDatasetOwner(tx, run, dataset);
    else {
      if (run.datasetId !== null) throw new Error("Dataset does not belong to the claimed run");
      [dataset] = await tx.insert(datasets).values({ tenantId: run.tenantId, runId: run.id, name: datasetName }).returning();
    }
    if (!dataset) throw new Error("Run dataset creation failed");
    const datasetScope = and(eq(datasets.tenantId, run.tenantId), eq(datasets.id, dataset.id));
    await tx.delete(datasetItems).where(and(eq(datasetItems.tenantId, run.tenantId), eq(datasetItems.datasetId, dataset.id)));
    for (let offset = 0; offset < encodedItems.length; offset += 1000) {
      await tx.insert(datasetItems).values(encodedItems.slice(offset, offset + 1000).map((encoded, index) =>
        ({ tenantId: run.tenantId, datasetId: dataset!.id, seq: offset + index + 1, data: sql`${encoded}::jsonb` })));
    }
    await tx.update(datasets).set({ name: datasetName, itemCount: encodedItems.length }).where(datasetScope);
    await commitRunEvent(tx, run, token, "run.succeeded", { status: "succeeded", datasetId: dataset.id, error: null }, cost, instant);
  });
}
