import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentModel, PageDriver } from "@hypercrawl/agent";

// `hypercrawl agent` / `hypercrawl generate` must refuse before opening Chromium
// (or fetching the page) when the LLM rungs are off or no model is configured.
const seams = vi.hoisted(() => ({ withDrivablePage: vi.fn(), getSession: vi.fn(), modelCalled: vi.fn() }));
// No test here may reach a model: the SDK is replaced by one that fails deterministically
// (no network), and every construction or call is recorded.
vi.mock("@anthropic-ai/sdk", () => {
  class Anthropic {
    messages = { create: (..._args: unknown[]) => { seams.modelCalled("messages.create"); throw new Error("model called in a precheck test"); } };
    constructor() { seams.modelCalled("new Anthropic"); }
  }
  return { default: Anthropic, Anthropic };
});
vi.mock("@hypercrawl/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hypercrawl/core")>();
  return { ...actual, withDrivablePage: seams.withDrivablePage };
});
vi.mock("@hypercrawl/registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hypercrawl/registry")>();
  return { ...actual, getSession: seams.getSession };
});

const { agentCmd, generateCmd } = await import("./commands.js");

beforeEach(() => {
  seams.withDrivablePage.mockReset();
  seams.getSession.mockReset();
  seams.modelCalled.mockReset();
  seams.getSession.mockResolvedValue(null);
  seams.withDrivablePage.mockRejectedValue(new Error("browser opened"));
});

const URL = "https://fixture.invalid/";

describe("hypercrawl agent precheck", () => {
  it("fails before Chromium with HYPERCRAWL_LLM unset, even with a key", async () => {
    await expect(agentCmd({ ANTHROPIC_API_KEY: "sk-fixture" }, URL, { goal: "g" })).rejects.toThrow(/HYPERCRAWL_LLM=1/);
    expect(seams.withDrivablePage).not.toHaveBeenCalled();
    expect(seams.modelCalled).not.toHaveBeenCalled();
    expect(seams.getSession).not.toHaveBeenCalled();
  });

  it("fails before Chromium with HYPERCRAWL_LLM=1 and no model credential", async () => {
    await expect(agentCmd({ HYPERCRAWL_LLM: "1" }, URL, { goal: "g" })).rejects.toThrow(/ANTHROPIC_API_KEY is required/);
    expect(seams.withDrivablePage).not.toHaveBeenCalled();
  });

  it("opens the browser once a model is configured and the rungs are on", async () => {
    await expect(agentCmd({ HYPERCRAWL_LLM: "1", ANTHROPIC_API_KEY: "sk-fixture" }, URL, { goal: "g" }))
      .rejects.toThrow("browser opened");
    expect(seams.withDrivablePage).toHaveBeenCalledTimes(1);
  });

  it("an injected model and driver are an explicit opt-in", async () => {
    const model: AgentModel = { async step() {
      return { text: "", toolCalls: [{ id: "1", name: "finish", input: { data: { ok: 1 } } }], stopReason: "tool_use", usdCost: 0 };
    } };
    const driver = {
      async navigate() { return {}; }, async readPage() { return { url: URL, title: "", markdown: "", elements: [] }; },
      currentUrl() { return URL; },
    } as unknown as PageDriver;
    const out = await agentCmd({}, URL, { goal: "g", model, driver });
    expect(JSON.parse(out)).toMatchObject({ stoppedReason: "finished" });
    expect(seams.withDrivablePage).not.toHaveBeenCalled();
  });
});

describe("hypercrawl generate precheck", () => {
  it("refuses before fetching with HYPERCRAWL_LLM unset, even with a key", async () => {
    const fetchHtml = vi.fn(async () => "<html></html>");
    const out = await generateCmd({ ANTHROPIC_API_KEY: "sk-fixture" }, URL, { fetchHtml });
    expect(out).toContain("HYPERCRAWL_LLM=1");
    expect(fetchHtml).not.toHaveBeenCalled();
    expect(seams.modelCalled).not.toHaveBeenCalled();
  });

  it("keeps the missing-model message with HYPERCRAWL_LLM=1 and no credential", async () => {
    const fetchHtml = vi.fn(async () => "<html></html>");
    const out = await generateCmd({ HYPERCRAWL_LLM: "1" }, URL, { fetchHtml });
    expect(out).toContain("ANTHROPIC_API_KEY");
    expect(fetchHtml).not.toHaveBeenCalled();
  });
});

describe("precheck tests stay offline", () => {
  it("a regressed generate gate hits the stub SDK, not the network", async () => {
    // Simulates the gate regressing: rungs on with a key, so toolgen builds its client.
    const fetchHtml = vi.fn(async () => "<html><body>x</body></html>");
    await expect(generateCmd({ HYPERCRAWL_LLM: "1", ANTHROPIC_API_KEY: "sk-fixture" }, URL, { fetchHtml }))
      .rejects.toThrow("model called in a precheck test");
    expect(seams.modelCalled).toHaveBeenCalledWith("messages.create");
  });
});
