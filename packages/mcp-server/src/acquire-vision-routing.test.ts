import { URL, SHIM, TOKEN, visionResult, ENV_KEYS, cases, configure, type Provider } from "./routing-test-fixtures.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcquireOutcome, RemainingBudget } from "@hypercrawl/core";
import type { Registry } from "@hypercrawl/registry";
import type { DataAcquireDeps } from "./acquire-tool.js";
import { buildAcquireRunner, type ServerDeps } from "./index.js";

// Factory and loop seams only. The synthetic ladder invokes the two deep
// callbacks without reaching HTTP, browser, database, CLI or provider code.
const seams = vi.hoisted(() => ({
  cliVision: vi.fn(), cliSom: vi.fn(), hermesVision: vi.fn(), hermesSom: vi.fn(),
  shimVision: vi.fn(), shimSom: vi.fn(), fallbackVision: vi.fn(), fallbackSom: vi.fn(),
  createClaudeCliComputerUseTransport: vi.fn(), createClaudeCliSomTransport: vi.fn(),
  createHermesComputerUseTransport: vi.fn(), createHermesSomTransport: vi.fn(),
  createShimComputerUseTransport: vi.fn(), createShimSomTransport: vi.fn(),
  createFailoverComputerUseTransport: vi.fn(), createFailoverSomTransport: vi.fn(),
  runVisionLoop: vi.fn(), runHermesVisionLoop: vi.fn(), runSomRungReal: vi.fn(),
  runDataAcquire: vi.fn(),
}));
vi.mock("@hypercrawl/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hypercrawl/agent")>();
  return { ...actual,
    createClaudeCliComputerUseTransport: seams.createClaudeCliComputerUseTransport,
    createClaudeCliSomTransport: seams.createClaudeCliSomTransport,
    createHermesComputerUseTransport: seams.createHermesComputerUseTransport,
    createHermesSomTransport: seams.createHermesSomTransport,
    createShimComputerUseTransport: seams.createShimComputerUseTransport,
    createShimSomTransport: seams.createShimSomTransport,
    createFailoverComputerUseTransport: seams.createFailoverComputerUseTransport,
    createFailoverSomTransport: seams.createFailoverSomTransport,
    runVisionLoop: seams.runVisionLoop,
    runHermesVisionLoop: seams.runHermesVisionLoop,
    runSomRungReal: seams.runSomRungReal,
  };
});
vi.mock("./acquire-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./acquire-tool.js")>();
  return { ...actual, runDataAcquire: seams.runDataAcquire };
});

const outcome: AcquireOutcome = { tier: 5, via: "vision", data: { fixture: true },
  costUsd: 0, slotSeconds: 0, blocked: false, attempts: [] };
let savedEnv: Record<string, string | undefined>;
let remaining: RemainingBudget | undefined;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HYPERCRAWL_LLM = "1"; // these cases exercise the opt-in LLM defaults
  remaining = { maxUsd: 0.17, maxSlotSeconds: 3 };
  for (const fn of Object.values(seams)) fn.mockReset();
  seams.createClaudeCliComputerUseTransport.mockReturnValue(seams.cliVision);
  seams.createClaudeCliSomTransport.mockReturnValue(seams.cliSom);
  seams.createHermesComputerUseTransport.mockReturnValue(seams.hermesVision);
  seams.createHermesSomTransport.mockReturnValue(seams.hermesSom);
  seams.createShimComputerUseTransport.mockReturnValue(seams.shimVision);
  seams.createShimSomTransport.mockReturnValue(seams.shimSom);
  seams.createFailoverComputerUseTransport.mockReturnValue(seams.fallbackVision);
  seams.createFailoverSomTransport.mockReturnValue(seams.fallbackSom);
  seams.runVisionLoop.mockResolvedValue(visionResult);
  seams.runHermesVisionLoop.mockResolvedValue(visionResult);
  seams.runSomRungReal.mockResolvedValue({ kind: "fallthrough", reason: "synthetic next rung", steps: 0 });
  seams.runDataAcquire.mockImplementation(async (url: string, _opts: unknown, deps: DataAcquireDeps) => {
    await deps.runSom?.(url);
    await deps.runVision?.(url, remaining);
    return outcome;
  });
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function dependencies(extra: Partial<ServerDeps> = {}): ServerDeps {
  return { registry: { findApiTemplate: vi.fn(async () => null) } as unknown as Registry,
    tenantId: "fixture-tenant", fetchHtml: async () => "", version: "test",
    emitAcquireMetric: vi.fn(), ...extra };
}
function expectFactories(route: Provider) {
  const used = route === "claude-cli" || route === "shim";
  for (const [factories, count] of [
    [[seams.createClaudeCliComputerUseTransport, seams.createClaudeCliSomTransport], used ? 1 : 0],
    [[seams.createHermesComputerUseTransport, seams.createHermesSomTransport], route === "hermes" ? 1 : 0],
    [[seams.createShimComputerUseTransport, seams.createShimSomTransport,
      seams.createFailoverComputerUseTransport, seams.createFailoverSomTransport], route === "shim" ? 1 : 0],
  ] as const) for (const factory of factories) expect(factory).toHaveBeenCalledTimes(count);
  if (used) {
    expect(seams.createClaudeCliComputerUseTransport).toHaveBeenCalledWith(expect.objectContaining({ model: "fixture-cli-model" }));
    expect(seams.createClaudeCliSomTransport).toHaveBeenCalledWith(expect.objectContaining({ model: "fixture-cli-model" }));
  }
  if (route === "hermes") {
    const opts = { baseUrl: SHIM, token: TOKEN, model: "fixture-hermes-model" };
    expect(seams.createHermesComputerUseTransport).toHaveBeenCalledWith(expect.objectContaining(opts));
    expect(seams.createHermesSomTransport).toHaveBeenCalledWith(expect.objectContaining(opts));
  }
  if (route === "shim") {
    expect(seams.createShimComputerUseTransport).toHaveBeenCalledWith(expect.objectContaining({ url: SHIM, token: TOKEN }));
    expect(seams.createShimSomTransport).toHaveBeenCalledWith(expect.objectContaining({ url: SHIM, token: TOKEN }));
    expect(seams.createFailoverComputerUseTransport).toHaveBeenCalledWith(expect.objectContaining({ primary: seams.shimVision, fallback: seams.cliVision }));
    expect(seams.createFailoverSomTransport).toHaveBeenCalledWith(expect.objectContaining({ primary: seams.shimSom, fallback: seams.cliSom }));
  }
}

