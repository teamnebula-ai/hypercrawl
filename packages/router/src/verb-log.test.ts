import { afterEach, describe, expect, it } from "vitest";
import {
  MemoryRouteLogStore,
  PostgresRouteLogStore,
  flushRouteLog,
  logVerbCall,
  routeLogFromEnv,
  routeLogRetentionDaysFromEnv,
  setRouteLog,
  type RouteRecord,
} from "./index.js";

const keyOf = (url: string) => {
  const u = new URL(url);
  return { host: u.hostname, pathTemplate: u.pathname.replace(/\/\d+/g, "/:id") };
};
const ok = (text: string) => ({ content: [{ type: "text", text }] });
const err = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
const key = { host: "shop.test", pathTemplate: "/p/:id", intent: "data" };

afterEach(() => setRouteLog(undefined));

describe("logVerbCall", () => {
  it("logs a success with the routed candidate, features, latency and model $ from the result", async () => {
    const store = new MemoryRouteLogStore();
    setRouteLog(store);
    let t = 1_000;
    const result = await logVerbCall(
      { intent: "data", candidateId: "data:get", url: "https://shop.test/p/42", tenantId: "t", keyOf, now: () => (t += 250), authState: "anonymous" },
      async () => ok(JSON.stringify({ data: { price: 3 }, costUsd: 0.0125 })),
    );
    expect(result).toEqual(ok(JSON.stringify({ data: { price: 3 }, costUsd: 0.0125 })));
    await flushRouteLog();
    const [row] = await store.recent("t", key, 5);
    expect(row).toMatchObject({
      candidateId: "data:get", outcome: "success", failureKind: null, latencyMs: 250, modelUsd: 0.0125, usd: 0.0125,
      features: { host: "shop.test", pathTemplate: "/p/:id", intent: "data", authState: "anonymous", pageClass: null },
    });
  });

  it("logs an error result as a fail with a failure kind", async () => {
    const store = new MemoryRouteLogStore();
    setRouteLog(store);
    const cases: Array<[string, string]> = [
      ["Blocked by a captcha challenge", "blocked"],
      ["navigation timed out after 30000 ms", "timeout"],
      ["UNREACHABLE: 503", "unreachable"],
      ["Egress refused: private address", "egress"],
      ["something else", "error"],
    ];
    for (const [text] of cases) {
      await logVerbCall({ intent: "read", candidateId: "read:page", url: "https://shop.test/p/1", tenantId: "t", keyOf }, async () => err(text));
    }
    await flushRouteLog();
    const rows = (await store.recent("t", { ...key, intent: "read" }, 10)).reverse();
    expect(rows.map((r) => [r.outcome, r.failureKind])).toEqual(cases.map(([, kind]) => ["fail", kind]));
  });

  it("logs a thrown error as a fail and rethrows it", async () => {
    const store = new MemoryRouteLogStore();
    setRouteLog(store);
    await expect(logVerbCall({ intent: "read", candidateId: "read:page", url: "https://shop.test/p/1", tenantId: "t", keyOf },
      async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await flushRouteLog();
    expect((await store.recent("t", { ...key, intent: "read" }, 1))[0]).toMatchObject({ outcome: "fail", failureKind: "exception" });
  });

  it("skips calls without a URL and when logging is off, and never fails the call when the store does", async () => {
    const store = new MemoryRouteLogStore();
    setRouteLog(store);
    await logVerbCall({ intent: "data", candidateId: "data:platform", url: undefined, tenantId: "t", keyOf }, async () => ok("x"));
    await logVerbCall({ intent: "data", candidateId: "data:get", url: "not a url", tenantId: "t", keyOf: () => null }, async () => ok("x"));
    setRouteLog(null);
    await logVerbCall({ intent: "data", candidateId: "data:get", url: "https://shop.test/p/1", tenantId: "t", keyOf }, async () => ok("x"));
    setRouteLog({ append: async () => { throw new Error("db down"); }, recent: async () => [] });
    await expect(logVerbCall({ intent: "data", candidateId: "data:get", url: "https://shop.test/p/1", tenantId: "t", keyOf }, async () => ok("x")))
      .resolves.toEqual(ok("x"));
    await flushRouteLog();
    expect(store.all("t")).toEqual([]);
  });
});

describe("routeLogFromEnv (HYPERCRAWL_ROUTER_LOG)", () => {
  it("auto uses Postgres when DATABASE_URL is set, else memory; off disables", () => {
    expect(routeLogFromEnv({})).toBeInstanceOf(MemoryRouteLogStore);
    expect(routeLogFromEnv({ DATABASE_URL: "postgres://x" })).toBeInstanceOf(PostgresRouteLogStore);
    // Same database rule as the script receipts and the app client: APP_DATABASE_URL alone is enough.
    expect(routeLogFromEnv({ APP_DATABASE_URL: "postgres://x" })).toBeInstanceOf(PostgresRouteLogStore);
    expect(routeLogFromEnv({ APP_DATABASE_URL: " ", DATABASE_URL: "" })).toBeInstanceOf(MemoryRouteLogStore);
    expect(routeLogFromEnv({ HYPERCRAWL_ROUTER_LOG: "memory", DATABASE_URL: "postgres://x" })).toBeInstanceOf(MemoryRouteLogStore);
    expect(routeLogFromEnv({ HYPERCRAWL_ROUTER_LOG: "postgres" })).toBeInstanceOf(PostgresRouteLogStore);
    expect(routeLogFromEnv({ HYPERCRAWL_ROUTER_LOG: "off" })).toBeNull();
    expect(() => routeLogFromEnv({ HYPERCRAWL_ROUTER_LOG: "disk" })).toThrow();
  });
});

describe("request log retention (HYPERCRAWL_ROUTER_LOG_RETENTION_DAYS)", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const row = (at: number): RouteRecord => ({
    features: { ...key, authState: "unknown", pageClass: null, hour: 0 }, candidateId: "data:get", outcome: "success",
    failureKind: null, latencyMs: 1, proxyBytes: 0, proxyUsd: 0, modelUsd: 0, usd: 0, at,
  });
  const prev = process.env.HYPERCRAWL_ROUTER_LOG_RETENTION_DAYS;
  afterEach(() => {
    if (prev === undefined) delete process.env.HYPERCRAWL_ROUTER_LOG_RETENTION_DAYS;
    else process.env.HYPERCRAWL_ROUTER_LOG_RETENTION_DAYS = prev;
  });

  it("defaults to 30 days; 0 keeps rows forever; rejects bad values", () => {
    expect(routeLogRetentionDaysFromEnv({})).toBe(30);
    expect(routeLogRetentionDaysFromEnv({ HYPERCRAWL_ROUTER_LOG_RETENTION_DAYS: "0" })).toBe(0);
    expect(routeLogRetentionDaysFromEnv({ HYPERCRAWL_ROUTER_LOG_RETENTION_DAYS: "7" })).toBe(7);
    expect(() => routeLogRetentionDaysFromEnv({ HYPERCRAWL_ROUTER_LOG_RETENTION_DAYS: "-1" })).toThrow();
  });

  it("MemoryRouteLogStore.prune drops a tenant's rows older than the cutoff only", async () => {
    const store = new MemoryRouteLogStore();
    await store.append("t", row(1_000));
    await store.append("t", row(5_000));
    await store.append("u", row(1_000));
    expect(await store.prune("t", 2_000)).toBe(1);
    expect(store.all("t").map((r) => r.at)).toEqual([5_000]);
    expect(store.all("u").length).toBe(1);
  });

  it("a logged verb call prunes the tenant's expired rows, at most once an hour per tenant", async () => {
    process.env.HYPERCRAWL_ROUTER_LOG_RETENTION_DAYS = "1";
    const store = new MemoryRouteLogStore();
    setRouteLog(store);
    const now = 100 * DAY;
    await store.append("t", row(now - 2 * DAY));
    await store.append("t", row(now - DAY / 2));
    await logVerbCall({ intent: "data", candidateId: "data:get", url: "https://shop.test/p/1", tenantId: "t", keyOf, now: () => now }, async () => ok("x"));
    await flushRouteLog();
    expect(store.all("t").map((r) => r.at)).toEqual([now - DAY / 2, now]);
    // Within the hour: no second prune, even though a new expired row appeared.
    await store.append("t", row(now - 3 * DAY));
    await logVerbCall({ intent: "data", candidateId: "data:get", url: "https://shop.test/p/1", tenantId: "t", keyOf, now: () => now + 60_000 }, async () => ok("x"));
    await flushRouteLog();
    expect(store.all("t").length).toBe(4);
    // An hour later it prunes again.
    await logVerbCall({ intent: "data", candidateId: "data:get", url: "https://shop.test/p/1", tenantId: "t", keyOf, now: () => now + 61 * 60_000 }, async () => ok("x"));
    await flushRouteLog();
    expect(store.all("t").some((r) => r.at === now - 3 * DAY)).toBe(false);
  });

  it("retention 0 never prunes", async () => {
    process.env.HYPERCRAWL_ROUTER_LOG_RETENTION_DAYS = "0";
    const store = new MemoryRouteLogStore();
    setRouteLog(store);
    await store.append("t", row(1));
    await logVerbCall({ intent: "data", candidateId: "data:get", url: "https://shop.test/p/1", tenantId: "t", keyOf, now: () => 1000 * DAY }, async () => ok("x"));
    await flushRouteLog();
    expect(store.all("t").length).toBe(2);
  });
});
