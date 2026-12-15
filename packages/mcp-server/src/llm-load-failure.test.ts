import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcquireOutcome } from "@hypercrawl/core";
import type { Registry } from "@hypercrawl/registry";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { DataAcquireDeps } from "./acquire-tool.js";
import { buildAcquireRunner, createServer, type ServerDeps } from "./index.js";

// With HYPERCRAWL_LLM=1 but the LLM module failing to load, an injected vision
// runner is an explicit seam and must still run, as the agent and SoM seams do.
const seams = vi.hoisted(() => ({ runDataAcquire: vi.fn() }));
vi.mock("./acquire-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./acquire-tool.js")>();
  return { ...actual, runDataAcquire: seams.runDataAcquire };
});
vi.mock("./llm-rungs.js", () => {
  throw new Error("llm module failed to load (fixture)");
});

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.HYPERCRAWL_LLM;
  process.env.HYPERCRAWL_LLM = "1";
});
afterEach(() => {
  if (saved === undefined) delete process.env.HYPERCRAWL_LLM;
  else process.env.HYPERCRAWL_LLM = saved;
});

const visionResult = { stoppedReason: "end_turn" as const, steps: 1, usdSpent: 0, finalUrl: "", finalText: "x", transcript: [] };

function deps(extra: Partial<ServerDeps> = {}): ServerDeps {
  return {
    registry: { findApiTemplate: vi.fn(async () => null), findByDomain: vi.fn(async () => []) } as unknown as Registry,
    tenantId: "fixture-tenant", fetchHtml: async () => "", version: "test", emitAcquireMetric: vi.fn(),
    ...extra,
  };
}

describe("HYPERCRAWL_LLM=1 with the LLM module failing to load", () => {
  it("the acquire vision rung still calls an injected vision runner", async () => {
    const actual = await vi.importActual<typeof import("./acquire-tool.js")>("./acquire-tool.js");
    seams.runDataAcquire.mockImplementation(async (url: string, opts: { needle?: string }, d: DataAcquireDeps) =>
      actual.runDataAcquire(url, opts, {
        runWaterfall: async () => ({ source: "markdown", markdown: "boilerplate" }),
        runSpecialist: async () => null,
        runExtract: async () => null,
        ...(d.runVision ? { runVision: d.runVision } : {}),
        maxUsd: 0.5,
      }));
    const runVisionLoop = vi.fn(async () => visionResult);
    const outcome: AcquireOutcome = await buildAcquireRunner(deps({ runVisionLoop }))("https://fixture.invalid/page");
    expect(runVisionLoop).toHaveBeenCalledTimes(1);
    const vision = outcome.attempts.find((a) => a.tier === 5);
    expect(vision?.reason ?? "").not.toMatch(/failed to load/);
  });

  it("hypercrawl_agent driver=vision still calls an injected vision runner", async () => {
    const runVisionLoop = vi.fn(async () => visionResult);
    const server = createServer(deps({ runVisionLoop }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "llm-load-failure", version: "test" });
    try {
      await Promise.all([server.connect(st), client.connect(ct)]);
      const res = await client.callTool({ name: "hypercrawl_agent",
        arguments: { url: "https://fixture.invalid/", goal: "g", driver: "vision" } });
      expect(res.isError).toBeFalsy();
      expect(runVisionLoop).toHaveBeenCalledTimes(1);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
