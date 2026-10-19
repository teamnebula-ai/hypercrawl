import { afterEach, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerRunDataTools, type RunDataToolsDeps } from "./run-data-tools.js";

const runId = "11111111-1111-4111-8111-111111111111", datasetId = "22222222-2222-4222-8222-222222222222";
const handles: Array<{ client: Client; server: McpServer }> = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(handles.splice(0).map(async ({ client, server }) => { await client.close(); await server.close(); })); });
function fakes(overrides: Partial<RunDataToolsDeps> = {}): RunDataToolsDeps {
  return { tenantId: "A", knownKinds: ["crawl", "crawl_site"],
    enqueueRun: vi.fn(async (_tenant, kind) => ({ id: runId, status: "queued", kind, private: "fixture-private" })),
    getRun: vi.fn(async () => ({ id: runId, kind: "crawl", status: "succeeded", datasetId, error: null, costUsd: 0.2, input: "fixture-private" })),
    listRuns: vi.fn(async () => [{ id: runId, kind: "crawl", status: "failed", datasetId: null, error: "blocked", costUsd: 0.1, input: "fixture-private" }]),
    getDataset: vi.fn(async () => ({ dataset: { id: datasetId, name: "result", itemCount: 1, runId, secret: "fixture-private" },
      items: [{ seq: 1, data: null, private: "fixture-private" }] })), onError: vi.fn(), ...overrides };
}
async function connect(deps: RunDataToolsDeps) {
  const server = new McpServer({ name: "run-data-test", version: "0" }); registerRunDataTools(server, deps);
  const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: "caller", version: "0" });
  handles.push({ client, server }); await Promise.all([server.connect(a), client.connect(b)]); return client;
}
function output(reply: Awaited<ReturnType<Client["callTool"]>>) {
  const block = (reply.content as Array<{ type: string; text?: string }>)[0];
  return { error: reply.isError === true, text: block?.text ?? "" };
}

