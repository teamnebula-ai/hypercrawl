/**
 * R5: every place the server pays for a model call lands in the tenant's daily
 * spend ledger (`hypercrawl.tenant_spend_daily` via TenantQuotas.recordSpend), and
 * the daily cap stops further agent/apply runs.
 *
 * MODEL_SPEND_PATHS is the registry of paths. Each path has at least one driver
 * below that runs the real handler with a fake model reporting a known cost and
 * checks the ledger saw exactly that cost. A path without a driver, or a driver
 * whose spend never reaches the ledger, fails the suite.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AcquireOutcome } from "@hypercrawl/core";
import type { AgentRunConfig } from "@hypercrawl/agent";
import type { Template } from "@hypercrawl/shared";
import { buildAcquireRunner, createServer, runApplyWithBudget, type ServerDeps } from "./index.js";
import { registerSiteTools } from "./site-tools.js";
import { TenantQuotas, isQuotaExceeded, spendSinkFor, type QuotaLimits } from "./quota.js";
import { MODEL_SPEND_PATHS, type SpendEntry, type SpendPath } from "./spend-ledger.js";

const seams = vi.hoisted(() => ({ runDataAcquire: vi.fn() }));
vi.mock("./acquire-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./acquire-tool.js")>();
  return { ...actual, runDataAcquire: seams.runDataAcquire };
});
vi.mock("./public-fetch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./public-fetch.js")>();
  return { ...actual, fetchPublicText: vi.fn(async () => "<main><h1>Docs</h1><p>Readable page content for the generator.</p></main>") };
});

const limits = (l: Partial<QuotaLimits>): QuotaLimits => ({ requestsPerMinute: 0, burst: 0, maxBrowserContexts: 0, usdPerDay: 0, ...l });
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

async function connect(deps: Partial<ServerDeps>): Promise<Client> {
  const server = createServer({ version: "test", tenantId: "t", registry: { upsert: async () => undefined, findApiTemplate: async () => null } as never, fetchHtml: async () => "<main>x</main>", ...deps } as ServerDeps);
  const client = new Client({ name: "t", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  closers.push(() => client.close(), () => server.close());
  return client;
}

const agentResult = (usdSpent: number) => ({ data: null, transcript: [], finalUrl: "", finalMarkdown: "", stoppedReason: "finished", steps: 1, usdSpent });
const visionResult = (usdSpent: number) => ({ stoppedReason: "end_turn", steps: 1, usdSpent, finalUrl: "", finalText: "", transcript: [] });
const applyResult = (usdSpent: number) => ({
  mode: "dry-run", plan: { url: "https://x.test/", filledFields: [], unmatchedProfileKeys: [], submitTarget: {}, screenshot: "" }, screenshot: "", usdSpent,
});
const template = (domain: string, path = "/"): Template => ({
  domain, url_pattern: `${domain}${path}`, template_version: "1.0.0", version: 1, hit_count: 0,
  created_at: "2026-12-12T00:00:00.000Z", updated_at: "2026-12-12T00:00:00.000Z",
  tools: [{
    name: "x_extract", description: "Extract.", inputSchema: { type: "object", properties: {}, required: [] },
    _ghost_meta: { domain, url_pattern: `${domain}${path}`, type: "extract", version: 1, generated_at: "2026-12-12T00:00:00.000Z",
      selectors: { title: { primary: { method: "by_context", selector: "h1", confidence: 0.9 }, fallbacks: [] } } },
  }],
} as unknown as Template);

type Driver = { path: SpendPath; usd: number; run: (recordSpend: (e: SpendEntry) => void) => Promise<void> };

/** One driver per call site that pays for a model. */
const DRIVERS: Record<string, Driver> = {
  "acquire ladder (rungs, data intent, crawl_site per page)": {
    path: "acquire", usd: 0.07,
    run: async (recordSpend) => {
      seams.runDataAcquire.mockResolvedValueOnce({ tier: 4, via: "vision", costUsd: 0.07, slotSeconds: 1, blocked: false, attempts: [] } satisfies AcquireOutcome);
      const deps = { registry: { findApiTemplate: async () => null }, tenantId: "t", fetchHtml: async () => "", version: "test", emitAcquireMetric: () => {}, recordSpend } as unknown as ServerDeps;
      await buildAcquireRunner(deps)("https://quotes.test/");
    },
  },
  "hypercrawl_agent (dom driver)": {
    path: "agent", usd: 0.11,
    run: async (recordSpend) => {
      const c = await connect({ recordSpend, runAgent: async () => agentResult(0.11) as never });
      await c.callTool({ name: "hypercrawl_agent", arguments: { url: "https://x.test/", goal: "g" } });
    },
  },
  "hypercrawl_agent (vision driver)": {
    path: "agent", usd: 0.12,
    run: async (recordSpend) => {
      const c = await connect({ recordSpend, runVisionLoop: async () => visionResult(0.12) as never });
      await c.callTool({ name: "hypercrawl_agent", arguments: { url: "https://x.test/", goal: "g", driver: "vision" } });
    },
  },
  "hypercrawl_apply": {
    path: "apply", usd: 0.13,
    run: async (recordSpend) => {
      const c = await connect({ recordSpend, executeApplication: async () => applyResult(0.13) as never });
      await c.callTool({ name: "hypercrawl_apply", arguments: { url: "https://x.test/", profile: { fields: { name: "Ada" } } } });
    },
  },
  "REST POST /apply": {
    path: "apply", usd: 0.135,
    run: async (recordSpend) => {
      const deps = { tenantId: "t", recordSpend, executeApplication: async () => applyResult(0.135) as never } as unknown as ServerDeps;
      await runApplyWithBudget(deps, { url: "https://x.test/", profile: { fields: { name: "Ada" } } });
    },
  },
  "hypercrawl_generate (toolgen)": {
    path: "toolgen", usd: 0.14,
    run: async (recordSpend) => {
      const c = await connect({ recordSpend, generate: async (input) => { input.onUsdCost?.(0.14); return template("x.test"); } });
      await c.callTool({ name: "hypercrawl_generate", arguments: { url: "https://x.test/" } });
    },
  },
  "hypercrawl_generate_public (toolgen)": {
    path: "toolgen", usd: 0.145,
    run: async (recordSpend) => {
      const c = await connect({ recordSpend, generate: async (input) => { input.onUsdCost?.(0.145); return template("docs.test", "/a"); } });
      await c.callTool({ name: "hypercrawl_generate_public", arguments: { url: "https://docs.test/a" } });
    },
  },
  "acquire learned-extractor generation (toolgen)": {
    path: "toolgen", usd: 0.146,
    run: async (recordSpend) => {
      seams.runDataAcquire.mockImplementationOnce(async (_u: string, _o: unknown, d: { generateExtractor?: (u: string, h: string) => Promise<unknown> }) => {
        await d.generateExtractor?.("https://quotes.test/", "<main>x</main>");
        return { tier: 2, via: "extract", costUsd: 0, slotSeconds: 0, blocked: false, attempts: [] } satisfies AcquireOutcome;
      });
      const deps = {
        registry: { findApiTemplate: async () => null }, tenantId: "t", fetchHtml: async () => "", version: "test", emitAcquireMetric: () => {}, recordSpend,
        generate: async (input: { onUsdCost?: (usd: number) => void }) => { input.onUsdCost?.(0.146); return template("quotes.test"); },
      } as unknown as ServerDeps;
      await buildAcquireRunner(deps)("https://quotes.test/");
    },
  },
  "hypercrawl_search relevance judge": {
    path: "serp_judge", usd: 0.15,
    run: async (recordSpend) => {
      const server = new McpServer({ name: "t", version: "0" });
      registerSiteTools(server, {
        fetchHtml: async () => `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fhit.test%2F1">Foo Bar Hit One</a>`,
        registry: { recordRequest: async () => undefined }, tenantId: "t", recordSpend,
        serpRelevanceJudge: { assess: async () => ({ verdict: "relevant", confidence: 0.9, probabilities: { relevant: 0.9, off_topic: 0.05, needs_review: 0.05 }, costUsd: 0.15 }) },
      });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "c", version: "0" });
      await Promise.all([server.connect(a), client.connect(b)]);
      closers.push(() => client.close());
      await client.callTool({ name: "hypercrawl_search", arguments: { query: "foo bar hit" } });
    },
  },
};

