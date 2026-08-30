/**
 * run-tools — the MCP surface for run primitives (runs, datasets, schedules,
 * webhooks). Thin controllers over injected store seams: validate input, call
 * the seam, shape the response. The stores themselves are DB-tested in
 * @hypercrawl/registry, so this layer stays a mapping concern and is unit-tested
 * with in-memory fakes.
 *
 * Registered only when a database is configured (createServer gates on
 * DATABASE_URL), so the tools never pretend to persist without a store behind
 * them.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export interface RunView {
  id: string;
  kind: string;
  status: string;
  datasetId: string | null;
  error: string | null;
  costUsd: number;
}

export interface ScheduleView {
  id: string;
  cron: string;
  timezone: string;
  runKind: string;
  enabled: boolean;
  nextRunAt: string;
}

export interface WebhookView {
  id: string;
  event: string;
  url: string;
  enabled: boolean;
}

export type WebhookEvent = "run.succeeded" | "run.failed";

export interface RunToolsDeps {
  tenantId: string | (() => string);
  /** Run kinds the executor can dispatch — used to reject a bad kind up front. */
  knownKinds: string[];
  enqueueRun: (
    tenantId: string,
    kind: string,
    input: Record<string, unknown>,
  ) => Promise<{ id: string; status: string; kind: string }>;
  getRun: (tenantId: string, runId: string) => Promise<RunView | null>;
  getDataset: (
    tenantId: string,
    datasetId: string,
    q: { limit?: number; offset?: number },
  ) => Promise<{
    dataset: {
      id: string;
      name: string;
      itemCount: number;
      runId: string;
    } | null;
    items: Array<{ seq: number; data: unknown }>;
  }>;
  createSchedule: (
    tenantId: string,
    input: {
      cron: string;
      timezone?: string;
      runKind: string;
      runInput?: Record<string, unknown>;
      enabled?: boolean;
    },
  ) => Promise<ScheduleView>;
  listSchedules: (tenantId: string, limit?: number) => Promise<ScheduleView[]>;
  createWebhook: (
    tenantId: string,
    input: {
      event: WebhookEvent;
      url: string;
      secret: string;
      enabled?: boolean;
    },
  ) => Promise<WebhookView>;
  listWebhooks: (tenantId: string, limit?: number) => Promise<WebhookView[]>;
}

const ok = (payload: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
});
const err = (text: string) => ({
  isError: true as const,
  content: [{ type: "text" as const, text }],
});

