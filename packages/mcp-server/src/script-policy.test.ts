/**
 * The action policy the MCP server hands the script runtime: a daily cap and a
 * minimum gap between irreversible actions, per tenant and script, so
 * hypercrawl_act action=script cannot post as fast as a caller can loop.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemoryIdempotencyStore, runScript, ScriptSchema, type ActionPolicyContext, type IdempotencyStore } from "@hypercrawl/scripts";
import { FakeSite } from "../../scripts/src/__fixtures__/fake-site.js";
import { postScript } from "../../scripts/src/__fixtures__/post-script.js";
import { hasContainerRuntime } from "../../registry/src/test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "../../registry/src/runtime-test-helpers.js";
import { InMemoryActionHistory, pgActionHistory, scriptActionPolicy, scriptPolicyLimits } from "./script-policy.js";
import { pgTenantRunner, tenantReceiptStore } from "./script-receipts.js";

const ctx = (over: Partial<ActionPolicyContext> = {}): ActionPolicyContext => ({
  scriptId: "x.post", scriptVersion: 1, intent: "post", scope: "t", stepId: "post", host: "x.com", url: "https://x.com/home", ...over,
});

describe("script action policy", () => {
  it("defaults: at most 20 irreversible actions a day per tenant and script, 60 s apart", () => {
    expect(scriptPolicyLimits({})).toEqual({ dailyCap: 20, minGapMs: 60_000 });
    expect(scriptPolicyLimits({ HYPERCRAWL_SCRIPT_DAILY_CAP: "0", HYPERCRAWL_SCRIPT_MIN_GAP_S: "0" })).toEqual({ dailyCap: 0, minGapMs: 0 });
    expect(scriptPolicyLimits({ HYPERCRAWL_SCRIPT_DAILY_CAP: "nope" })).toEqual({ dailyCap: 20, minGapMs: 60_000 });
  });

  it("refuses an action sooner than the minimum gap, then allows it once the gap has passed", async () => {
    let now = 1_000_000;
    const policy = scriptActionPolicy({ env: {}, history: new InMemoryActionHistory(), now: () => now });
    expect(await policy.beforeIrreversible(ctx())).toEqual({ allow: true });
    now += 10_000;
    const soon = await policy.beforeIrreversible(ctx());
    expect(soon.allow).toBe(false);
    if (!soon.allow) expect(soon.reason).toMatch(/HYPERCRAWL_SCRIPT_MIN_GAP_S/);
    now += 60_000;
    expect(await policy.beforeIrreversible(ctx())).toEqual({ allow: true });
  });

  it("the gap and the cap are per tenant and per script", async () => {
    const policy = scriptActionPolicy({ env: {}, history: new InMemoryActionHistory(), now: () => 5 });
    expect((await policy.beforeIrreversible(ctx())).allow).toBe(true);
    expect((await policy.beforeIrreversible(ctx({ scope: "u" }))).allow).toBe(true);
    expect((await policy.beforeIrreversible(ctx({ scriptId: "reddit.post" }))).allow).toBe(true);
    expect((await policy.beforeIrreversible(ctx())).allow).toBe(false);
  });

  it("enforces the daily cap over a rolling 24 hours", async () => {
    let now = 0;
    const policy = scriptActionPolicy({ env: { HYPERCRAWL_SCRIPT_DAILY_CAP: "3", HYPERCRAWL_SCRIPT_MIN_GAP_S: "0" }, history: new InMemoryActionHistory(), now: () => now });
    for (let i = 0; i < 3; i++) {
      now += 1000;
      expect((await policy.beforeIrreversible(ctx())).allow).toBe(true);
    }
    now += 1000;
    const capped = await policy.beforeIrreversible(ctx());
    expect(capped.allow).toBe(false);
    if (!capped.allow) expect(capped.reason).toMatch(/HYPERCRAWL_SCRIPT_DAILY_CAP/);
    now += 24 * 60 * 60 * 1000;
    expect((await policy.beforeIrreversible(ctx())).allow).toBe(true);
  });
});

const post = ScriptSchema.parse(postScript());

/** `n` confirm runs of the same script with different inputs, all started at once. */
async function concurrentRuns(n: number, store: IdempotencyStore, policy: ReturnType<typeof scriptActionPolicy>, scope = "t", prefix = "run") {
  const sites = Array.from({ length: n }, () => new FakeSite());
  const results = await Promise.all(
    sites.map((site, i) => runScript(post, { text: `${prefix} ${i}` }, { driver: site, mode: "confirm", store, scope, policy })),
  );
  return { results, posted: sites.reduce((sum, s) => sum + s.submits.length, 0) };
}

