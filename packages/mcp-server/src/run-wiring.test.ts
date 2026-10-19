import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildPageDatasets, buildRunSeams, buildRunStores, startRunWorkers, type RunStores, type WithTenantStores } from "./run-wiring.js";
import { createServer } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";

const id = "11111111-1111-4111-8111-111111111111";
const handler = async () => ({ items: [] });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function stores() {
  return { runStore: { claimNext: vi.fn(async () => null) },
    scheduleStore: { fireDue: vi.fn(async () => 0) },
    webhookStore: { claimDue: vi.fn(async () => []) },
    datasetStore: { purgeExpired: vi.fn(async () => 0) } } as unknown as RunStores;
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("page-scrape dataset seam", () => {
  it("writes under the request tenant and reports the stored expiry", async () => {
    const createdAt = new Date("2026-10-14T00:00:00Z"), expiresAt = new Date("2026-10-17T00:00:00Z");
    const createPageScrape = vi.fn(async () => ({ id, itemCount: 2, createdAt, expiresAt }));
    const inTenant = vi.fn(((tenant, fn) => fn({ datasetStore: { createPageScrape } } as unknown as RunStores)) as WithTenantStores);
    const sink = buildPageDatasets(() => "tenant-a", inTenant as unknown as WithTenantStores);
    const input = { name: "List", sourceUrl: "https://example.com", title: "List", kind: "table", rows: [{ a: "1" }, { a: "2" }] };
    expect(await sink.create(input)).toEqual({ datasetId: id, itemCount: 2, expiresAt: "2026-10-17T00:00:00.000Z" });
    expect(inTenant).toHaveBeenCalledWith("tenant-a", expect.any(Function));
    expect(createPageScrape).toHaveBeenCalledWith("tenant-a", input);
  });
});

describe("process-owned worker lifecycle", () => {
  it.each([0, -1, NaN, Infinity, 1.5, 2_147_483_648])("refuses interval %s before claiming", async (delay) => {
    const deps = stores();
    await expect(startRunWorkers(deps, { crawl: handler }, { webhookMs: delay })).rejects.toThrow("intervals");
    expect(deps.runStore.claimNext).not.toHaveBeenCalled();
    expect(deps.scheduleStore.fireDue).not.toHaveBeenCalled();
    expect(deps.webhookStore.claimDue).not.toHaveBeenCalled();
    expect(deps.datasetStore.purgeExpired).not.toHaveBeenCalled();
  });
  it("sweeps expired page-scrape datasets at startup and on its interval", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const deps = stores();
    const workers = await startRunWorkers(deps, { crawl: handler }, { retentionMs: 50 });
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.datasetStore.purgeExpired).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(deps.datasetStore.purgeExpired).toHaveBeenCalledTimes(2);
    await workers.stopAndWait();
  });
  it("fences all loops and awaits active claims before resolving one memoized drain", async () => {
    vi.useFakeTimers();
    const run = deferred<null>(), schedule = deferred<number>(), hook = deferred<never[]>();
    const deps = stores();
    vi.mocked(deps.runStore.claimNext).mockImplementation(() => run.promise);
    vi.mocked(deps.scheduleStore.fireDue).mockImplementation(() => schedule.promise);
    vi.mocked(deps.webhookStore.claimDue).mockImplementation(() => hook.promise);
    const workers = await startRunWorkers(deps, { crawl: handler }, { executorMs: 1, schedulerMs: 2, webhookMs: 3 });
    await vi.advanceTimersByTimeAsync(3);
    expect(deps.runStore.claimNext).toHaveBeenCalledTimes(1);
    expect(deps.scheduleStore.fireDue).toHaveBeenCalledTimes(1);
    expect(deps.webhookStore.claimDue).toHaveBeenCalledTimes(5);
    const drain = workers.stopAndWait(); expect(workers.stopAndWait()).toBe(drain);
    let settled = false; void drain.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(100); expect(settled).toBe(false);
    run.resolve(null); schedule.resolve(0); await Promise.resolve(); expect(settled).toBe(false);
    hook.resolve([]); await drain;
    await vi.advanceTimersByTimeAsync(100);
    expect(deps.runStore.claimNext).toHaveBeenCalledTimes(1);
    expect(deps.scheduleStore.fireDue).toHaveBeenCalledTimes(1);
    expect(deps.webhookStore.claimDue).toHaveBeenCalledTimes(5);
  });
  it("drains the executor if later loop startup fails", async () => {
    const deps = stores(), pending = deferred<null>();
    vi.mocked(deps.runStore.claimNext).mockImplementation(() => pending.promise);
    const failure = new Error("fixture timer unavailable");
    vi.spyOn(globalThis, "setInterval").mockImplementation(() => { throw failure; });
    const starting = startRunWorkers(deps, { crawl: handler });
    let settled = false; void starting.catch(() => { settled = true; });
    await Promise.resolve(); expect(settled).toBe(false);
    pending.resolve(null); await expect(starting).rejects.toBe(failure);
  });
});

