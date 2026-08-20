/**
 * ScheduleStore tests — against an EPHEMERAL Postgres (testcontainers).
 *
 * Proves: create computes next_run_at from the cron; due() selects only enabled
 * schedules at/after their next_run_at across tenants; advance() re-arms a
 * schedule from a given instant; reads are tenant-scoped. All times are injected
 * for determinism.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { ScheduleStore } from "./schedules.js";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "./test-helpers.js";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let store: ScheduleStore;

const T0 = new Date("2026-06-01T00:00:00Z");

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["local", "other"]);
    store = new ScheduleStore(env.db);
  }, 180_000);

  beforeEach(async () => {
    await env.admin.query("DELETE FROM schedules");
  });

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

describe.skipIf(!RUN)("ScheduleStore", () => {
  it("create computes next_run_at from the cron and now", async () => {
    const s = await store.create(
      "local",
      { cron: "0 * * * *", timezone: "UTC", runKind: "crawl_site", runInput: { seed: "https://x/" } },
      T0
    );
    // hourly at minute 0, strictly after 00:00Z -> 01:00Z
    expect(s.nextRunAt.toISOString()).toBe("2026-06-01T01:00:00.000Z");
    expect(s.enabled).toBe(true);
    expect(s.runKind).toBe("crawl_site");
  });

  it("create rejects an invalid cron", async () => {
    await expect(
      store.create("local", { cron: "bogus", timezone: "UTC", runKind: "crawl" }, T0)
    ).rejects.toThrow(/cron/i);
  });

  it("due returns enabled schedules at or past next_run_at, not future ones", async () => {
    await store.create("local", { cron: "0 * * * *", timezone: "UTC", runKind: "crawl" }, T0);
    const early = await store.due(new Date("2026-06-01T00:30:00Z"));
    expect(early).toHaveLength(0); // next_run_at is 01:00Z
    const onTime = await store.due(new Date("2026-06-01T01:00:00Z"));
    expect(onTime).toHaveLength(1);
  });

  it("a disabled schedule is never due", async () => {
    await store.create(
      "local",
      { cron: "0 * * * *", timezone: "UTC", runKind: "crawl", enabled: false },
      T0
    );
    const due = await store.due(new Date("2026-06-01T05:00:00Z"));
    expect(due).toHaveLength(0);
  });

  it("advance re-arms next_run_at past the given instant and records last_run_at", async () => {
    const s = await store.create("local", { cron: "0 * * * *", timezone: "UTC", runKind: "crawl" }, T0);
    const fireAt = new Date("2026-06-01T01:00:00Z");
    await store.advance(s.id, fireAt);
    const got = await store.get("local", s.id);
    expect(got!.lastRunAt!.toISOString()).toBe(fireAt.toISOString());
    expect(got!.nextRunAt.toISOString()).toBe("2026-06-01T02:00:00.000Z");
  });

  it("get is tenant-scoped", async () => {
    const s = await store.create("local", { cron: "0 * * * *", timezone: "UTC", runKind: "crawl" }, T0);
    expect(await store.get("other", s.id)).toBeNull();
  });
});
