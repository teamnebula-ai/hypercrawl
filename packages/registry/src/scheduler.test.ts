/**
 * Scheduler tests — against an EPHEMERAL Postgres (testcontainers).
 *
 * Proves the motivating half of milestone 4: a due cron schedule becomes a
 * queued run and re-arms, exactly once per tick. All times injected.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { Scheduler } from "./scheduler.js";
import { ScheduleStore } from "./schedules.js";
import { RunStore } from "./runs.js";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "./test-helpers.js";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let scheduleStore: ScheduleStore;
let runStore: RunStore;
let scheduler: Scheduler;

const T0 = new Date("2026-06-01T00:00:00Z");

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["local"]);
    scheduleStore = new ScheduleStore(env.db);
    runStore = new RunStore(env.db);
    scheduler = new Scheduler({ scheduleStore });
  }, 180_000);

  beforeEach(async () => {
    await env.admin.query("DELETE FROM schedules");
    await env.admin.query("DELETE FROM runs");
  });

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

describe.skipIf(!RUN)("Scheduler", () => {
  it("turns a due schedule into a queued run and re-arms it", async () => {
    const s = await scheduleStore.create(
      "local",
      { cron: "0 * * * *", timezone: "UTC", runKind: "crawl_site", runInput: { seed: "https://x/" } },
      T0
    );
    const fireAt = new Date("2026-06-01T01:00:00Z");

    const created = await scheduler.tick(fireAt);
    expect(created).toBe(1);

    const runs = await runStore.list("local");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.kind).toBe("crawl_site");
    expect(runs[0]!.input).toEqual({ seed: "https://x/" });
    expect(runs[0]!.status).toBe("queued");

    // Re-armed: not due again at the same instant.
    const reloaded = await scheduleStore.get("local", s.id);
    expect(reloaded!.nextRunAt.toISOString()).toBe("2026-06-01T02:00:00.000Z");
    expect(await scheduleStore.due(fireAt)).toHaveLength(0);
  });

  it("creates nothing when no schedule is due", async () => {
    await scheduleStore.create("local", { cron: "0 * * * *", timezone: "UTC", runKind: "crawl" }, T0);
    const created = await scheduler.tick(new Date("2026-06-01T00:30:00Z"));
    expect(created).toBe(0);
    expect(await runStore.list("local")).toHaveLength(0);
  });

  it("fires each due schedule exactly once per tick", async () => {
    await scheduleStore.create("local", { cron: "0 * * * *", timezone: "UTC", runKind: "crawl" }, T0);
    await scheduleStore.create("local", { cron: "0 * * * *", timezone: "UTC", runKind: "crawl_site" }, T0);
    const created = await scheduler.tick(new Date("2026-06-01T01:00:00Z"));
    expect(created).toBe(2);
    expect(await runStore.list("local")).toHaveLength(2);
    // A second tick at the same instant fires nothing (all re-armed to 02:00Z).
    expect(await scheduler.tick(new Date("2026-06-01T01:00:00Z"))).toBe(0);
  });

  it("creates one run when two scheduler instances race the same occurrence", async () => {
    await scheduleStore.create(
      "local",
      { cron: "0 * * * *", timezone: "UTC", runKind: "crawl" },
      T0
    );
    const peer = new Scheduler({ scheduleStore });
    const fireAt = new Date("2026-06-01T01:00:00Z");

    const counts = await Promise.all([scheduler.tick(fireAt), peer.tick(fireAt)]);

    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(await runStore.list("local")).toHaveLength(1);
  });
});