describe("run and dataset MCP controllers", () => {
  it("registers four standalone controllers", async () => {
    const deps = fakes(), client = await connect(deps);
    expect((await client.listTools()).tools.map(({ name }) => name).sort()).toEqual(["hypercrawl_dataset_get", "hypercrawl_run", "hypercrawl_run_get", "hypercrawl_run_list"]);
  });

  it("projects only public response fields even when dependency objects contain more", async () => {
    const deps = fakes(), client = await connect(deps);
    const enqueue = output(await client.callTool({ name: "hypercrawl_run", arguments: { kind: "crawl", input: { url: "https://example.test" } } }));
    expect(JSON.parse(enqueue.text)).toEqual({ runId, status: "queued", kind: "crawl" });
    expect(deps.enqueueRun).toHaveBeenCalledWith("A", "crawl", { url: "https://example.test" });
    const run = output(await client.callTool({ name: "hypercrawl_run_get", arguments: { runId } }));
    expect(JSON.parse(run.text)).toEqual({ id: runId, kind: "crawl", status: "succeeded", datasetId, error: null, costUsd: 0.2 });
    const dataset = output(await client.callTool({ name: "hypercrawl_dataset_get", arguments: { datasetId, limit: 1, offset: 0 } }));
    expect(JSON.parse(dataset.text)).toEqual({ datasetId, name: "result", runId, itemCount: 1, items: [{ seq: 1, data: null }] });
    expect(deps.getDataset).toHaveBeenCalledWith("A", datasetId, { limit: 1, offset: 0 });
    expect(enqueue.text + run.text + dataset.text).not.toContain("fixture-private");
  });

  it("resolves a changed tenant for each call and retains registered kind admission", async () => {
    let tenant = "A";
    const deps = fakes({ tenantId: () => tenant }), client = await connect(deps);
    await client.callTool({ name: "hypercrawl_run", arguments: { kind: "crawl" } }); tenant = "B";
    await client.callTool({ name: "hypercrawl_run", arguments: { kind: "crawl" } });
    expect(deps.enqueueRun).toHaveBeenNthCalledWith(1, "A", "crawl", {});
    expect(deps.enqueueRun).toHaveBeenNthCalledWith(2, "B", "crawl", {});
    deps.knownKinds.push("late");
    const unknown = output(await client.callTool({ name: "hypercrawl_run", arguments: { kind: "late" } }));
    expect(unknown.error).toBe(true); expect(unknown.text).toContain("crawl_site"); expect(deps.enqueueRun).toHaveBeenCalledTimes(2);
  });

  it.each(["", "   ", () => { throw new Error("fixture-private-scope"); }])("fails closed before store access for invalid scope %j", async (tenantId) => {
    const deps = fakes({ tenantId }), client = await connect(deps);
    for (const [name, args] of [["hypercrawl_run", { kind: "crawl" }], ["hypercrawl_run_get", { runId }], ["hypercrawl_dataset_get", { datasetId }]] as const) {
      const reply = output(await client.callTool({ name, arguments: args }));
      expect(reply).toEqual({ error: true, text: `${name} failed` });
    }
    expect(deps.enqueueRun).not.toHaveBeenCalled(); expect(deps.getRun).not.toHaveBeenCalled(); expect(deps.getDataset).not.toHaveBeenCalled();
  });

  it("keeps dependency failures internal for enqueue, run read, and dataset read", async () => {
    const error = new Error("Failed SQL params: fixture-private-query");
    const reject = vi.fn(async () => { throw error; });
    const deps = fakes({ enqueueRun: reject, getRun: reject, getDataset: reject }), client = await connect(deps);
    for (const [name, args] of [["hypercrawl_run", { kind: "crawl" }], ["hypercrawl_run_get", { runId }], ["hypercrawl_dataset_get", { datasetId }]] as const) {
      expect(output(await client.callTool({ name, arguments: args }))).toEqual({ error: true, text: `${name} failed` });
      expect(deps.onError).toHaveBeenCalledWith(error, name);
    }
  });

  it.each([false, true])("contains %j async observer rejection and logs no error values", async (asyncObserver) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const fail = () => { throw new Error("fixture-private-observer"); };
    const deps = fakes({ getRun: async () => { throw new Error("fixture-private-query"); }, onError: asyncObserver ? async () => fail() : fail });
    const client = await connect(deps);
    expect(output(await client.callTool({ name: "hypercrawl_run_get", arguments: { runId } })).error).toBe(true);
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    expect(log.mock.calls.flat()).toEqual(["[run-tools] hypercrawl_run_get failed"]);
  });

  it.each([
    ["hypercrawl_run_get", { runId: "invalid" }], ["hypercrawl_dataset_get", { datasetId: "invalid" }],
    ["hypercrawl_dataset_get", { datasetId, offset: -1 }], ["hypercrawl_dataset_get", { datasetId, offset: 2_147_483_648 }],
    ["hypercrawl_dataset_get", { datasetId, limit: 0 }], ["hypercrawl_dataset_get", { datasetId, limit: 1001 }],
  ])("rejects invalid input %s %j before any store call", async (name, args) => {
    const deps = fakes(), client = await connect(deps);
    expect(output(await client.callTool({ name, arguments: args })).error).toBe(true);
    expect(deps.enqueueRun).not.toHaveBeenCalled(); expect(deps.getRun).not.toHaveBeenCalled(); expect(deps.getDataset).not.toHaveBeenCalled();
  });

  it("returns safe not-found responses without exposing orphan items", async () => {
    const deps = fakes({ getRun: async () => null, getDataset: async () => ({ dataset: null, items: [{ seq: 1, data: "fixture-private-orphan" }] }) });
    const client = await connect(deps);
    for (const [name, args] of [["hypercrawl_run_get", { runId }], ["hypercrawl_dataset_get", { datasetId }]] as const) {
      const reply = output(await client.callTool({ name, arguments: args })); expect(reply.error).toBe(true);
      expect(reply.text).toContain("not found"); expect(reply.text).not.toContain("fixture-private");
    }
  });

  it("lists runs for the caller's tenant with only the public fields", async () => {
    let tenant = "A"; const deps = fakes({ tenantId: () => tenant }), client = await connect(deps);
    const reply = await client.callTool({ name: "hypercrawl_run_list", arguments: { status: "failed", limit: 5 } });
    const text = (reply.content as Array<{ text: string }>)[0]!.text;
    expect(deps.listRuns).toHaveBeenCalledWith("A", { status: "failed", limit: 5 });
    expect(JSON.parse(text)).toEqual([{ id: runId, kind: "crawl", status: "failed", datasetId: null, error: "blocked", costUsd: 0.1 }]);
    expect(text).not.toContain("fixture-private");
    tenant = "B"; await client.callTool({ name: "hypercrawl_run_list", arguments: {} });
    expect(deps.listRuns).toHaveBeenLastCalledWith("B", {});
  });

  it("refuses an unknown run status before touching the store", async () => {
    const deps = fakes(), client = await connect(deps);
    const reply = await client.callTool({ name: "hypercrawl_run_list", arguments: { status: "cancelled" } });
    expect(reply.isError).toBe(true); expect(deps.listRuns).not.toHaveBeenCalled();
  });
});
