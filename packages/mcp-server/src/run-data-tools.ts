import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { err, ok, scopedTool, type ScopedToolDeps } from "./run-tools-common.js";

export interface RunView {
  id: string; kind: string; status: string; datasetId: string | null;
  error: string | null; costUsd: number;
}
export const RUN_STATUSES = ["queued", "running", "succeeded", "failed"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export interface RunDataToolsDeps extends ScopedToolDeps {
  knownKinds: string[];
  enqueueRun: (tenantId: string, kind: string, input: Record<string, unknown>) => Promise<{ id: string; status: string; kind: string }>;
  getRun: (tenantId: string, runId: string) => Promise<RunView | null>;
  listRuns: (tenantId: string, query: { status?: RunStatus; limit?: number }) => Promise<RunView[]>;
  getDataset: (tenantId: string, datasetId: string, query: { limit?: number; offset?: number }) => Promise<{
    dataset: { id: string; name: string; itemCount: number; runId: string } | null;
    items: Array<{ seq: number; data: unknown }>;
  }>;
}

/** Standalone controllers; process wiring supplies tenant-scoped store operations. */
export function registerRunDataTools(server: McpServer, deps: RunDataToolsDeps): void {
  const kinds = [...deps.knownKinds];
  server.registerTool("hypercrawl_run", {
    description: 'Enqueue an async run. Poll hypercrawl_runs {action:"get"} for status and its dataset.',
    inputSchema: { kind: z.string().describe(`Run kind: ${kinds.join(", ")}`), input: z.record(z.string(), z.unknown()).optional() },
  }, async ({ kind, input }) => scopedTool(deps, "hypercrawl_run", async (tenant) => {
    if (!kinds.includes(kind)) return err(`unknown run kind '${kind}'. Known kinds: ${kinds.join(", ")}.`);
    const run = await deps.enqueueRun(tenant, kind, input ?? {});
    return ok({ runId: run.id, status: run.status, kind: run.kind });
  }));
  server.registerTool("hypercrawl_run_get", {
    description: "Read a run's status, dataset ID, cost, and error.",
    inputSchema: { runId: z.string().uuid() },
  }, async ({ runId }) => scopedTool(deps, "hypercrawl_run_get", async (tenant) => {
    const run = await deps.getRun(tenant, runId);
    if (!run) return err(`run '${runId}' not found`);
    return ok({ id: run.id, kind: run.kind, status: run.status, datasetId: run.datasetId, error: run.error, costUsd: run.costUsd });
  }));
  server.registerTool("hypercrawl_run_list", {
    description: "List the current tenant's runs, newest first, with status, dataset ID, cost and error. Filter by status to find failed or still-running work.",
    inputSchema: { status: z.enum(RUN_STATUSES).optional(), limit: z.number().int().positive().max(200).optional() },
  }, async ({ status, limit }) => scopedTool(deps, "hypercrawl_run_list", async (tenant) => {
    const runs = await deps.listRuns(tenant, { ...(status ? { status } : {}), ...(limit !== undefined ? { limit } : {}) });
    return ok(runs.map(({ id, kind, status, datasetId, error, costUsd }) => ({ id, kind, status, datasetId, error, costUsd })));
  }));
  server.registerTool("hypercrawl_dataset_get", {
    description: "Read a dataset's item count and items in sequence order.",
    inputSchema: { datasetId: z.string().uuid(), limit: z.number().int().positive().max(1000).optional(),
      offset: z.number().int().min(0).max(2_147_483_647).optional() },
  }, async ({ datasetId, limit, offset }) => scopedTool(deps, "hypercrawl_dataset_get", async (tenant) => {
    const { dataset, items } = await deps.getDataset(tenant, datasetId, {
      ...(limit !== undefined ? { limit } : {}), ...(offset !== undefined ? { offset } : {}),
    });
    if (!dataset) return err(`dataset '${datasetId}' not found`);
    return ok({ datasetId: dataset.id, name: dataset.name, runId: dataset.runId, itemCount: dataset.itemCount,
      items: items.map(({ seq, data }) => ({ seq, data })) });
  }));
}
