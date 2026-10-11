import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AcquireOutcome } from "@hypercrawl/core";
import { BrowserSessionStore } from "./browser-sessions.js";
import { createHttpRequestServerFactory, type ServerDeps } from "./index.js";
import { currentTenant, runWithTenant } from "./tenant-context.js";

// The ladder itself is the outside world here: a canned outcome, no browser or network.
const ladder = vi.hoisted(() => ({ runDataAcquire: vi.fn() }));
vi.mock("./acquire-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./acquire-tool.js")>();
  return { ...actual, runDataAcquire: ladder.runDataAcquire };
});

const outcome: AcquireOutcome = {
  tier: 1, via: "hydration", data: { ok: true }, costUsd: 0.002, slotSeconds: 3,
  blocked: false, attempts: [],
};

const open: Array<() => Promise<void>> = [];
let store: BrowserSessionStore;
let factory: () => ReturnType<ReturnType<typeof createHttpRequestServerFactory>>;

beforeEach(() => {
  vi.stubEnv("DATABASE_URL", "");
  ladder.runDataAcquire.mockResolvedValue(outcome);
  store = new BrowserSessionStore({ open: async () => { throw new Error("no browser in this test"); } });
  const deps: ServerDeps = {
    version: "test",
    get tenantId() { return currentTenant() ?? "local"; },
    registry: { findApiTemplate: async () => null, findByDomain: async () => [] } as never,
    fetchHtml: async () => "<html><body><p>Plain article text.</p></body></html>",
    emitAcquireMetric: () => {},
  };
  factory = createHttpRequestServerFactory(deps, store);
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((close) => close()));
  await store.dispose();
  vi.unstubAllEnvs();
});

/** One HTTP request = one fresh server, exactly as the stateless transport builds it. */
async function request(tenant: string, name: string, args: Record<string, unknown> = {}) {
  const server = runWithTenant(tenant, factory);
  const client = new Client({ name: "t", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  open.push(() => client.close(), () => server.close());
  const res = await client.callTool({ name, arguments: args });
  return JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as unknown;
}

describe("acquisition telemetry under the per-request HTTP transport", () => {
  it("shows an acquire from one request in the next request's events, metrics and speed", async () => {
    const tenant = `tenant-${crypto.randomUUID()}`;
    await request(tenant, "hypercrawl_acquire", { url: "https://fixture.invalid/page" });

    const events = (await request(tenant, "hypercrawl_events", { limit: 10 })) as Array<{ url: string }>;
    expect(events.map((e) => e.url)).toEqual(["https://fixture.invalid/page"]);
    const metrics = (await request(tenant, "hypercrawl_metrics")) as { total: number };
    expect(metrics.total).toBe(1);
    const speed = (await request(tenant, "hypercrawl_speed")) as { count: number };
    expect(speed.count).toBe(1);
  });

  it("records hypercrawl_data runs too, counting a markdown floor as no structured data", async () => {
    const tenant = `tenant-${crypto.randomUUID()}`;
    await request(tenant, "hypercrawl_data", { url: "https://fixture.invalid/article" });
    const events = (await request(tenant, "hypercrawl_events")) as Array<Record<string, unknown>>;
    expect(events).toEqual([expect.objectContaining({
      url: "https://fixture.invalid/article", tier: 1, via: "markdown", costUsd: 0, success: false,
    })]);
  });

  it("keeps one tenant's acquisitions out of another tenant's events", async () => {
    const a = `tenant-a-${crypto.randomUUID()}`;
    const b = `tenant-b-${crypto.randomUUID()}`;
    await request(a, "hypercrawl_acquire", { url: "https://fixture.invalid/a" });
    expect(await request(b, "hypercrawl_events")).toEqual([]);
    expect(((await request(a, "hypercrawl_events")) as unknown[]).length).toBe(1);
  });
});
