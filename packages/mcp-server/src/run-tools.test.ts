import { expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerRunTools, type RunToolsDeps } from "./run-tools.js";

it("exposes all seven tools through one scoped SDK transport without private row fields", async () => {
  const id = "11111111-1111-4111-8111-111111111111", secret = "0123456789abcdef0123456789abcdef";
  let tenant = "A";
  const run = { id, kind: "crawl", status: "succeeded", datasetId: id, error: null, costUsd: 0 };
  const schedule = { id, cron: "0 * * * *", timezone: "UTC", runKind: "crawl", enabled: true, nextRunAt: "2026-06-01T00:00:00.000Z" };
  const hook = { id, event: "run.succeeded", url: "https://example.test/hook", enabled: true, secret };
  const deps: RunToolsDeps = {
    tenantId: () => tenant, knownKinds: ["crawl"], onError: vi.fn(),
    enqueueRun: vi.fn(async () => run), getRun: vi.fn(async () => run), listRuns: vi.fn(async () => [run]),
    getDataset: vi.fn(async () => ({ dataset: { id, name: "result", runId: id, itemCount: 1 }, items: [{ seq: 1, data: null }] })),
    createSchedule: vi.fn(async () => schedule), listSchedules: vi.fn(async () => [schedule]),
    setScheduleEnabled: vi.fn(async () => schedule), deleteSchedule: vi.fn(async () => 1),
    setWebhookEnabled: vi.fn(async () => hook), deleteWebhook: vi.fn(async () => 1),
    createWebhook: vi.fn(async () => hook), listWebhooks: vi.fn(async () => [hook]),
  };
  const server = new McpServer({ name: "run-tools", version: "0" }); registerRunTools(server, deps);
  const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: "caller", version: "0" });
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    const calls = [
      ["hypercrawl_run", { kind: "crawl" }], ["hypercrawl_run_get", { runId: id }],
      ["hypercrawl_dataset_get", { datasetId: id }], ["hypercrawl_schedule_create", { cron: schedule.cron, kind: "crawl" }],
      ["hypercrawl_schedule_list", {}], ["hypercrawl_webhook_create", { event: hook.event, url: hook.url, secret }],
      ["hypercrawl_webhook_list", {}], ["hypercrawl_run_list", {}],
      ["hypercrawl_schedule_set_enabled", { scheduleId: id, enabled: false }],
      ["hypercrawl_schedule_delete", { scheduleId: id }],
      ["hypercrawl_webhook_set_enabled", { webhookId: id, enabled: false }], ["hypercrawl_webhook_delete", { webhookId: id }],
    ] as const;
    expect((await client.listTools()).tools.map(({ name }) => name).sort()).toEqual(calls.map(([name]) => name).sort());
    tenant = "B";
    for (const [name, args] of calls) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true); expect(JSON.stringify(result)).not.toContain(secret);
    }
    for (const method of [deps.enqueueRun, deps.getRun, deps.getDataset, deps.createSchedule, deps.listSchedules, deps.createWebhook, deps.listWebhooks, deps.listRuns, deps.setScheduleEnabled, deps.deleteSchedule, deps.setWebhookEnabled, deps.deleteWebhook]) {
      expect(vi.mocked(method).mock.calls[0]?.[0]).toBe("B");
    }
  } finally { await client.close(); await server.close(); }
});
