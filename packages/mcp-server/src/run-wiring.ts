/**
 * run-wiring — binds the run-primitive stores to the MCP tool seams and to the
 * background workers. This is the integration glue between @hypercrawl/registry
 * (stores + executor + scheduler + delivery worker, all DB-tested) and the MCP
 * surface (run-tools, unit-tested with fakes). Kept declarative and thin: the
 * behavior it wires is proven on both sides.
 */

import {
  RunStore,
  DatasetStore,
  ScheduleStore,
  WebhookStore,
  RunExecutor,
  Scheduler,
  WebhookWorker,
  type RunHandler,
} from "@hypercrawl/registry";
import { withTenantContext, type Db } from "@hypercrawl/db";
import type { RunToolsDeps, ScheduleView } from "./run-tools.js";

export interface RunStores {
  runStore: RunStore;
  datasetStore: DatasetStore;
  scheduleStore: ScheduleStore;
  webhookStore: WebhookStore;
}

/** Construct the four run-primitive stores against one explicit database boundary. */
export function buildRunStores(db?: Db): RunStores {
  return {
    runStore: new RunStore(db),
    datasetStore: new DatasetStore(db),
    scheduleStore: new ScheduleStore(db),
    webhookStore: new WebhookStore(db),
  };
}

export type WithTenantStores = <T>(
  tenantId: string,
  fn: (stores: RunStores) => Promise<T>
) => Promise<T>;

/** Build tenant stores from the RLS-constrained transaction for one request. */
export const withTenantStores: WithTenantStores = (tenantId, fn) =>
  withTenantContext(tenantId, (tx) => fn(buildRunStores(tx)));

function scheduleView(s: {
  id: string;
  cron: string;
  timezone: string;
  runKind: string;
  enabled: boolean;
  nextRunAt: Date;
}): ScheduleView {
  return {
    id: s.id,
    cron: s.cron,
    timezone: s.timezone,
    runKind: s.runKind,
    enabled: s.enabled,
    nextRunAt: s.nextRunAt.toISOString(),
  };
}

/** Map the stores + handlers into the RunToolsDeps the MCP tools consume. */
export function buildRunSeams(
  tenantId: string | (() => string),
  handlers: Record<string, RunHandler>,
  inTenant: WithTenantStores = withTenantStores
): RunToolsDeps {
  return {
    tenantId,
    knownKinds: Object.keys(handlers),
    enqueueRun: (t, kind, input) =>
      inTenant(t, async ({ runStore }) => {
        const r = await runStore.enqueue(t, kind, input);
        return { id: r.id, status: r.status, kind: r.kind };
      }),
    getRun: (t, runId) =>
      inTenant(t, async ({ runStore }) => {
        const r = await runStore.get(t, runId);
        return r
          ? {
              id: r.id,
              kind: r.kind,
              status: r.status,
              datasetId: r.datasetId,
              error: r.error,
              costUsd: r.costUsd,
            }
          : null;
      }),
    getDataset: (t, datasetId, q) =>
      inTenant(t, async ({ datasetStore }) => {
        const ds = await datasetStore.get(t, datasetId);
        if (!ds) return { dataset: null, items: [] };
        const items = await datasetStore.items(t, datasetId, q);
        return {
          dataset: { id: ds.id, name: ds.name, itemCount: ds.itemCount, runId: ds.runId },
          items,
        };
      }),
    createSchedule: (t, input) =>
      inTenant(t, async ({ scheduleStore }) => scheduleView(await scheduleStore.create(t, input))),
    listSchedules: (t) =>
      inTenant(t, async ({ scheduleStore }) => (await scheduleStore.list(t)).map(scheduleView)),
    createWebhook: (t, input) =>
      inTenant(t, async ({ webhookStore }) => {
        const w = await webhookStore.create(t, input);
        return { id: w.id, event: w.event, url: w.url, enabled: w.enabled };
      }),
    listWebhooks: (t) =>
      inTenant(t, async ({ webhookStore }) =>
        (await webhookStore.list(t)).map((w) => ({
          id: w.id,
          event: w.event,
          url: w.url,
          enabled: w.enabled,
        }))
      ),
  };
}

export interface RunWorkers {
  stop(): void;
}

export interface RunWorkerIntervals {
  executorMs?: number;
  schedulerMs?: number;
  webhookMs?: number;
}

/**
 * Start the background loops: the executor draining the claim queue, the
 * scheduler ticking due schedules into runs, and the delivery worker POSTing
 * webhooks. The executor's onFinish fans a terminal run out to its tenant's
 * subscribed webhooks. Runs only in the hosted process (createServer gates this
 * on HYPERCRAWL_RUN_WORKERS), never in an ephemeral stdio client.
 */
export function startRunWorkers(
  stores: RunStores,
  handlers: Record<string, RunHandler>,
  intervals: RunWorkerIntervals = {}
): RunWorkers {
  const { runStore, datasetStore, scheduleStore, webhookStore } = stores;

  const executor = new RunExecutor({
    runStore,
    datasetStore,
    handlers,
    onFinish: async (event, run) => {
      const hooks = await webhookStore.forEvent(run.tenantId, event);
      for (const hook of hooks) {
        await webhookStore.enqueue(run.tenantId, { webhookId: hook.id, runId: run.id });
      }
    },
  });
  const scheduler = new Scheduler({ scheduleStore, runStore });
  const webhookWorker = new WebhookWorker({
    store: webhookStore,
    fetch: async (url, init) => {
      const res = await fetch(url, init);
      return { status: res.status, body: res.body };
    },
  });

  executor.start(intervals.executorMs);
  scheduler.start(intervals.schedulerMs);
  webhookWorker.start(intervals.webhookMs);

  return {
    stop() {
      executor.stop();
      scheduler.stop();
      webhookWorker.stop();
    },
  };
}

/** Whether an env var reads as truthy (1/true/yes/on). */
export function envFlag(value: string | undefined): boolean {
  return value !== undefined && ["1", "true", "yes", "on"].includes(value.toLowerCase());
}
