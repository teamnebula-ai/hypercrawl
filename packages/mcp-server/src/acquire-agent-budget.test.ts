import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AcquireOutcome, RemainingBudget } from "@hypercrawl/core";
import type { AgentResult, AgentRunConfig } from "@hypercrawl/agent";
import type { Registry } from "@hypercrawl/registry";
import type { DataAcquireDeps } from "./acquire-tool.js";
import { buildAcquireRunner, type ServerDeps } from "./index.js";

// Only the ladder seam is replaced: it calls the real agent-rung runner with a
// chosen remaining budget, and deps.runAgent records the config it is given.
const seams = vi.hoisted(() => ({ runDataAcquire: vi.fn() }));
vi.mock("./acquire-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./acquire-tool.js")>();
  return { ...actual, runDataAcquire: seams.runDataAcquire };
});

const outcome: AcquireOutcome = { tier: 3, via: "none", costUsd: 0, slotSeconds: 0, blocked: true, attempts: [] };
const agentResult = {
  data: undefined, transcript: [], finalUrl: "", finalMarkdown: "", stoppedReason: "timeout", steps: 0, usdSpent: 0,
} as AgentResult;

async function agentConfigFor(remaining: RemainingBudget | undefined): Promise<AgentRunConfig> {
  let seen: AgentRunConfig | undefined;
  seams.runDataAcquire.mockImplementation(async (url: string, _o: unknown, deps: DataAcquireDeps) => {
    await deps.runAgent?.(url, remaining);
    return outcome;
  });
  const deps = {
    registry: { findApiTemplate: vi.fn(async () => null) } as unknown as Registry,
    tenantId: "fixture-tenant", fetchHtml: async () => "", version: "test", emitAcquireMetric: vi.fn(),
    runAgent: async (cfg: AgentRunConfig) => { seen = cfg; return agentResult; },
  } as unknown as ServerDeps;
  await buildAcquireRunner(deps)("https://quotes.test/");
  if (!seen) throw new Error("agent rung did not run");
  return seen;
}

describe("acquire agent rung: maxSlotSeconds bounds the run", () => {
  beforeEach(() => {
    seams.runDataAcquire.mockReset();
  });

  it("caps the agent timeout at the slot-seconds left", async () => {
    const cfg = await agentConfigFor({ maxSlotSeconds: 60 });
    expect(cfg.guard.timeoutMs).toBe(60_000);
  });

  it("keeps the default timeout when no slot budget was set", async () => {
    const cfg = await agentConfigFor(undefined);
    expect(cfg.guard.timeoutMs).toBe(300_000);
  });
});
