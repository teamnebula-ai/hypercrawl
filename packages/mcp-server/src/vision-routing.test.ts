import { URL, SHIM, TOKEN, visionResult, ENV_KEYS, cases, configure } from "./routing-test-fixtures.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Registry } from "@hypercrawl/registry";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, type ServerDeps } from "./index.js";

// Keep deps.runVisionLoop absent for dispatch cases. Mock the actual loop
// exports so an explicit provider pin must control the production ternary.
const seams = vi.hoisted(() => ({
  cliVision: vi.fn(), hermesVision: vi.fn(),
  shimVision: vi.fn(), fallbackVision: vi.fn(),
  createClaudeCliComputerUseTransport: vi.fn(),
  createHermesComputerUseTransport: vi.fn(),
  createShimComputerUseTransport: vi.fn(),
  createFailoverComputerUseTransport: vi.fn(),
  runVisionLoop: vi.fn(), runHermesVisionLoop: vi.fn(),
}));
vi.mock("@hypercrawl/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hypercrawl/agent")>();
  return { ...actual,
    createClaudeCliComputerUseTransport: seams.createClaudeCliComputerUseTransport,
    createHermesComputerUseTransport: seams.createHermesComputerUseTransport,
    createShimComputerUseTransport: seams.createShimComputerUseTransport,
    createFailoverComputerUseTransport: seams.createFailoverComputerUseTransport,
    runVisionLoop: seams.runVisionLoop,
    runHermesVisionLoop: seams.runHermesVisionLoop,
  };
});

let savedEnv: Record<string, string | undefined>;
beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HYPERCRAWL_LLM = "1"; // these cases exercise the opt-in LLM defaults
  for (const fn of Object.values(seams)) fn.mockReset();
  seams.createClaudeCliComputerUseTransport.mockReturnValue(seams.cliVision);
  seams.createHermesComputerUseTransport.mockReturnValue(seams.hermesVision);
  seams.createShimComputerUseTransport.mockReturnValue(seams.shimVision);
  seams.createFailoverComputerUseTransport.mockReturnValue(seams.fallbackVision);
  seams.runVisionLoop.mockResolvedValue(visionResult);
  seams.runHermesVisionLoop.mockResolvedValue(visionResult);
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

async function callVision(args: Record<string, unknown> = {}, extra: Partial<ServerDeps> = {}) {
  const server = createServer({ registry: new Registry(), tenantId: "fixture-tenant",
    fetchHtml: async () => "", version: "test", ...extra });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "routing-test", version: "test" });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return await client.callTool({ name: "hypercrawl_agent",
      arguments: { url: URL, goal: "extract fixture data", driver: "vision", ...args } });
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}
describe("hypercrawl_agent vision provider dispatch without an injected runner", () => {
  it.each(cases)("$name", async (c) => {
    configure(c);
    const result = await callVision();
    expect(result.isError).not.toBe(true);
    if (c.route === "hermes") {
      expect(seams.runHermesVisionLoop).toHaveBeenCalledTimes(1);
      expect(seams.runVisionLoop).not.toHaveBeenCalled();
      expect(seams.runHermesVisionLoop.mock.calls[0]![0]).toMatchObject({
        hermesUrl: SHIM, hermesToken: TOKEN, model: "fixture-hermes-model" });
    } else {
      expect(seams.runVisionLoop).toHaveBeenCalledTimes(1);
      expect(seams.runHermesVisionLoop).not.toHaveBeenCalled();
      const transports = { anthropic: undefined, "claude-cli": seams.cliVision,
        hermes: seams.hermesVision, shim: seams.fallbackVision };
      expect(seams.runVisionLoop.mock.calls[0]![0].transport).toBe(transports[c.route]);
    }
  });

  it("uses the native image transport for an explicitly native endpoint", async () => {
    configure({ name: "native Codex", pin: "hermes", url: true, route: "hermes" });
    vi.stubEnv("HERMES_LLM_API", "native");
    try {
      const result = await callVision();
      expect(result.isError).not.toBe(true);
      expect(seams.runVisionLoop).toHaveBeenCalledWith(expect.objectContaining({ transport: seams.hermesVision }));
      expect(seams.runHermesVisionLoop).not.toHaveBeenCalled();
      expect(seams.createClaudeCliComputerUseTransport).not.toHaveBeenCalled();
      expect(seams.createFailoverComputerUseTransport).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("surfaces native vision failure without falling back to another provider", async () => {
    configure({ name: "native Codex", pin: "hermes", url: true, route: "hermes" });
    vi.stubEnv("HERMES_LLM_API", "native");
    seams.runVisionLoop.mockRejectedValue(new Error("native endpoint unavailable"));
    try {
      const result = await callVision();
      expect(result.isError).toBe(true);
      expect(seams.runHermesVisionLoop).not.toHaveBeenCalled();
      expect(seams.createClaudeCliComputerUseTransport).not.toHaveBeenCalled();
      expect(seams.createFailoverComputerUseTransport).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("keeps an injected vision runner ahead of both real loops", async () => {
    configure({ name: "Hermes", pin: "hermes", url: true, route: "hermes" });
    const injected = vi.fn(async () => visionResult);
    await callVision({}, { runVisionLoop: injected });
    expect(injected).toHaveBeenCalledTimes(1);
    expect(injected).toHaveBeenCalledWith(expect.objectContaining({ transport: seams.hermesVision, url: URL }));
    expect(seams.runVisionLoop).not.toHaveBeenCalled();
    expect(seams.runHermesVisionLoop).not.toHaveBeenCalled();
  });

  it("retains explicit step/budget/browser config and the shim fallback transport", async () => {
    configure({ name: "shim", pin: "shim", dom: "hermes", url: true, route: "shim" });
    const result = await callVision({ maxSteps: 7, maxUsd: 0.3, backend: "puppeteer", headless: false });
    expect(seams.runVisionLoop).toHaveBeenCalledWith(expect.objectContaining({ goal: "extract fixture data",
      url: URL, maxSteps: 7, maxUsd: 0.3, backend: "puppeteer", headless: false,
      transport: seams.fallbackVision }));
    expect(seams.runHermesVisionLoop).not.toHaveBeenCalled();
    expect(result.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "text", text: expect.stringContaining('"finalText": "fixture data"') }),
    ]));
  });

  it("retains conservative default step and dollar caps", async () => {
    await callVision();
    expect(seams.runVisionLoop.mock.calls[0]![0]).toMatchObject({ maxSteps: 25, maxUsd: 1 });
  });
});