it("builds stores lazily without opening an environment database", () => {
  vi.stubEnv("DATABASE_URL", "");
  const built = buildRunStores();
  expect(Object.keys(built).sort()).toEqual(["datasetStore", "runStore", "scheduleStore", "webhookStore"]);
});

it("binds all store operations to the caller and projects only public row fields", async () => {
  const row = { id, kind: "crawl", status: "succeeded", datasetId: id, error: null, costUsd: 0,
    name: "data", itemCount: 1, runId: id, cron: "0 * * * *", timezone: "UTC", runKind: "crawl",
    enabled: true, nextRunAt: new Date("2026-06-01T00:00:00Z"), event: "run.succeeded",
    url: "https://1.1.1.1/hook", secret: "private", claimToken: "private-token" };
  const seen: string[] = [];
  const methods = { enqueue: vi.fn(async () => row), get: vi.fn(async () => row),
    items: vi.fn(async () => [{ seq: 1, data: null }]), create: vi.fn(async () => row),
    list: vi.fn(async () => [row]), createPrepared: vi.fn(async () => row), setEnabled: vi.fn(async () => row), delete: vi.fn(async () => 1) };
  const inTenant: WithTenantStores = async (tenant, fn) => {
    seen.push(tenant);
    return fn({ runStore: methods, datasetStore: methods, scheduleStore: methods, webhookStore: methods } as unknown as RunStores);
  };
  const deps = buildRunSeams(() => "B", { crawl: handler }, inTenant);
  const results = await Promise.all([
    deps.enqueueRun("B", "crawl", {}), deps.getRun("B", id), deps.getDataset("B", id, {}),
    deps.createSchedule("B", { cron: "0 * * * *", runKind: "crawl" }), deps.listSchedules("B"),
    deps.createWebhook("B", { event: "run.succeeded", url: row.url, secret: "a".repeat(32) }), deps.listWebhooks("B"),
    deps.listRuns("B", { status: "failed", limit: 3 }), deps.setScheduleEnabled("B", id, false),
    deps.deleteSchedule("B", id), deps.setWebhookEnabled("B", id, false), deps.deleteWebhook("B", id),
  ]);
  expect(seen).toEqual(Array(12).fill("B"));
  expect(methods.delete).toHaveBeenCalledWith("B", id);
  expect(methods.list).toHaveBeenCalledWith("B", { status: "failed", limit: 3 });
  expect(methods.setEnabled).toHaveBeenCalledWith("B", id, false);
  expect(JSON.stringify(results)).not.toMatch(/private|claimToken|secret/);
  expect(methods.createPrepared).toHaveBeenCalledWith("B", expect.any(Object));
  await expect(deps.createWebhook("B", { event: "run.succeeded", url: "https://127.0.0.1/hook", secret: "a".repeat(32) })).rejects.toThrow();
  expect(seen).toHaveLength(12);
});

it("reads a schedule back after pausing it, so a missing or other-tenant ID is null", async () => {
  const scheduleStore = { setEnabled: vi.fn(async () => {}), get: vi.fn(async () => null) };
  const deps = buildRunSeams("B", { crawl: handler }, async (_t, fn) => fn({ scheduleStore } as unknown as RunStores));
  expect(await deps.setScheduleEnabled("B", id, true)).toBeNull();
  expect(scheduleStore.get).toHaveBeenCalledWith("B", id);
});

it("registers twelve run tools in the real server without starting workers and pins request tenant", async () => {
  vi.stubEnv("DATABASE_URL", "");
  const deps = buildRunSeams("untrusted", { crawl: handler }, async () => { throw new Error("unexpected store access"); });
  deps.enqueueRun = vi.fn(async () => ({ id, status: "queued", kind: "crawl" }));
  const timer = vi.spyOn(globalThis, "setInterval");
  const server = createServer({ version: "test", registry: {} as never, fetchHtml: async () => "",
    browserSessions: new BrowserSessionStore({ open: async () => { throw new Error("unexpected browser"); } }),
    tenantId: "verified-B", runTools: deps });
  const client = new Client({ name: "fixture", version: "0" }), [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of ["run", "run_get", "dataset_get", "schedule_create", "schedule_list", "webhook_create", "webhook_list", "run_list", "schedule_set_enabled", "schedule_delete", "webhook_set_enabled", "webhook_delete"])
      expect(names).toContain(`hypercrawl_${name}`);
    await client.callTool({ name: "hypercrawl_run", arguments: { kind: "crawl", input: {} } });
    expect(deps.enqueueRun).toHaveBeenCalledWith("verified-B", "crawl", {});
    expect(timer).not.toHaveBeenCalled();
  } finally { await client.close(); await server.close(); }
});
