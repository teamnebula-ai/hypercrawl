import { describe, it, expect, vi } from "vitest";
import { resolveAgentModel, agentModelUnavailable } from "./provider.js";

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

  it("wires auto without an Anthropic key because the fallback checks Cursor at call time", () => {
    expect(() =>
      resolveAgentModel({
        HYPERCRAWL_LLM_PROVIDER: "auto",
        HERMES_LLM_URL: "http://hermes.local",
      }),
    ).not.toThrow();
  });

  it("selects the cursor ask client only for the exact cursor provider", async () => {
    const ask = vi.fn().mockResolvedValue('{"tool":"finish","input":{"data":1}}');
    const cursor = resolveAgentModel({ HYPERCRAWL_LLM_PROVIDER: "cursor" }, undefined, { ask });
    const turn = await cursor.step([{ role: "user", content: [{ type: "text", text: "go" }] }] as never, []);
    expect(turn.toolCalls[0]?.id).toBe("cu-1");
    expect(ask).toHaveBeenCalledTimes(1);
    const body = ask.mock.calls[0]?.[0];
    expect(body.prompt).toContain("go");
    expect(String(body.prompt).length).toBeGreaterThan(0);

    const typo = resolveAgentModel({ HYPERCRAWL_LLM_PROVIDER: "Cursor", ANTHROPIC_API_KEY: "sk-test" }, undefined, { ask });
    expect(typo).not.toBe(cursor);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("uses the cursor ask client when the hermes leg fails under auto", async () => {
    const ask = vi.fn().mockResolvedValue('{"tool":"finish","input":{"data":1}}');
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: false,
      status: 401,
      text: async () => "no",
      json: async () => ({}),
    })) as unknown as typeof fetch;
    try {
      const model = resolveAgentModel({
        HYPERCRAWL_LLM_PROVIDER: "auto",
        HERMES_LLM_URL: "http://h.local",
      }, undefined, { ask });
      const turn = await model.step([{ role: "user", content: [{ type: "text", text: "go" }] }] as never, []);
      expect(turn.toolCalls[0]?.name).toBe("finish");
      expect(ask).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = orig;
    }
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

describe("agentModelUnavailable (F2: fail before a browser opens)", () => {
  it("reports a missing Anthropic key on the default provider", () => {
    expect(agentModelUnavailable({})).toMatch(/ANTHROPIC_API_KEY/);
    expect(agentModelUnavailable({ HYPERCRAWL_LLM_PROVIDER: "claude" })).toMatch(/ANTHROPIC_API_KEY/);
  });

  it("is satisfied by an API key", () => {
    expect(agentModelUnavailable({ ANTHROPIC_API_KEY: "sk-test" })).toBeUndefined();
  });

  it("does not judge Hermes, auto-with-Hermes or Cursor, which bring their own credentials", () => {
    expect(agentModelUnavailable({ HYPERCRAWL_LLM_PROVIDER: "hermes", HERMES_LLM_URL: "http://h" })).toBeUndefined();
    expect(agentModelUnavailable({ HYPERCRAWL_LLM_PROVIDER: "auto", HERMES_LLM_URL: "http://h" })).toBeUndefined();
    expect(agentModelUnavailable({ HYPERCRAWL_LLM_PROVIDER: "cursor" })).toBeUndefined();
  });

  it("reports hermes or auto without a URL: they fall back to Anthropic, which has no key", () => {
    expect(agentModelUnavailable({ HYPERCRAWL_LLM_PROVIDER: "hermes" })).toMatch(/ANTHROPIC_API_KEY/);
  });
});
