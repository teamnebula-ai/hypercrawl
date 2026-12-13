import { describe, it, expect, vi } from "vitest";
import { createClaudeCliClient, createFailoverLlmClient } from "./chain.js";
import { resolveToolgenClient } from "./provider.js";

describe("createFailoverLlmClient", () => {
  it("fails over, latches (dead leg paid once), and rethrows the PRIMARY error when both die", async () => {
    const primary = { complete: vi.fn().mockRejectedValue(new Error("primary down")) };
    const fallback = { complete: vi.fn().mockResolvedValue("ok") };
    const c = createFailoverLlmClient({ primary, fallback });

    expect(await c.complete("x")).toBe("ok");
    expect(await c.complete("y")).toBe("ok");
    expect(primary.complete).toHaveBeenCalledTimes(1);
    expect(fallback.complete).toHaveBeenCalledTimes(2);

    const both = createFailoverLlmClient({
      primary: { complete: vi.fn().mockRejectedValue(new Error("primary down")) },
      fallback: { complete: vi.fn().mockRejectedValue(new Error("fallback down")) },
    });
    await expect(both.complete("x")).rejects.toThrow("primary down");
  });
});

describe("createClaudeCliClient", () => {
  it("delegates to the exec seam", async () => {
    const exec = vi.fn().mockResolvedValue("out");
    expect(await createClaudeCliClient({ exec }).complete("p")).toBe("out");
    expect(exec).toHaveBeenCalledWith("p");
  });

  it("forwards cancellation to the CLI execution seam", async () => {
    const controller = new AbortController();
    const exec = vi.fn(async (_prompt: string, signal?: AbortSignal) => {
      if (signal?.aborted) throw signal.reason;
      return "out";
    });
    controller.abort(new Error("stop CLI"));

    await expect(createClaudeCliClient({ exec }).complete("p", controller.signal))
      .rejects.toThrow("stop CLI");
    expect(exec).toHaveBeenCalledWith("p", controller.signal);
  });
});

describe("resolveToolgenClient chaining", () => {
  it("builds a cursor fallback under auto without an Anthropic key", async () => {
    const ask = vi.fn().mockResolvedValue("template");
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false, status: 401, text: async () => "no", json: async () => ({}) })) as unknown as typeof fetch;
    try {
      const c = resolveToolgenClient({
        HYPERCRAWL_LLM_PROVIDER: "auto",
        HERMES_LLM_URL: "http://primary.local",
      }, { ask });
      expect(await c!.complete("build a tool")).toBe("template");
      expect(ask).toHaveBeenCalledWith(expect.objectContaining({ prompt: "build a tool" }));
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("returns a cursor client that checks the key at call time", async () => {
    const c = resolveToolgenClient({
      HYPERCRAWL_LLM_PROVIDER: "cursor",
      HYPERCRAWL_CURSOR_BIN: "/bin/echo",
    });
    expect(c).toBeDefined();
    await expect(c!.complete("x")).rejects.toThrow(/CURSOR_API_KEY/);
  });

  it("keeps hermes strict: single client, no chain", () => {
    const c = resolveToolgenClient({
      HYPERCRAWL_LLM_PROVIDER: "hermes",
      HERMES_LLM_URL: "http://primary.local",
    });
    expect(c).toBeDefined();
  });
});