describe("acquire deep-rung provider wiring", () => {
  it.each(cases)("$name", async (c) => {
    configure(c);
    await buildAcquireRunner(dependencies())(URL);
    expect(seams.runSomRungReal).toHaveBeenCalledTimes(1);
    expect(seams.runVisionLoop).toHaveBeenCalledTimes(1);
    expect(seams.runHermesVisionLoop).not.toHaveBeenCalled();
    const vision = seams.runVisionLoop.mock.calls[0]![0];
    const som = seams.runSomRungReal.mock.calls[0]![0];
    const transports = { anthropic: [undefined, undefined], "claude-cli": [seams.cliVision, seams.cliSom],
      hermes: [seams.hermesVision, seams.hermesSom], shim: [seams.fallbackVision, seams.fallbackSom] };
    expect(vision.transport).toBe(transports[c.route][0]);
    expect(som.transport).toBe(transports[c.route][1]);
    expectFactories(c.route);
  });

  it("threads remaining vision budget and browser config while retaining top-level ladder caps", async () => {
    configure({ name: "shim", pin: "shim", url: true, route: "shim" });
    const deps = dependencies();
    await buildAcquireRunner(deps)(URL, { needle: "fixture", maxUsd: 0.9, maxSlotSeconds: 20,
      backend: "puppeteer", headless: false });
    expect(seams.runVisionLoop).toHaveBeenCalledWith(expect.objectContaining({ url: URL,
      maxUsd: 0.17, maxSteps: 25, backend: "puppeteer", headless: false,
      transport: seams.fallbackVision, goal: expect.stringContaining('matching "fixture"') }));
    expect(seams.runSomRungReal).toHaveBeenCalledWith(expect.objectContaining({ url: URL,
      backend: "puppeteer", headless: false, transport: seams.fallbackSom }));
    expect(seams.runDataAcquire.mock.calls[0]![2]).toMatchObject({ maxUsd: 0.9, maxSlotSeconds: 20 });
    expect(deps.registry.findApiTemplate).toHaveBeenCalledWith("fixture-tenant", "fixture.invalid", "/page");
    expect(deps.emitAcquireMetric).toHaveBeenCalledTimes(1);
  });

  it("uses the supplied full cap only when no remaining vision cap is available", async () => {
    remaining = undefined;
    await buildAcquireRunner(dependencies())(URL, { maxUsd: 0.6 });
    expect(seams.runVisionLoop.mock.calls[0]![0].maxUsd).toBe(0.6);
  });

  it("keeps the injected vision runner ahead of real loops without bypassing transport config", async () => {
    configure({ name: "CLI", pin: "claude-cli", dom: "hermes", url: true, route: "claude-cli" });
    const injected = vi.fn(async () => visionResult);
    await buildAcquireRunner(dependencies({ runVisionLoop: injected }))(URL);
    expect(injected).toHaveBeenCalledWith(expect.objectContaining({ transport: seams.cliVision, maxUsd: 0.17 }));
    expect(seams.runVisionLoop).not.toHaveBeenCalled();
    expect(seams.runHermesVisionLoop).not.toHaveBeenCalled();
  });
});
