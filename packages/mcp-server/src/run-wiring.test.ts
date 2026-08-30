import { describe, expect, it } from "vitest";
import type { RunHandler } from "@hypercrawl/registry";
import { buildRunSeams, type RunStores, type WithTenantStores } from "./run-wiring.js";

describe("buildRunSeams", () => {
  it("runs every tenant-facing operation through the RLS store boundary", async () => {
    const seenTenants: string[] = [];
    const stores = {
      runStore: {
        enqueue: async (tenantId: string, kind: string) => ({ id: "run-1", status: "queued", kind, tenantId }),
        get: async () => null,
      },
      datasetStore: {
        get: async () => null,
        items: async () => [],
      },
      scheduleStore: {
        create: async (_tenantId: string, input: { cron: string; timezone?: string; runKind: string }) => ({
          id: "schedule-1",
          cron: input.cron,
          timezone: input.timezone ?? "UTC",
          runKind: input.runKind,
          enabled: true,
          nextRunAt: new Date("2026-09-01T00:00:00Z"),
        }),
        list: async () => [],
      },
      webhookStore: {
        createValidated: async (_tenantId: string, input: { event: string; url: string }) => ({
          id: "webhook-1",
          event: input.event,
          url: input.url,
          enabled: true,
        }),
        list: async () => [],
      },
    } as unknown as RunStores;
    const withTenantStores: WithTenantStores = async (tenantId, fn) => {
      seenTenants.push(tenantId);
      return fn(stores);
    };
    const handlers: Record<string, RunHandler> = {
      crawl: async () => ({ items: [] }),
    };
    const seams = buildRunSeams("tenant-a", handlers, withTenantStores);

    await seams.enqueueRun("tenant-a", "crawl", {});
    await seams.getRun("tenant-a", "run-1");
    await seams.getDataset("tenant-a", "dataset-1", {});
    await seams.createSchedule("tenant-a", { cron: "0 * * * *", runKind: "crawl" });
    await seams.listSchedules("tenant-a");
    await seams.createWebhook("tenant-a", {
      event: "run.succeeded",
      url: "https://93.184.216.34/hook",
      secret: "secret",
    });
    await seams.listWebhooks("tenant-a");

    expect(seenTenants).toEqual(Array(7).fill("tenant-a"));
  });
});
