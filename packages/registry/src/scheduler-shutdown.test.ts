import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { Scheduler } from "./scheduler.js";
import { ScheduleStore } from "./schedules.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("allows idle and repeated awaited scheduler shutdown", async () => {
  const fireDue = vi.fn().mockResolvedValue(0), scheduler = new Scheduler({ scheduleStore: { fireDue } });
  await scheduler.stopAndWait(); scheduler.start(10);
  await Promise.all([scheduler.stopAndWait(), scheduler.stopAndWait()]);
  await scheduler.stopAndWait(); expect(fireDue).not.toHaveBeenCalled();
});

it("waits for active firing and prevents later interval transactions", async () => {
  vi.useFakeTimers(); let finish!: (value: number) => void, stopped = false;
  const fireDue = vi.fn(() => new Promise<number>((resolve) => { finish = resolve; }));
  const scheduler = new Scheduler({ scheduleStore: { fireDue } }); scheduler.start(10);
  try {
    await vi.advanceTimersByTimeAsync(10);
    const shutdown = scheduler.stopAndWait().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(30); expect(stopped).toBe(false);
    expect(fireDue).toHaveBeenCalledTimes(1); finish(1); await shutdown;
    expect(stopped).toBe(true); await vi.advanceTimersByTimeAsync(30);
    expect(fireDue).toHaveBeenCalledTimes(1);
  } finally { scheduler.stop(); finish?.(0); }
});

it("waits for an asynchronous error observer before resource cleanup", async () => {
  vi.useFakeTimers(); let finish!: () => void, stopped = false;
  const error = new Error("fixture database unavailable");
  const observer = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  const scheduler = new Scheduler({ scheduleStore: { fireDue: vi.fn().mockRejectedValue(error) }, onError: observer });
  scheduler.start(10);
  try {
    await vi.advanceTimersByTimeAsync(10); expect(observer).toHaveBeenCalledWith(error);
    const shutdown = scheduler.stopAndWait().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(20); expect(stopped).toBe(false);
    finish(); await shutdown; expect(stopped).toBe(true);
  } finally { scheduler.stop(); finish?.(); }
});

describe.skipIf(!hasContainerRuntime())("restricted PostgreSQL scheduler shutdown", () => {
  let env: RuntimeTestEnv;
  beforeAll(async () => { env = await startRuntimeTestDb(["A"], (config) => new Pool({ ...config, max: 1 })); }, 180_000);
  afterAll(async () => stopRuntimeTestDb(env));
  it("drains a pool-waiting atomic firing transaction before releasing the database", async () => {
    const store = new ScheduleStore(env.db);
    const schedule = await store.create("A", { cron: "0 * * * *", runKind: "crawl" }, new Date("2026-06-01T00:00:00Z"));
    const firing = vi.spyOn(store, "fireDue"), scheduler = new Scheduler({ scheduleStore: store });
    const blocker = await env.pool.connect(); let released = false, stopped = false;
    try {
      scheduler.start(5);
      const deadline = Date.now() + 2000;
      while (env.pool.waitingCount === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(env.pool.waitingCount).toBe(1);
      const shutdown = scheduler.stopAndWait().then(() => { stopped = true; });
      await new Promise((resolve) => setTimeout(resolve, 20)); expect(stopped).toBe(false);
      blocker.release(); released = true; await shutdown;
      expect(stopped).toBe(true); expect(firing).toHaveBeenCalledTimes(1);
      expect((await env.admin.query("SELECT tenant_id,kind,status FROM hypercrawl.runs")).rows)
        .toEqual([{ tenant_id: "A", kind: "crawl", status: "queued" }]);
      const advanced = (await store.get("A", schedule.id))!;
      expect(advanced.lastRunAt).toBeInstanceOf(Date);
      expect(advanced.nextRunAt.getTime()).toBeGreaterThan(advanced.lastRunAt!.getTime());
      await new Promise((resolve) => setTimeout(resolve, 20)); expect(firing).toHaveBeenCalledTimes(1);
    } finally { scheduler.stop(); if (!released) blocker.release(); }
  });
});
