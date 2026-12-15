import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcquireOutcome } from "@hypercrawl/core";
import type { Registry } from "@hypercrawl/registry";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { DataAcquireDeps } from "./acquire-tool.js";
import { buildAcquireRunner, createServer, type ServerDeps } from "./index.js";

// HYPERCRAWL_LLM is off by default. With it off, the acquire ladder's LLM rungs
// (agent 3, SoM 4, vision 5) must record exactly what a no-key run records today
// (skip, $0, nothing learned) without loading the LLM package, without holding a
// browser slot, and without reaching the claude-cli transport.
const seams = vi.hoisted(() => ({
  runDataAcquire: vi.fn(),
  gate: vi.fn(),
  agentTouched: vi.fn(),
}));
vi.mock("./acquire-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./acquire-tool.js")>();
  return { ...actual, runDataAcquire: seams.runDataAcquire };
});
vi.mock("./browser-gate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./browser-gate.js")>();
  return {
    ...actual,
    withBrowserContext: (kind: string, tenant: string, fn: () => Promise<unknown>) => {
      seams.gate(kind, tenant);
      return actual.withBrowserContext(kind as never, tenant, fn as never);
    },
  };
});
vi.mock("@hypercrawl/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hypercrawl/agent")>();
  const touched = (name: string) => (..._args: unknown[]) => {
    seams.agentTouched(name);
    throw new Error(`LLM code reached: ${name}`);
  };
  return {
    ...actual,
    runAgent: touched("runAgent"),
    resolveAgentModel: touched("resolveAgentModel"),
    runVisionLoop: touched("runVisionLoop"),
    runHermesVisionLoop: touched("runHermesVisionLoop"),
    runSomRungReal: touched("runSomRungReal"),
    createClaudeCliComputerUseTransport: touched("createClaudeCliComputerUseTransport"),
    createClaudeCliSomTransport: touched("createClaudeCliSomTransport"),
    createHermesComputerUseTransport: touched("createHermesComputerUseTransport"),
    createHermesSomTransport: touched("createHermesSomTransport"),
    createShimComputerUseTransport: touched("createShimComputerUseTransport"),
    createShimSomTransport: touched("createShimSomTransport"),
  };
});

const KEYS = ["HYPERCRAWL_LLM", "HYPERCRAWL_VISION_PROVIDER", "HYPERCRAWL_LLM_PROVIDER", "ANTHROPIC_API_KEY",
  "HERMES_LLM_URL", "DATABASE_URL", "APP_DATABASE_URL"] as const;
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  for (const fn of Object.values(seams)) fn.mockReset();
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function deps(extra: Partial<ServerDeps> = {}): ServerDeps {
  return {
    registry: { findApiTemplate: vi.fn(async () => null), findByDomain: vi.fn(async () => []) } as unknown as Registry,
    tenantId: "fixture-tenant", fetchHtml: async () => "", version: "test", emitAcquireMetric: vi.fn(),
    ...extra,
  };
}

/** Run the real ladder (core acquire via the real runDataAcquire) over the runner's own LLM rungs. */
async function ladderWithServerRungs(extra: Partial<ServerDeps> = {}): Promise<AcquireOutcome> {
  const actual = await vi.importActual<typeof import("./acquire-tool.js")>("./acquire-tool.js");
  seams.runDataAcquire.mockImplementation(async (url: string, opts: { needle?: string }, d: DataAcquireDeps) =>
    actual.runDataAcquire(url, opts, {
      runWaterfall: async () => ({ source: "markdown", markdown: "boilerplate" }),
      runSpecialist: async () => null,
      runExtract: async () => null,
      ...(d.runAgent ? { runAgent: d.runAgent } : {}),
      ...(d.runSom ? { runSom: d.runSom } : {}),
      ...(d.runVision ? { runVision: d.runVision } : {}),
      maxUsd: 0.5,
    }));
  return buildAcquireRunner(deps(extra))("https://fixture.invalid/page");
}

