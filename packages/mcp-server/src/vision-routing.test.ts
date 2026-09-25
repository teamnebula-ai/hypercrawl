import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Registry } from "@hypercrawl/registry";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./index.js";

// The hypercrawl_agent driver:"vision" path picks between the real Anthropic
// Computer Use loop and the real Hermes vision loop via useHermesVision(process.env)
// when no deps.runVisionLoop is injected (see index.ts). Every other vision test in
// this package injects deps.runVisionLoop, which short-circuits before that ternary
// is ever reached — so this file mocks the two REAL loop functions from
// @hypercrawl/agent to prove the routing itself (not just the config wiring) is correct.
const { runVisionLoop, runHermesVisionLoop } = vi.hoisted(() => ({
  runVisionLoop: vi.fn(),
  runHermesVisionLoop: vi.fn(),
}));

vi.mock("@hypercrawl/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hypercrawl/agent")>();
  return { ...actual, runVisionLoop, runHermesVisionLoop };
});

async function connectedClient() {
  const server = createServer({ registry: new Registry(), tenantId: "local", fetchHtml: async () => "", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

const visionResult = {
  stoppedReason: "end_turn" as const,
  steps: 1,
  usdSpent: 0,
  finalUrl: "https://example.com/",
  finalText: "done",
  transcript: [],
};

const ENV_KEYS = ["HYPERCRAWL_LLM_PROVIDER", "HERMES_LLM_URL", "HERMES_LLM_TOKEN", "HERMES_LLM_MODEL"] as const;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  runVisionLoop.mockReset().mockResolvedValue(visionResult);
  runHermesVisionLoop.mockReset().mockResolvedValue(visionResult);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("hypercrawl_agent driver:'vision' real routing (no injected deps.runVisionLoop)", () => {
  it("stays on the real Anthropic loop when Hermes is not configured", async () => {
    const client = await connectedClient();
    await client.callTool({
      name: "hypercrawl_agent",
      arguments: { url: "https://example.com/", goal: "look around", driver: "vision" },
    });
    expect(runVisionLoop).toHaveBeenCalledTimes(1);
    expect(runHermesVisionLoop).not.toHaveBeenCalled();
  });

  it("routes to the real Hermes loop when HYPERCRAWL_LLM_PROVIDER + HERMES_LLM_URL are set", async () => {
    process.env.HYPERCRAWL_LLM_PROVIDER = "hermes";
    process.env.HERMES_LLM_URL = "http://localhost:9999";
    const client = await connectedClient();
    await client.callTool({
      name: "hypercrawl_agent",
      arguments: { url: "https://example.com/", goal: "look around", driver: "vision" },
    });
    expect(runHermesVisionLoop).toHaveBeenCalledTimes(1);
    expect(runVisionLoop).not.toHaveBeenCalled();
    expect(runHermesVisionLoop.mock.calls[0]![0]).toMatchObject({ hermesUrl: "http://localhost:9999" });
  });
});