export function registerRunTools(server: McpServer, deps: RunToolsDeps): void {
  const tenantId = (): string =>
    typeof deps.tenantId === "function" ? deps.tenantId() : deps.tenantId;

  server.registerTool(
    "hypercrawl_run",
    {
      description:
        "Enqueue an async run (a crawl that persists its results). Returns a runId immediately; " +
        "poll hypercrawl_run_get for status and the dataset it lands in.",
      inputSchema: {
        kind: z
          .string()
          .describe(`Run kind — one of: ${deps.knownKinds.join(", ")}`),
        input: z
          .record(z.unknown())
          .optional()
          .describe(
            "Kind-specific input, e.g. { url } for crawl or { seed } for crawl_site",
          ),
      },
    },
    async ({ kind, input }) => {
      const t = tenantId();
      if (!deps.knownKinds.includes(kind)) {
        return err(
          `unknown run kind '${kind}'. Known kinds: ${deps.knownKinds.join(", ")}.`,
        );
      }
      try {
        const run = await deps.enqueueRun(t, kind, input ?? {});
        return ok({ runId: run.id, status: run.status, kind: run.kind });
      } catch (e) {
        return err(`hypercrawl_run failed: ${(e as Error).message}`);
      }
    },
  );

  server.registerTool(
    "hypercrawl_run_get",
    {
      description:
        "Get a run's status, its dataset id (when finished), cost, and any error.",
      inputSchema: { runId: z.string().uuid() },
    },
    async ({ runId }) => {
      const t = tenantId();
      const run = await deps.getRun(t, runId);
      if (!run) return err(`run '${runId}' not found`);
      return ok(run);
    },
  );

  server.registerTool(
    "hypercrawl_dataset_get",
    {
      description:
        "Read a dataset's items (paginated by seq), plus its item count.",
      inputSchema: {
        datasetId: z.string().uuid(),
        limit: z.number().int().positive().max(1000).optional(),
        offset: z.number().int().min(0).optional(),
      },
    },
    async ({ datasetId, limit, offset }) => {
      const t = tenantId();
      const { dataset, items } = await deps.getDataset(t, datasetId, {
        ...(limit !== undefined ? { limit } : {}),
        ...(offset !== undefined ? { offset } : {}),
      });
      if (!dataset) return err(`dataset '${datasetId}' not found`);
      return ok({
        datasetId: dataset.id,
        name: dataset.name,
        runId: dataset.runId,
        itemCount: dataset.itemCount,
        items,
      });
    },
  );

  server.registerTool(
    "hypercrawl_schedule_create",
    {
      description:
        "Create a cron schedule that enqueues a run on a recurring basis, evaluated in the " +
        "given IANA timezone.",
      inputSchema: {
        cron: z.string().describe("Standard cron expression, e.g. '0 * * * *'"),
        kind: z
          .string()
          .describe(`Run kind — one of: ${deps.knownKinds.join(", ")}`),
        input: z.record(z.unknown()).optional(),
        timezone: z.string().optional().describe("IANA timezone (default UTC)"),
        enabled: z.boolean().optional(),
      },
    },
    async ({ cron, kind, input, timezone, enabled }) => {
      const t = tenantId();
      if (!deps.knownKinds.includes(kind)) {
        return err(
          `unknown run kind '${kind}'. Known kinds: ${deps.knownKinds.join(", ")}.`,
        );
      }
      try {
        const schedule = await deps.createSchedule(t, {
          cron,
          runKind: kind,
          ...(input ? { runInput: input } : {}),
          ...(timezone ? { timezone } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
        });
        return ok(schedule);
      } catch (e) {
        return err(
          `hypercrawl_schedule_create failed: ${(e as Error).message}`,
        );
      }
    },
  );

  server.registerTool(
    "hypercrawl_schedule_list",
    {
      description: "List this tenant's cron schedules.",
      inputSchema: { limit: z.number().int().positive().max(100).optional() },
    },
    async ({ limit }) => ok(await deps.listSchedules(tenantId(), limit)),
  );

  server.registerTool(
    "hypercrawl_webhook_create",
    {
      description:
        "Subscribe a URL to a run-lifecycle event (run.succeeded | run.failed). Deliveries are " +
        "POSTed with an HMAC-SHA256 signature over the body using your secret.",
      inputSchema: {
        event: z
          .enum(["run.succeeded", "run.failed"])
          .describe("run.succeeded | run.failed"),
        url: z.string().url(),
        secret: z
          .string()
          .refine((value) => new TextEncoder().encode(value).byteLength >= 32, {
            message: "signing secret must contain at least 32 bytes",
          })
          .describe(
            "Signing secret with at least 32 bytes (never echoed back)",
          ),
        enabled: z.boolean().optional(),
      },
    },
    async ({ event, url, secret, enabled }) => {
      const t = tenantId();
      try {
        const webhook = await deps.createWebhook(t, {
          event,
          url,
          secret,
          ...(enabled !== undefined ? { enabled } : {}),
        });
        // Response deliberately omits the secret.
        return ok(webhook);
      } catch (e) {
        return err(`hypercrawl_webhook_create failed: ${(e as Error).message}`);
      }
    },
  );

  server.registerTool(
    "hypercrawl_webhook_list",
    {
      description:
        "List this tenant's webhook subscriptions (secrets omitted).",
      inputSchema: { limit: z.number().int().positive().max(100).optional() },
    },
    async ({ limit }) => ok(await deps.listWebhooks(tenantId(), limit)),
  );
}