describe("HYPERCRAWL_LLM off (default): acquire ladder LLM rungs", () => {
  it("records agent and vision as error skips and SoM as a plain skip, all at $0", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-fixture"; // a key alone no longer turns the rungs on
    const outcome = await ladderWithServerRungs();
    const byTier = Object.fromEntries(outcome.attempts.map((a) => [a.tier, a]));
    expect(byTier[3]).toMatchObject({ via: "skip", ok: false, costUsd: 0, slotSeconds: 0 });
    expect(byTier[3]!.reason).toMatch(/^error: .*HYPERCRAWL_LLM=1/);
    expect(byTier[4]).toMatchObject({ via: "skip", ok: false, costUsd: 0, slotSeconds: 0 });
    expect(byTier[4]!.reason ?? "").not.toMatch(/^error:/);
    expect(byTier[5]).toMatchObject({ via: "skip", ok: false, costUsd: 0, slotSeconds: 0 });
    expect(byTier[5]!.reason).toMatch(/^error: .*HYPERCRAWL_LLM=1/);
    expect(outcome.blocked).toBe(true);
    expect(outcome.costUsd).toBe(0);
  });

  it("never loads LLM code and never takes an agent browser slot", async () => {
    await ladderWithServerRungs();
    expect(seams.agentTouched).not.toHaveBeenCalled();
    expect(seams.gate).not.toHaveBeenCalledWith("agent", expect.anything());
  });

  it("does not build the claude-cli transport even when pinned, also for an injected vision runner", async () => {
    process.env.HYPERCRAWL_VISION_PROVIDER = "claude-cli";
    const injected = vi.fn(async () => ({ stoppedReason: "end_turn" as const, steps: 1, usdSpent: 0,
      finalUrl: "", finalText: "x", transcript: [] }));
    await ladderWithServerRungs({ runVisionLoop: injected });
    expect(seams.agentTouched).not.toHaveBeenCalled();
    expect(injected).toHaveBeenCalledTimes(1);
    expect((injected.mock.calls[0] as unknown[])[0]).not.toHaveProperty("transport");
  });

  it("still runs injected LLM runners (explicit seams win over the default)", async () => {
    const runAgent = vi.fn(async () => ({ data: undefined, transcript: [], finalUrl: "", finalMarkdown: "",
      stoppedReason: "timeout" as const, steps: 0, usdSpent: 0 }));
    await ladderWithServerRungs({ runAgent: runAgent as never });
    expect(runAgent).toHaveBeenCalledTimes(1);
  });
});

describe("HYPERCRAWL_LLM=1: the same no-key outcomes come from the loaded LLM module", () => {
  it("records agent and vision as error skips with today's precheck text", async () => {
    process.env.HYPERCRAWL_LLM = "1";
    const actualAgent = await vi.importActual<typeof import("@hypercrawl/agent")>("@hypercrawl/agent");
    const outcome = await ladderWithServerRungs();
    const byTier = Object.fromEntries(outcome.attempts.map((a) => [a.tier, a]));
    expect(byTier[3]).toMatchObject({ via: "skip", ok: false, costUsd: 0 });
    expect(byTier[3]!.reason).toBe(`error: ${actualAgent.agentModelUnavailable({})}`);
  });
});

describe("hypercrawl_agent with HYPERCRAWL_LLM off", () => {
  async function callAgent(args: Record<string, unknown>) {
    const server = createServer({ ...deps(), registry: deps().registry });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "llm-optin", version: "test" });
    try {
      await Promise.all([server.connect(st), client.connect(ct)]);
      return await client.callTool({ name: "hypercrawl_agent", arguments: { url: "https://fixture.invalid/", goal: "g", ...args } });
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  }

  it.each(["dom", "vision"])("driver=%s fails with the opt-in message before any browser opens", async (driver) => {
    process.env.HYPERCRAWL_VISION_PROVIDER = "claude-cli";
    process.env.ANTHROPIC_API_KEY = "sk-fixture";
    const res = await callAgent({ driver });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("HYPERCRAWL_LLM=1");
    expect(seams.agentTouched).not.toHaveBeenCalled();
    expect(seams.gate).not.toHaveBeenCalled();
  });
});

describe("hypercrawl_agent driver=dom on a LinkedIn URL with HYPERCRAWL_LLM off", () => {
  it("keeps the LinkedIn profile message (a keyless check) instead of the opt-in message", async () => {
    const { LINKEDIN_PROFILE_REQUIRED } = await import("@hypercrawl/core");
    const server = createServer(deps());
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "llm-optin-linkedin", version: "test" });
    try {
      await Promise.all([server.connect(st), client.connect(ct)]);
      const res = await client.callTool({ name: "hypercrawl_agent",
        arguments: { url: "https://www.linkedin.com/in/fixture", goal: "g", driver: "dom" } });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.content)).toContain(JSON.stringify(LINKEDIN_PROFILE_REQUIRED).slice(1, 40));
      expect(seams.gate).not.toHaveBeenCalled();
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
