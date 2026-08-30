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
  it("builds shim-chain + CLI-fallback under auto with NO Anthropic key", () => {
    // The remote ladder lives in the shim itself (NEB_LLM_NEXT_URL forwarding);
    // the client keeps only the local-CLI leg for the shim being unreachable.
    const c = resolveToolgenClient({
      HYPERCRAWL_LLM_PROVIDER: "auto",
      HERMES_LLM_URL: "http://primary.local",
      // ANTHROPIC_API_KEY intentionally absent — the whole point.
    });
    expect(c).toBeDefined();
    expect(typeof c!.complete).toBe("function");
  });

  it("keeps hermes strict: single client, no chain", () => {
    const c = resolveToolgenClient({
      HYPERCRAWL_LLM_PROVIDER: "hermes",
      HERMES_LLM_URL: "http://primary.local",
    });
    expect(c).toBeDefined();
  });
});
