import {
  RunStore,
  DatasetStore,
  ScheduleStore,
  WebhookStore,
  RunExecutor,
  Scheduler,
  WebhookWorker,
  DatasetRetention,
  DATASET_RETENTION_INTERVAL_MS,
  prepareWebhook,
  type RunHandler,
} from "@hypercrawl/registry";
import { withTenantContext, type Db } from "@hypercrawl/db";
import type { RunToolsDeps, RunView, ScheduleView } from "./run-tools.js";
import type { RestFacadeDeps } from "./rest-facade.js";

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
  fn: (stores: RunStores) => Promise<T>,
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

function runView(r: {
  id: string;
  kind: string;
  status: string;
  datasetId: string | null;
  error: string | null;
  costUsd: number;
}): RunView {
  return { id: r.id, kind: r.kind, status: r.status, datasetId: r.datasetId, error: r.error, costUsd: r.costUsd };
}

/** Map the stores + handlers into the RunToolsDeps the MCP tools consume. */
export function buildRunSeams(
  tenantId: string | (() => string),
  handlers: Record<string, RunHandler>,
  inTenant: WithTenantStores = withTenantStores,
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
        return r ? runView(r) : null;
      }),
    listRuns: (t, q) =>
      inTenant(t, async ({ runStore }) => (await runStore.list(t, q)).map(runView)),
    getDataset: (t, datasetId, q) =>
      inTenant(t, async ({ datasetStore }) => {
        const ds = await datasetStore.get(t, datasetId);
        if (!ds) return { dataset: null, items: [] };
        const items = await datasetStore.items(t, datasetId, q);
        return {
          dataset: {
            id: ds.id,
            name: ds.name,
            itemCount: ds.itemCount,
            runId: ds.runId,
          },
          items,
        };
      }),
    createSchedule: (t, input) =>
      inTenant(t, async ({ scheduleStore }) =>
        scheduleView(await scheduleStore.create(t, input)),
      ),
    listSchedules: (t, limit) =>
      inTenant(t, async ({ scheduleStore }) =>
        (await scheduleStore.list(t, limit)).map(scheduleView),
      ),
    // setEnabled reports nothing when no row matches, so read the schedule back:
    // a missing or other-tenant ID comes out as null, never as a quiet success.
    setScheduleEnabled: (t, scheduleId, enabled) =>
      inTenant(t, async ({ scheduleStore }) => {
        await scheduleStore.setEnabled(t, scheduleId, enabled);
        const s = await scheduleStore.get(t, scheduleId);
        return s ? scheduleView(s) : null;
      }),
    deleteSchedule: (t, scheduleId) =>
      inTenant(t, ({ scheduleStore }) => scheduleStore.delete(t, scheduleId)),
    createWebhook: async (t, input) => {
      const prepared = await prepareWebhook(t, input);
      return inTenant(t, async ({ webhookStore }) => {
        const w = await webhookStore.createPrepared(t, prepared);
        return { id: w.id, event: w.event, url: w.url, enabled: w.enabled };
      });
    },
    listWebhooks: (t, limit) =>
      inTenant(t, async ({ webhookStore }) =>
        (await webhookStore.list(t, limit)).map((w) => ({
          id: w.id,
          event: w.event,
          url: w.url,
          enabled: w.enabled,
        })),
      ),
    setWebhookEnabled: (t, webhookId, enabled) =>
      inTenant(t, async ({ webhookStore }) => {
        const w = await webhookStore.setEnabled(t, webhookId, enabled);
        return w ? { id: w.id, event: w.event, url: w.url, enabled: w.enabled } : null;
      }),
    deleteWebhook: (t, webhookId) =>
      inTenant(t, ({ webhookStore }) => webhookStore.delete(t, webhookId)),
  };
}

/**
 * Save "Scrape this page" uploads and read the tenant's datasets, each inside
 * the request tenant's RLS transaction. The store hides other tenants' and
 * expired datasets, so both reads answer null for them.
 */
export function buildPageDatasets(
  tenantId: () => string, inTenant: WithTenantStores = withTenantStores,
): NonNullable<RestFacadeDeps["pageDatasets"]> {
  return {
    create: (input) => {
      const t = tenantId();
      return inTenant(t, async ({ datasetStore }) => {
        const ds = await datasetStore.createPageScrape(t, input);
        return { datasetId: ds.id, itemCount: ds.itemCount, expiresAt: ds.expiresAt!.toISOString() };
      });
    },
    get: (datasetId) => {
      const t = tenantId();
      return inTenant(t, async ({ datasetStore }) => {
        const ds = await datasetStore.get(t, datasetId);
        return ds ? {
          datasetId: ds.id, name: ds.name, runId: ds.runId, itemCount: ds.itemCount,
          expiresAt: ds.expiresAt ? ds.expiresAt.toISOString() : null, createdAt: ds.createdAt.toISOString(),
        } : null;
      });
    },
    // The 404 decision and the page share one tenant transaction.
    items: (datasetId, page) => {
      const t = tenantId();
      return inTenant(t, async ({ datasetStore }) => {
        const ds = await datasetStore.get(t, datasetId);
        if (!ds) return null;
        return { itemCount: ds.itemCount, items: await datasetStore.items(t, datasetId, page) };
      });
    },
  };
}

export interface RunWorkers { stopAndWait(): Promise<void> }
export interface RunWorkerIntervals { executorMs?: number; schedulerMs?: number; webhookMs?: number; retentionMs?: number }

/** Start once in the serving process, after its resources are ready. */
export async function startRunWorkers(
  stores: RunStores, handlers: Record<string, RunHandler>, intervals: RunWorkerIntervals = {},
): Promise<RunWorkers> {
  const delays = [intervals.executorMs ?? 1000, intervals.schedulerMs ?? 30_000, intervals.webhookMs ?? 15_000,
    intervals.retentionMs ?? DATASET_RETENTION_INTERVAL_MS];
  for (const delay of delays) {
    if (!Number.isSafeInteger(delay) || delay < 1 || delay > 2_147_483_647)
      throw new Error("Run worker intervals must be supported positive integers");
  }
  const executor = new RunExecutor({ runStore: stores.runStore,
    handlers: Object.assign(Object.create(null), handlers) });
  const scheduler = new Scheduler({ scheduleStore: stores.scheduleStore });
  const webhook = new WebhookWorker({ store: stores.webhookStore });
  // Deletes expired page-scrape datasets at startup and hourly (reads hide them sooner).
  const retention = new DatasetRetention({ store: stores.datasetStore });
  const workers = [executor, scheduler, webhook, retention];
  let stopping: Promise<void> | undefined;
  const stopAndWait = (): Promise<void> => {
    if (stopping) return stopping;
    for (const worker of workers) worker.stop();
    stopping = Promise.allSettled(workers.map((worker) => worker.stopAndWait())).then((results) => {
      const errors = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason);
      if (errors.length) throw new AggregateError(errors, "Run workers failed to drain");
    });
    return stopping;
  };
  try {
    workers.forEach((worker, index) => worker.start(delays[index]!));
  } catch (error) {
    try { await stopAndWait(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "Run worker startup and drain failed"); }
    throw error;
  }
  return { stopAndWait };
}