describe("the cap and the gap hold under concurrent confirm runs (in memory)", () => {
  it("the minimum gap lets exactly one of several concurrent runs act", async () => {
    const policy = scriptActionPolicy({ env: {}, history: new InMemoryActionHistory() });
    const { results, posted } = await concurrentRuns(4, new InMemoryIdempotencyStore(), policy);
    expect(posted).toBe(1);
    expect(results.filter((r) => r.status === "succeeded")).toHaveLength(1);
    expect(results.filter((r) => r.status === "failed" && r.failure.kind === "policy_blocked")).toHaveLength(3);
  });

  it("the daily cap is not exceeded by the concurrency level", async () => {
    const policy = scriptActionPolicy({ env: { HYPERCRAWL_SCRIPT_DAILY_CAP: "2", HYPERCRAWL_SCRIPT_MIN_GAP_S: "0" }, history: new InMemoryActionHistory() });
    const { posted } = await concurrentRuns(5, new InMemoryIdempotencyStore(), policy);
    expect(posted).toBe(2);
  });

  it("a run that never acted (a duplicate claim) does not use up a cap slot", async () => {
    const policy = scriptActionPolicy({ env: { HYPERCRAWL_SCRIPT_DAILY_CAP: "2", HYPERCRAWL_SCRIPT_MIN_GAP_S: "0" }, history: new InMemoryActionHistory() });
    const store = new InMemoryIdempotencyStore();
    // The same inputs twice at once: one claims and posts, the other finds the claim.
    const [a, b] = [new FakeSite(), new FakeSite()];
    const same = await Promise.all([a, b].map((site) => runScript(post, { text: "same" }, { driver: site, mode: "confirm", store, scope: "t", policy })));
    expect(same.map((r) => r.status).sort()).toEqual(["duplicate", "succeeded"]);
    // One action so far, so the cap of 2 still allows another.
    const next = await runScript(post, { text: "other" }, { driver: new FakeSite(), mode: "confirm", store, scope: "t", policy });
    expect(next.status).toBe("succeeded");
  });
});

/** The receipts table as the history, on a real migrated Postgres (needs a container runtime). */
const RUN_PG = hasContainerRuntime();
describe.skipIf(!RUN_PG)("the cap and the gap hold under concurrent confirm runs (Postgres receipts)", () => {
  let env: RuntimeTestEnv | undefined;
  beforeAll(async () => {
    env = await startRuntimeTestDb(["A", "B"]);
  }, 180_000);
  afterAll(async () => {
    const { closeAppDb } = await import("@hypercrawl/db");
    await closeAppDb();
    await stopRuntimeTestDb(env);
  });

  it("the minimum gap lets exactly one of several concurrent runs act, across policy instances (replicas)", async () => {
    const store = tenantReceiptStore(pgTenantRunner);
    const sites = Array.from({ length: 4 }, () => new FakeSite());
    const results = await Promise.all(
      sites.map((site, i) =>
        runScript(post, { text: `pg gap ${i}` }, {
          driver: site, mode: "confirm", store, scope: "A",
          policy: scriptActionPolicy({ env: {}, history: pgActionHistory(pgTenantRunner) }),
        }),
      ),
    );
    expect(sites.reduce((n, s) => n + s.submits.length, 0)).toBe(1);
    expect(results.filter((r) => r.status === "failed" && r.failure.kind === "policy_blocked")).toHaveLength(3);
  });

  it("the daily cap is not exceeded by the concurrency level", async () => {
    const store = tenantReceiptStore(pgTenantRunner);
    const policy = scriptActionPolicy({ env: { HYPERCRAWL_SCRIPT_DAILY_CAP: "2", HYPERCRAWL_SCRIPT_MIN_GAP_S: "0" }, history: pgActionHistory(pgTenantRunner) });
    const { posted } = await concurrentRuns(6, store, policy, "B", "pg cap");
    expect(posted).toBe(2);
  });
});

/** Opt-in, against a migrated scratch database with tenant "A" (see script-receipts.test.ts). */
const PG = process.env.HYPERCRAWL_TEST_RECEIPTS_DATABASE_URL;
describe.skipIf(!PG)("script action policy over the receipts table (opt-in)", () => {
  it("a claimed receipt counts toward the gap for a fresh policy (a restarted server)", async () => {
    process.env.DATABASE_URL = PG;
    const scriptId = `policy.test.${Date.now()}`;
    const policy = () => scriptActionPolicy({ env: {}, history: pgActionHistory(pgTenantRunner) });
    expect(await policy().beforeIrreversible(ctx({ scope: "A", scriptId }))).toEqual({ allow: true });
    await tenantReceiptStore(pgTenantRunner).claim({ scope: "A", key: `k-${scriptId}`, scriptId, scriptVersion: 1 });
    expect((await policy().beforeIrreversible(ctx({ scope: "A", scriptId }))).allow).toBe(false);
    const { closeAppDb } = await import("@hypercrawl/db");
    await closeAppDb();
  });
});
