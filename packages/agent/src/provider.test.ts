import { describe, it, expect } from "vitest";
import { resolveAgentModel } from "./provider.js";

describe("resolveAgentModel", () => {
  it("returns an Anthropic-backed model on the default (unset) provider", () => {
    const m = resolveAgentModel({ ANTHROPIC_API_KEY: "sk-test" });
    expect(m).toBeDefined();
    expect(typeof m.step).toBe("function");
  });

  it("treats an unknown provider value as anthropic", () => {
    const m = resolveAgentModel({ HYPERCRAWL_LLM_PROVIDER: "claude", ANTHROPIC_API_KEY: "sk-test" });
    expect(m).toBeDefined();
    expect(typeof m.step).toBe("function");
  });

  it("returns a model even when no Anthropic key is present (apiKey threaded through)", () => {
    const m = resolveAgentModel({});
    expect(m).toBeDefined();
    expect(typeof m.step).toBe("function");
  });

  it("returns a Hermes-backed model when provider=hermes and HERMES_LLM_URL is set", () => {
    const m = resolveAgentModel({
      HYPERCRAWL_LLM_PROVIDER: "hermes",
      HERMES_LLM_URL: "http://hermes.local",
    });
    expect(m).toBeDefined();
    expect(typeof m.step).toBe("function");
  });

  it("returns a Hermes-backed model when provider=auto and HERMES_LLM_URL is set", () => {
    const m = resolveAgentModel({
      HYPERCRAWL_LLM_PROVIDER: "auto",
      HERMES_LLM_URL: "http://hermes.local",
    });
    expect(m).toBeDefined();
    expect(typeof m.step).toBe("function");
  });

  it("wires auto WITHOUT ANTHROPIC_API_KEY -- the fallback is the local Claude CLI, not the raw API", () => {
    // This is the actual behavioral claim of this change: a host with a working
    // Claude Code login (CLAUDE_CODE_OAUTH_TOKEN) needs no separate API key for
    // auto's second leg any more. Constructing the model must not throw even
    // with ANTHROPIC_API_KEY completely absent -- createClaudeCliAgentModel()
    // takes no required options, unlike createAnthropicAgentModel which this
    // used to call here.
    expect(() =>
      resolveAgentModel({
        HYPERCRAWL_LLM_PROVIDER: "auto",
        HERMES_LLM_URL: "http://hermes.local",
        // ANTHROPIC_API_KEY intentionally omitted.
      }),
    ).not.toThrow();
  });

  it("falls back to Anthropic under auto when HERMES_LLM_URL is absent", () => {
    const m = resolveAgentModel({
      HYPERCRAWL_LLM_PROVIDER: "auto",
      ANTHROPIC_API_KEY: "sk-test",
    });
    expect(m).toBeDefined();
    expect(typeof m.step).toBe("function");
  });
});

describe("resolveAgentModel — openai-shaped Hermes and model override", () => {
  it("honours HERMES_LLM_API=openai", async () => {
    const seen: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      seen.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: '{"tool":"finish","input":{"data":1}}' } }] }),
        text: async () => "",
      } as unknown as Response;
    }) as unknown as typeof fetch;
    try {
      const m = resolveAgentModel({
        HYPERCRAWL_LLM_PROVIDER: "hermes",
        HERMES_LLM_URL: "http://h.local",
        HERMES_LLM_API: "openai",
        HERMES_LLM_MODEL: "r2h-hermes",
      });
      await m.step([{ role: "user", content: [{ type: "text", text: "x" }] }] as never, []);
      expect(seen[0]).toBe("http://h.local/v1/chat/completions");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("keeps the native shape when HERMES_LLM_API is unset or anything else", async () => {
    const seen: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      seen.push(String(url));
      return { ok: true, status: 200, json: async () => ({ text: "{}" }), text: async () => "" } as unknown as Response;
    }) as unknown as typeof fetch;
    try {
      for (const api of [undefined, "native", "typo"]) {
        const m = resolveAgentModel({
          HYPERCRAWL_LLM_PROVIDER: "hermes",
          HERMES_LLM_URL: "http://h.local",
          ...(api ? { HERMES_LLM_API: api } : {}),
        });
        await m.step([{ role: "user", content: [{ type: "text", text: "x" }] }] as never, []);
      }
      expect(seen).toEqual([
        "http://h.local/llm/generate",
        "http://h.local/llm/generate",
        "http://h.local/llm/generate",
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("lets an explicit model id override HERMES_LLM_MODEL", async () => {
    const bodies: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return { ok: true, status: 200, json: async () => ({ text: "{}" }), text: async () => "" } as unknown as Response;
    }) as unknown as typeof fetch;
    try {
      const m = resolveAgentModel(
        { HYPERCRAWL_LLM_PROVIDER: "hermes", HERMES_LLM_URL: "http://h.local", HERMES_LLM_MODEL: "from-env" },
        "from-flag",
      );
      await m.step([{ role: "user", content: [{ type: "text", text: "x" }] }] as never, []);
      expect(JSON.parse(bodies[0]!).model).toBe("from-flag");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
