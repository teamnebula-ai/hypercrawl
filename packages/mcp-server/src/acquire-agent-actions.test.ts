import { describe, expect, it, vi } from "vitest";
import type { AcquireOutcome } from "@hypercrawl/core";
import type { AgentResult, AgentRunConfig } from "@hypercrawl/agent";
import type { Registry } from "@hypercrawl/registry";
import type { DataAcquireDeps } from "./acquire-tool.js";
import { buildAcquireRunner, type ServerDeps } from "./index.js";

// The acquire ladder's DOM-agent rung serves a DATA intent: it must run with the
// read-only action set (no type/click/key/solve_captcha).
const seams = vi.hoisted(() => ({ runDataAcquire: vi.fn() }));
vi.mock("./acquire-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./acquire-tool.js")>();
  return { ...actual, runDataAcquire: seams.runDataAcquire };
});

const outcome: AcquireOutcome = { tier: 3, via: "none", costUsd: 0, slotSeconds: 0, blocked: true, attempts: [] };
const agentResult = {
  data: undefined, transcript: [], finalUrl: "", finalMarkdown: "", stoppedReason: "timeout", steps: 0, usdSpent: 0,
} as AgentResult;

describe("acquire agent rung: read-only actions for the data intent", () => {
  it("passes the read-only allowlist to the agent", async () => {
    let seen: AgentRunConfig | undefined;
    seams.runDataAcquire.mockImplementation(async (url: string, _o: unknown, deps: DataAcquireDeps) => {
      await deps.runAgent?.(url, undefined);
      return outcome;
    });
    const deps = {
      registry: { findApiTemplate: vi.fn(async () => null) } as unknown as Registry,
      tenantId: "fixture-tenant", fetchHtml: async () => "", version: "test", emitAcquireMetric: vi.fn(),
      runAgent: async (cfg: AgentRunConfig) => { seen = cfg; return agentResult; },
    } as unknown as ServerDeps;
    await buildAcquireRunner(deps)("https://quotes.test/");
    expect(seen?.guard.allowActions).toEqual(["navigate", "read_page", "scroll", "screenshot", "finish"]);
    for (const mutating of ["click", "type", "key", "solve_captcha"]) {
      expect(seen?.guard.allowActions).not.toContain(mutating);
    }
  });
});
