import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import { RunStore } from "./runs.js";
import { RunExecutor, RunHandlerError, type RunExecutorOptions } from "./executor.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

describe.skipIf(!hasContainerRuntime())("RunExecutor restricted runtime", () => {
  let env: RuntimeTestEnv, store: RunStore;
  beforeAll(async () => { env = await startRuntimeTestDb(); store = new RunStore(env.db); }, 180_000);
  beforeEach(async () => { vi.restoreAllMocks(); await env.admin.query("DELETE FROM hypercrawl.runs"); });
  afterAll(async () => { vi.restoreAllMocks(); await stopRuntimeTestDb(env); });
  const make = (options: Partial<RunExecutorOptions> = {}) => new RunExecutor({ runStore: store, handlers: {}, onError: () => {}, ...options });
  async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 3000;
    while (!await predicate()) {
      if (Date.now() > deadline) throw new Error("Executor condition timed out");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  it("is idle without work and dispatches each tenant with its own context and dataset", async () => {
    expect(await make().runOnce()).toBe("idle");
    const contexts: string[] = [];
    const exec = make({ handlers: { crawl: async (input, ctx) => {
      contexts.push(ctx.tenantId); return { items: [{ input, tenant: ctx.tenantId }], costUsd: 0.1 };
    } } });
    await store.enqueue("A", "crawl", { page: 1 }); await store.enqueue("B", "crawl", { page: 2 });
    expect(await exec.drain()).toBe(2);
    expect(contexts.sort()).toEqual(["A", "B"]);
    const items = (await env.pool.query("SELECT tenant_id,data FROM hypercrawl.dataset_items ORDER BY tenant_id")).rows;
    expect(items).toEqual([{ tenant_id: "A", data: { input: { page: 1 }, tenant: "A" } }, { tenant_id: "B", data: { input: { page: 2 }, tenant: "B" } }]);
  });

  it("keeps billed attempt costs across two retries and final success", async () => {
    let attempt = 0;
    const exec = make({ handlers: { crawl: async () => {
      if (++attempt < 3) throw new RunHandlerError("upstream failure", 0.02);
      return { items: [null], costUsd: 0.01 };
    } } });
    const run = await store.enqueue("A", "crawl");
    expect(await exec.drain()).toBe(3);
    expect(await store.get("A", run.id)).toMatchObject({ status: "succeeded", attempt: 3, costUsd: 0.05 });
    expect((await env.pool.query("SELECT data FROM hypercrawl.dataset_items")).rows).toEqual([{ data: null }]);
  });

  it("fails missing handlers after the configured attempts", async () => {
    const errors: unknown[] = [], run = await store.enqueue("A", "unknown");
    expect(await make({ maxAttempts: 2, onError: (error) => { errors.push(error); } }).drain()).toBe(2);
    expect(await store.get("A", run.id)).toMatchObject({ status: "failed", attempt: 2, datasetId: null });
    expect(errors).toHaveLength(2);
  });

  it("uses the store's database clock when claiming and renewing", async () => {
    const claim = vi.spyOn(store, "claimNext"), renew = vi.spyOn(store, "renewClaim");
    const exec = make({ leaseMs: 1000, heartbeatMs: 5, handlers: { crawl: async () => {
      await new Promise((resolve) => setTimeout(resolve, 30)); return { items: [] };
    } } });
    await store.enqueue("A", "crawl"); await exec.runOnce();
    expect(claim.mock.calls[0]![0]).toBeUndefined();
    expect(renew.mock.calls.length).toBeGreaterThan(0);
    expect(renew.mock.calls.every((args) => args[2] === undefined)).toBe(true);
  });

  it("reports a real heartbeat database error and retains uncertain ownership", async () => {
    const errors: unknown[] = []; let release: (() => void) | undefined, fallback: ReturnType<typeof setTimeout> | undefined;
    const exec = make({ leaseMs: 1000, heartbeatMs: 5,
      handlers: { crawl: async () => {
        await env.admin.query("REVOKE UPDATE ON hypercrawl.runs FROM hypercrawl_service");
        await new Promise<void>((resolve) => { release = resolve; fallback = setTimeout(resolve, 100); });
        return { items: [{ recovered: true }] };
      } }, onError: (error) => {
        errors.push(error);
        void env.admin.query("GRANT UPDATE ON hypercrawl.runs TO hypercrawl_service").then(() => release?.());
      } });
    const run = await store.enqueue("A", "crawl");
    try { await exec.runOnce(); }
    finally { if (fallback) clearTimeout(fallback); await env.admin.query("GRANT UPDATE ON hypercrawl.runs TO hypercrawl_service"); release?.(); }
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatchObject({ cause: { code: "42501" } });
    expect((await store.get("A", run.id))?.status).toBe("succeeded");
  });

  it("keeps a false renewal fenced even if a later dependency response would be true", async () => {
    const renew = vi.spyOn(store, "renewClaim").mockResolvedValue(true).mockResolvedValueOnce(false);
    const exec = make({ leaseMs: 1000, heartbeatMs: 5, maxAttempts: 1,
      handlers: { crawl: async () => { await new Promise((resolve) => setTimeout(resolve, 30)); return { items: [1] }; } } });
    const run = await store.enqueue("A", "crawl"); await exec.runOnce();
    expect(renew).toHaveBeenCalledTimes(1);
    expect((await store.get("A", run.id))?.status).toBe("running");
    expect((await env.pool.query("SELECT id FROM hypercrawl.datasets")).rows).toEqual([]);
  });

  it("reports recurring real queue database errors and resumes after permissions recover", async () => {
    const errors: unknown[] = [], run = await store.enqueue("A", "crawl");
    await env.admin.query("REVOKE SELECT ON hypercrawl.runs FROM hypercrawl_service");
    const exec = make({ handlers: { crawl: async () => ({ items: [] }) }, onLoopError: (error) => {
      errors.push(error);
      if (errors.length === 2) void env.admin.query("GRANT SELECT ON hypercrawl.runs TO hypercrawl_service");
    } });
    try {
      exec.start(5);
      await waitFor(async () => (await env.admin.query("SELECT status FROM hypercrawl.runs WHERE id=$1", [run.id])).rows[0]?.status === "succeeded");
      expect(errors.length).toBeGreaterThanOrEqual(2);
      expect(errors[0]).toMatchObject({ cause: { code: "42501" } });
    } finally { exec.stop(); await env.admin.query("GRANT SELECT ON hypercrawl.runs TO hypercrawl_service"); }
  });

  it("does not let a throwing observer interrupt terminal failure", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const exec = make({ maxAttempts: 1, handlers: { crawl: async () => { throw new Error("handler failure"); } },
      onError: () => { throw new Error("observer failure"); } });
    const run = await store.enqueue("A", "crawl");
    expect(await exec.runOnce()).toBe("ran");
    expect((await store.get("A", run.id))?.status).toBe("failed");
    expect(log.mock.calls.flat().every((value) => typeof value === "string")).toBe(true);
    expect(log.mock.calls.flat()).toContain("[RunExecutor] error observer failed");
  });

  it("stop finishes the current job without claiming the next queued job", async () => {
    let release: (() => void) | undefined, entered = false;
    const first = await store.enqueue("A", "crawl"), second = await store.enqueue("B", "crawl");
    await env.admin.query("UPDATE hypercrawl.runs SET created_at='2020-01-01' WHERE id=$1", [first.id]);
    const exec = make({ handlers: { crawl: async () => {
      if (!entered) { entered = true; await new Promise<void>((resolve) => { release = resolve; }); }
      return { items: [] };
    } } });
    try {
      exec.start(5); await waitFor(() => entered); exec.stop(); release!();
      await waitFor(async () => (await store.get("A", first.id))?.status === "succeeded");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect((await store.get("B", second.id))?.status).toBe("queued");
    } finally { exec.stop(); release?.(); }
  });

  it.each(["immediate", "scheduled"])("awaits publication during %s background shutdown", async (launch) => {
    let release: (() => void) | undefined, entered = false, stopped = false;
    const exec = make({ handlers: { crawl: async () => {
      entered = true; await new Promise<void>((resolve) => { release = resolve; });
      return { items: [{ finished: true }] };
    } } });
    let releaseFixture: (() => void) | undefined;
    if (launch === "scheduled") {
      const poll = vi.spyOn(exec, "runOnce");
      exec.start(5); await waitFor(() => poll.mock.results.some((result) => result.type === "return"));
      await waitFor(async () => await poll.mock.results[0]!.value === "idle");
      // Keep the scheduled callback real, but hold its claim until queue setup
      // finishes. SKIP LOCKED may otherwise select the second row while the
      // fixture's timestamp UPDATE holds the first row.
      const ready = new Promise<void>((resolve) => { releaseFixture = resolve; });
      const claimNext = store.claimNext.bind(store);
      vi.spyOn(store, "claimNext").mockImplementation(async (...args) => {
        await ready; return claimNext(...args);
      });
    }
    const first = await store.enqueue("A", "crawl"), second = await store.enqueue("B", "crawl");
    await env.admin.query("UPDATE hypercrawl.runs SET created_at='2020-01-01' WHERE id=$1", [first.id]);
    releaseFixture?.();
    const blocker = new Client({ connectionString: env.uri });
    await blocker.connect();
    let locked = false;
    try {
      if (launch === "immediate") exec.start(5);
      await waitFor(() => entered);
      await blocker.query("BEGIN"); locked = true;
      await blocker.query("SELECT id FROM hypercrawl.runs WHERE id=$1 FOR UPDATE", [first.id]);
      const shutdown = exec.stopAndWait().then(() => { stopped = true; });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(stopped).toBe(false);
      expect((await store.get("A", first.id))?.status).toBe("running");
      release!();
      await waitFor(async () => (await env.admin.query("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND usename='runtime_test_login' AND wait_event_type='Lock') AS waiting")).rows[0]?.waiting === true);
      expect(stopped).toBe(false);
      expect((await store.get("A", first.id))?.status).toBe("running");
      await blocker.query("COMMIT"); locked = false;
      await shutdown;
      expect((await store.get("A", first.id))?.status).toBe("succeeded");
      expect((await env.pool.query("SELECT data FROM hypercrawl.dataset_items")).rows).toEqual([{ data: { finished: true } }]);
      expect((await store.get("B", second.id))?.status).toBe("queued");
    } finally {
      exec.stop(); release?.();
      if (locked) await blocker.query("ROLLBACK");
      await blocker.end();
      if (entered) await waitFor(async () => (await store.get("A", first.id))?.status === "succeeded");
    }
  });

  it("allows idle and repeated awaited shutdown", async () => {
    const exec = make();
    await exec.stopAndWait();
    exec.start(5);
    await Promise.all([exec.stopAndWait(), exec.stopAndWait()]);
    await exec.stopAndWait();
    const run = await store.enqueue("A", "unknown");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await store.get("A", run.id))?.status).toBe("queued");
  });

  it("rejects inherited handler names instead of executing object prototype methods", async () => {
    const run = await store.enqueue("A", "constructor", { items: ["unintended"] });
    await make({ maxAttempts: 1 }).runOnce();
    expect(await store.get("A", run.id)).toMatchObject({ status: "failed", datasetId: null });
  });

  it("captures claim identity before an error observer can mutate the diagnostic row", async () => {
    const run = await store.enqueue("A", "unknown");
    await make({ maxAttempts: 1, onError: (_error, row) => {
      row.id = "00000000-0000-0000-0000-000000000000"; row.claimToken = "changed"; row.attempt = 0;
    } }).runOnce();
    expect((await store.get("A", run.id))?.status).toBe("failed");
  });

  it("uses captured claim identity in default logs after a throwing observer mutates the row", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {}), run = await store.enqueue("A", "unknown");
    await make({ maxAttempts: 1, onError: (_error, row) => {
      row.id = "fixture-private-observer-input";
      throw new Error("fixture-private-observer-input");
    } }).runOnce();
    expect(log.mock.calls.flat()).toContain(`[RunExecutor] attempt failed for run ${run.id}`);
    expect(JSON.stringify(log.mock.calls)).not.toContain("fixture-private-observer-input");
    expect((await store.get("A", run.id))?.status).toBe("failed");
  });

  it("keeps raw publication errors outside tenant-visible failures while retaining billed cost", async () => {
    const error = new Error("Failed query params: fixture-private-input");
    const observer = vi.fn(); vi.spyOn(store, "completeWithResults").mockRejectedValue(error);
    const run = await store.enqueue("A", "crawl");
    await make({ maxAttempts: 1, handlers: { crawl: async () => ({ items: [1], costUsd: 0.2 }) }, onError: observer }).runOnce();
    expect(observer).toHaveBeenCalledWith(error, expect.objectContaining({ id: run.id }));
    expect(await store.get("A", run.id)).toMatchObject({ status: "failed", error: "Run result publication failed", costUsd: 0.2 });
  });

  it("renews a short lease by default while a real handler runs beyond the initial expiry", async () => {
    const run = await store.enqueue("A", "crawl");
    await make({ leaseMs: 400, handlers: { crawl: async () => {
      await new Promise((resolve) => setTimeout(resolve, 600)); return { items: ["completed"] };
    } } }).runOnce();
    expect((await store.get("A", run.id))?.status).toBe("succeeded");
  });

  it("observes rejected async diagnostic callbacks without interrupting persistence", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {}), run = await store.enqueue("A", "unknown");
    await make({ maxAttempts: 1, onError: async () => { throw new Error("async observer failed"); } }).runOnce();
    await waitFor(() => log.mock.calls.flat().includes("[RunExecutor] error observer failed"));
    expect((await store.get("A", run.id))?.status).toBe("failed");
  });

  it("rejects invalid worker options and billed error costs", () => {
    for (const maxAttempts of [0, -1, NaN, 0.5]) expect(() => make({ maxAttempts })).toThrow("attempts");
    for (const heartbeatMs of [0, -1, NaN, 1000]) expect(() => make({ leaseMs: 1000, heartbeatMs })).toThrow("Heartbeat");
    expect(() => make({ leaseMs: 0 })).toThrow("lease");
    expect(() => make().start(0)).toThrow("interval");
    for (const cost of [-1, NaN, Infinity]) expect(() => new RunHandlerError("invalid", cost)).toThrow(RangeError);
  });

  it("rejects Node timer overflow while keeping long database leases configurable", () => {
    expect(() => make({ leaseMs: 8_000_000_000, heartbeatMs: 2_147_483_648 })).toThrow("Heartbeat");
    expect(() => make({ leaseMs: 8_000_000_000 })).toThrow("Heartbeat");
    const exec = make({ leaseMs: 8_000_000_000, heartbeatMs: 1000 });
    try { expect(() => exec.start(2_147_483_648)).toThrow("interval"); }
    finally { exec.stop(); }
  });
});
