/**
 * run-tools tests — the MCP surface for run primitives. The tools are thin
 * controllers over injected store seams (the stores themselves are DB-tested in
 * @hypercrawl/registry), so these fakes verify validation, the calls made, and
 * the response shape — including that a webhook secret is never echoed back.
 */

import { describe, it, expect } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerRunTools, type RunToolsDeps } from "./run-tools.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parse(res: any) {
  return JSON.parse(res.content[0].text);
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function text(res: any): string {
  return res.content[0].text as string;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isError(res: any): boolean {
  return res.isError === true;
}

function fakes(overrides: Partial<RunToolsDeps> = {}) {
  const calls: { enqueueRun: unknown[]; createSchedule: unknown[]; createWebhook: unknown[] } = {
    enqueueRun: [],
    createSchedule: [],
    createWebhook: [],
  };
  const deps: RunToolsDeps = {
    tenantId: "t",
    knownKinds: ["crawl", "crawl_site"],
    enqueueRun: async (tenantId, kind, input) => {
      calls.enqueueRun.push({ tenantId, kind, input });
      return { id: "run-1", status: "queued", kind };
    },
    getRun: async (_t, runId) =>
      runId === "run-1"
        ? { id: "run-1", kind: "crawl", status: "succeeded", datasetId: "ds-1", error: null, costUsd: 0.02 }
        : null,
    getDataset: async (_t, datasetId, q) =>
      datasetId === "ds-1"
        ? {
            dataset: { id: "ds-1", name: "crawl-run-1", itemCount: 3, runId: "run-1" },
            items: [
              { seq: 1, data: { a: 1 } },
              { seq: 2, data: { a: 2 } },
              { seq: 3, data: { a: 3 } },
            ].slice(q.offset ?? 0, (q.offset ?? 0) + (q.limit ?? 100)),
          }
        : { dataset: null, items: [] },
    createSchedule: async (tenantId, input) => {
      calls.createSchedule.push({ tenantId, input });
      return {
        id: "sch-1",
        cron: input.cron,
        timezone: input.timezone ?? "UTC",
        runKind: input.runKind,
        enabled: input.enabled ?? true,
        nextRunAt: "2026-06-01T01:00:00.000Z",
      };
    },
    listSchedules: async () => [
      { id: "sch-1", cron: "0 * * * *", timezone: "UTC", runKind: "crawl", enabled: true, nextRunAt: "2026-06-01T01:00:00.000Z" },
    ],
    createWebhook: async (tenantId, input) => {
      calls.createWebhook.push({ tenantId, input });
      return { id: "wh-1", event: input.event, url: input.url, enabled: input.enabled ?? true };
    },
    listWebhooks: async () => [{ id: "wh-1", event: "run.succeeded", url: "https://h/", enabled: true }],
    ...overrides,
  };
  return { deps, calls };
}

async function connect(deps: RunToolsDeps): Promise<Client> {
  const server = new McpServer({ name: "t", version: "0" });
  registerRunTools(server, deps);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe("run-tools", () => {
  it("hypercrawl_run enqueues a known-kind run and returns its id", async () => {
    const { deps, calls } = fakes();
    const client = await connect(deps);
    const res = await client.callTool({
      name: "hypercrawl_run",
      arguments: { kind: "crawl", input: { url: "https://x/" } },
    });
    expect(isError(res)).toBe(false);
    expect(parse(res).runId).toBe("run-1");
    expect(calls.enqueueRun).toEqual([{ tenantId: "t", kind: "crawl", input: { url: "https://x/" } }]);
  });

  it("resolves the request tenant when the tool runs instead of when it registers", async () => {
    let currentTenant = "tenant-a";
    const { deps, calls } = fakes({ tenantId: () => currentTenant });
    const client = await connect(deps);

    currentTenant = "tenant-b";
    await client.callTool({ name: "hypercrawl_run", arguments: { kind: "crawl" } });

    expect(calls.enqueueRun).toEqual([{ tenantId: "tenant-b", kind: "crawl", input: {} }]);
  });

  it("hypercrawl_run rejects an unknown kind and names the known ones", async () => {
    const { deps, calls } = fakes();
    const client = await connect(deps);
    const res = await client.callTool({ name: "hypercrawl_run", arguments: { kind: "nope" } });
    expect(isError(res)).toBe(true);
    expect(text(res)).toMatch(/crawl_site/);
    expect(calls.enqueueRun).toHaveLength(0); // never enqueued
  });

  it("hypercrawl_run_get returns the run status and dataset", async () => {
    const { deps } = fakes();
    const client = await connect(deps);
    const res = await client.callTool({ name: "hypercrawl_run_get", arguments: { runId: "run-1" } });
    const out = parse(res);
    expect(out.status).toBe("succeeded");
    expect(out.datasetId).toBe("ds-1");
  });

  it("hypercrawl_run_get errors on an unknown run", async () => {
    const { deps } = fakes();
    const client = await connect(deps);
    const res = await client.callTool({ name: "hypercrawl_run_get", arguments: { runId: "ghost" } });
    expect(isError(res)).toBe(true);
  });

  it("hypercrawl_dataset_get returns paginated items", async () => {
    const { deps } = fakes();
    const client = await connect(deps);
    const res = await client.callTool({
      name: "hypercrawl_dataset_get",
      arguments: { datasetId: "ds-1", limit: 2, offset: 1 },
    });
    const out = parse(res);
    expect(out.itemCount).toBe(3);
    expect(out.items.map((i: { seq: number }) => i.seq)).toEqual([2, 3]);
  });

  it("hypercrawl_schedule_create passes the cron and kind through", async () => {
    const { deps, calls } = fakes();
    const client = await connect(deps);
    const res = await client.callTool({
      name: "hypercrawl_schedule_create",
      arguments: { cron: "0 * * * *", kind: "crawl_site", input: { seed: "https://x/" } },
    });
    expect(isError(res)).toBe(false);
    expect(parse(res).id).toBe("sch-1");
    expect(calls.createSchedule).toHaveLength(1);
    expect((calls.createSchedule[0] as { input: { runKind: string } }).input.runKind).toBe("crawl_site");
  });

  it("hypercrawl_webhook_create never echoes the secret back", async () => {
    const { deps } = fakes();
    const client = await connect(deps);
    const res = await client.callTool({
      name: "hypercrawl_webhook_create",
      arguments: { event: "run.succeeded", url: "https://h/", secret: "whsec_top" },
    });
    const out = parse(res);
    expect(out.id).toBe("wh-1");
    expect(JSON.stringify(out)).not.toContain("whsec_top");
  });

  it("hypercrawl_webhook_list omits secrets", async () => {
    const { deps } = fakes();
    const client = await connect(deps);
    const res = await client.callTool({ name: "hypercrawl_webhook_list", arguments: {} });
    const out = parse(res);
    expect(out[0].id).toBe("wh-1");
    expect(JSON.stringify(out)).not.toMatch(/secret/i);
  });
});