describe("model spend paths all write the daily ledger", () => {
  beforeEach(() => seams.runDataAcquire.mockReset());

  it("every registered spend path has a driver (add one when you add a path)", () => {
    expect([...new Set(Object.values(DRIVERS).map((d) => d.path))].sort()).toEqual([...MODEL_SPEND_PATHS].sort());
  });

  it.each(Object.entries(DRIVERS))("%s records its model cost", async (_name, driver) => {
    const entries: SpendEntry[] = [];
    await driver.run((e) => { entries.push(e); });
    expect(entries.filter((e) => e.usd > 0)).toEqual([{ path: driver.path, usd: driver.usd, tenantId: "t" }]);
  });

  it("the quota sink writes each entry to its tenant's day", async () => {
    const q = new TenantQuotas({ defaults: limits({ usdPerDay: 1 }) });
    const sink = spendSinkFor(q);
    await sink({ path: "agent", usd: 0.25, tenantId: "a" });
    await sink({ path: "toolgen", usd: 0.5, tenantId: "a" });
    await sink({ path: "apply", usd: 0.9, tenantId: "b" });
    expect(await q.remainingUsd("a")).toBeCloseTo(0.25);
    expect(await q.remainingUsd("b")).toBeCloseTo(0.1);
  });
});

describe("the daily USD cap blocks agent and apply runs once spent", () => {
  it("clamps each run to what is left, then refuses further agent and apply runs", async () => {
    const q = new TenantQuotas({ defaults: limits({ usdPerDay: 0.5 }) });
    const configs: AgentRunConfig[] = [];
    const runAgent = vi.fn(async (cfg: AgentRunConfig) => { configs.push(cfg); return agentResult(0.3) as never; });
    const executeApplication = vi.fn(async () => applyResult(0.01) as never);
    const runVisionLoop = vi.fn(async () => visionResult(0.01) as never);
    const c = await connect({
      runAgent, executeApplication, runVisionLoop,
      spendBudget: () => q.remainingUsd("t"),
      recordSpend: spendSinkFor(q),
    });
    const call = (name: string, args: Record<string, unknown>) => c.callTool({ name, arguments: args });
    const agent = { url: "https://x.test/", goal: "g" };

    expect((await call("hypercrawl_agent", agent)).isError).toBeFalsy();
    expect(configs[0]!.guard.maxUsd).toBeCloseTo(0.5);            // default 1.0 clamped to the day
    expect((await call("hypercrawl_agent", { ...agent, maxUsd: 5 })).isError).toBeFalsy();
    expect(configs[1]!.guard.maxUsd).toBeCloseTo(0.2);            // 0.5 - 0.3 left
    expect(await q.remainingUsd("t").catch((e) => e)).toSatisfy(isQuotaExceeded);

    const refusedAgent = await call("hypercrawl_agent", agent);
    expect(refusedAgent.isError).toBe(true);
    expect(JSON.stringify(refusedAgent.content)).toContain("usd_per_day");
    const refusedVision = await call("hypercrawl_agent", { ...agent, driver: "vision" });
    expect(refusedVision.isError).toBe(true);
    const refusedApply = await call("hypercrawl_apply", { url: "https://x.test/", profile: { fields: { name: "Ada" } } });
    expect(refusedApply.isError).toBe(true);
    expect(JSON.stringify(refusedApply.content)).toContain("usd_per_day");
    expect(runAgent).toHaveBeenCalledTimes(2);
    expect(runVisionLoop).not.toHaveBeenCalled();
    expect(executeApplication).not.toHaveBeenCalled();

    // The REST /apply route shares the same gate.
    const deps = { tenantId: "t", executeApplication, spendBudget: () => q.remainingUsd("t"), recordSpend: spendSinkFor(q) } as unknown as ServerDeps;
    await expect(runApplyWithBudget(deps, { url: "https://x.test/", profile: { fields: { name: "Ada" } } })).rejects.toSatisfy(isQuotaExceeded);
    expect(executeApplication).not.toHaveBeenCalled();
  });
});
