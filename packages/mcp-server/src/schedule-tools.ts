import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { err, ok, scopedTool, type ScopedToolDeps } from "./run-tools-common.js";

export interface ScheduleView { id: string; cron: string; timezone: string; runKind: string; enabled: boolean; nextRunAt: string }
export interface ScheduleToolsDeps extends ScopedToolDeps {
  knownKinds: string[];
  createSchedule: (tenantId: string, input: { cron: string; timezone?: string; runKind: string; runInput?: Record<string, unknown>; enabled?: boolean }) => Promise<ScheduleView>;
  listSchedules: (tenantId: string, limit?: number) => Promise<ScheduleView[]>;
  /** Pause or resume one schedule; null when the tenant has no schedule with that ID. */
  setScheduleEnabled: (tenantId: string, scheduleId: string, enabled: boolean) => Promise<ScheduleView | null>;
  /** Rows removed: 0 when the tenant has no schedule with that ID. */
  deleteSchedule: (tenantId: string, scheduleId: string) => Promise<number>;
}
const view = ({ id, cron, timezone, runKind, enabled, nextRunAt }: ScheduleView) => ({ id, cron, timezone, runKind, enabled, nextRunAt });
export function registerScheduleTools(server: McpServer, deps: ScheduleToolsDeps): void {
  const kinds = [...deps.knownKinds];
  server.registerTool("hypercrawl_schedule_create", {
    description: "Create a recurring cron schedule that enqueues a registered run kind.",
    inputSchema: { cron: z.string(), kind: z.string().describe(`Run kind: ${kinds.join(", ")}`),
      input: z.record(z.string(), z.unknown()).optional(), timezone: z.string().optional(), enabled: z.boolean().optional() },
  }, async ({ cron, kind, input, timezone, enabled }) => scopedTool(deps, "hypercrawl_schedule_create", async (tenant) => {
    if (!kinds.includes(kind)) return err(`unknown run kind '${kind}'. Known kinds: ${kinds.join(", ")}.`);
    return ok(view(await deps.createSchedule(tenant, { cron, runKind: kind,
      ...(input !== undefined ? { runInput: input } : {}), ...(timezone !== undefined ? { timezone } : {}),
      ...(enabled !== undefined ? { enabled } : {}) })));
  }));
  server.registerTool("hypercrawl_schedule_list", {
    description: "List the current tenant's cron schedules.",
    inputSchema: { limit: z.number().int().positive().max(100).optional() },
  }, async ({ limit }) => scopedTool(deps, "hypercrawl_schedule_list", async (tenant) => ok((await deps.listSchedules(tenant, limit)).map(view))));
  server.registerTool("hypercrawl_schedule_set_enabled", {
    description: "Pause (enabled: false) or resume (enabled: true) one of the current tenant's schedules. A paused schedule enqueues nothing until resumed.",
    inputSchema: { scheduleId: z.string().uuid(), enabled: z.boolean() },
  }, async ({ scheduleId, enabled }) => scopedTool(deps, "hypercrawl_schedule_set_enabled", async (tenant) => {
    const schedule = await deps.setScheduleEnabled(tenant, scheduleId, enabled);
    if (!schedule) return err(`schedule '${scheduleId}' not found`);
    return ok(view(schedule));
  }));
  server.registerTool("hypercrawl_schedule_delete", {
    description: "Delete one of the current tenant's schedules. Runs it already enqueued keep going. To stop it temporarily instead, use hypercrawl_schedule_set_enabled.",
    inputSchema: { scheduleId: z.string().uuid() },
  }, async ({ scheduleId }) => scopedTool(deps, "hypercrawl_schedule_delete", async (tenant) => {
    if ((await deps.deleteSchedule(tenant, scheduleId)) === 0) return err(`schedule '${scheduleId}' not found`);
    return ok({ scheduleId, deleted: true });
  }));
}
