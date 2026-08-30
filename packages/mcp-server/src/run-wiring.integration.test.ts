import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RunStore } from "@hypercrawl/registry";
import {
  hasContainerRuntime,
  startRegistryTestDb,
  stopRegistryTestDb,
  type RegistryTestEnv,
} from "@hypercrawl/registry/test-helpers";
import { buildRunSeams } from "./run-wiring.js";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["A", "B"]);
  }, 180_000);

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

describe.skipIf(!RUN)("buildRunSeams production tenant boundary", () => {
  it("isolates real run, dataset, schedule, and webhook stores across tenants", async () => {
    const handlers = { crawl: async () => ({ items: [] }) };
    const tenantA = buildRunSeams("A", handlers);
    const tenantB = buildRunSeams("B", handlers);

    const run = await tenantA.enqueueRun("A", "crawl", {});
    expect(await tenantB.getRun("B", run.id)).toBeNull();

    const serviceRuns = new RunStore(env.db);
    const claimed = await serviceRuns.claimNext();
    await serviceRuns.completeWithResults(claimed!.id, claimed!.claimToken!, {
      datasetName: "result",
      items: [{ tenant: "A" }],
    });
    const finished = await tenantA.getRun("A", run.id);
    expect((await tenantA.getDataset("A", finished!.datasetId!, {})).items).toHaveLength(1);
    expect((await tenantB.getDataset("B", finished!.datasetId!, {})).dataset).toBeNull();

    await tenantA.createSchedule("A", {
      cron: "0 * * * *",
      runKind: "crawl",
    });
    expect(await tenantB.listSchedules("B")).toEqual([]);

    await tenantA.createWebhook("A", {
      event: "run.succeeded",
      url: "https://93.184.216.34/hook",
      secret: "s",
    });
    expect(await tenantB.listWebhooks("B")).toEqual([]);
  });
});
