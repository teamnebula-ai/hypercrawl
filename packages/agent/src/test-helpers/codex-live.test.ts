import { describe, expect, it, vi } from "vitest";
import { anthropicLiveEnabled, codexLiveConfig, codexLiveEnabled, observeCodexFetch } from "./codex-live.js";
import { createHermesComputerUseTransport } from "../vision-transport-hermes.js";
import { createHermesAgentModel } from "../model-hermes.js";

const env = {
  HYPERCRAWL_E2E_CODEX: "1", HYPERCRAWL_LLM_PROVIDER: "hermes", HYPERCRAWL_VISION_PROVIDER: "hermes",
  HERMES_LLM_API: "native", HERMES_LLM_URL: "https://native.example.test", HERMES_LLM_TOKEN: "synthetic-test-token", // review-gate:allow synthetic test credential
};
const request = (image = true): RequestInit => ({
  method: "POST", headers: { authorization: "Bearer synthetic-test-token" },
  body: JSON.stringify({ system: "fixture", prompt: "fixture", ...(image ? { imageB64: "synthetic-png" } : {}) }),
});
const good = () => Response.json({ via: "codex", text: '{"done":true,"summary":"fixture"}' });
const endpoint = `${env.HERMES_LLM_URL}/llm/generate`;

describe("Codex live opt-in routing (offline)", () => {
  it("never enables from a generic live flag or a provider credential alone", () => {
    expect(codexLiveEnabled({ HYPERCRAWL_E2E_LIVE: "1", ANTHROPIC_API_KEY: "synthetic" })).toBe(false);
    expect(anthropicLiveEnabled({ HYPERCRAWL_E2E_LIVE: "1" })).toBe(false);
    expect(anthropicLiveEnabled({ HYPERCRAWL_E2E_ANTHROPIC: "1" })).toBe(true);
    expect(anthropicLiveEnabled({ ...env, HYPERCRAWL_E2E_ANTHROPIC: "1" })).toBe(false);
    expect(() => codexLiveConfig({ ...env, HYPERCRAWL_E2E_CODEX: "0" })).toThrow(/explicit opt-in/);
  });
  it.each([
    { HYPERCRAWL_LLM_PROVIDER: "auto" }, { HYPERCRAWL_VISION_PROVIDER: "anthropic" },
    { HERMES_LLM_API: "openai" }, { HERMES_LLM_URL: undefined }, { HERMES_LLM_TOKEN: undefined },
  ])("fails opted-in ambiguous routing without a fallback: %j", (override) => {
    expect(() => codexLiveConfig({ ...env, ...override })).toThrow();
  });
  it("preserves the configured route/model and needs no real bearer for its negative control", () => {
    expect(codexLiveConfig({ ...env, HERMES_LLM_URL: env.HERMES_LLM_URL + "/", HERMES_LLM_MODEL: "configured" }))
      .toEqual({ baseUrl: env.HERMES_LLM_URL, token: env.HERMES_LLM_TOKEN, model: "configured" });
    expect(codexLiveConfig({ ...env, HERMES_LLM_TOKEN: undefined }, false).token).toBeUndefined();
  });
  it.each(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY"])("refuses alternate credential %s", (name) => {
    expect(() => codexLiveConfig({ ...env, [name]: "synthetic" })).toThrow(/alternate provider/);
  });
  it.each(["http://remote.example.test", "https://user:synthetic@native.example.test", "https://native.example.test?token=synthetic"])
    ("refuses unsafe URL %s", (url) => expect(() => codexLiveConfig({ ...env, HERMES_LLM_URL: url })).toThrow(/unsafe/));
});

describe("native live passthrough HTTP observer (offline)", () => {
  it.each(["dom", "vision"])("preserves a configured /llm/ Funnel prefix through the production %s transport", async (kind) => {
    const config = codexLiveConfig({ ...env, HERMES_LLM_URL: env.HERMES_LLM_URL + "/llm/" });
    const send = vi.fn<typeof fetch>(async (input) => {
      expect(input).toBe(env.HERMES_LLM_URL + "/llm/llm/generate");
      return Response.json({ via: "codex", text: kind === "vision" ? '{"done":true,"summary":"fixture"}' :
        '{"tool":"finish","input":{"data":"fixture"}}' });
    });
    const observed = observeCodexFetch({ baseUrl: config.baseUrl, image: false, fetchImpl: send });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = observed.fetchImpl;
    try {
      if (kind === "vision") {
        await createHermesComputerUseTransport({ ...config, fetchImpl: observed.fetchImpl })({
          model: "unused", max_tokens: 128, tools: [],
          messages: [{ role: "user", content: [{ type: "text", text: "fixture" }] }],
        });
      } else {
        await createHermesAgentModel({ ...config, apiShape: "native", retries: 0 })
          .step([{ role: "user", content: [{ type: "text", text: "fixture" }] }], []);
      }
      expect(send).toHaveBeenCalledTimes(1);
    } finally { globalThis.fetch = originalFetch; }
  });
  it("forwards the original response/body and installs redirect/timeout guards", async () => {
    const response = good();
    const send = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.redirect).toBe("error"); expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(init?.headers).toEqual(request().headers); expect(init?.body).toBe(request().body);
      return response;
    });
    const observed = observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: true, fetchImpl: send });
    expect(await observed.fetchImpl(endpoint, request())).toBe(response);
    expect(await response.json()).toMatchObject({ via: "codex" });
    expect(observed.observations).toEqual([{ status: 200, via: "codex", image: true }]);
  });
  it("refuses a fifth actual HTTP send before invoking fetch", async () => {
    const send = vi.fn<typeof fetch>(async () => good());
    const observed = observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: true, fetchImpl: send });
    for (let i = 0; i < 4; i++) await observed.fetchImpl(endpoint, request());
    await expect(observed.fetchImpl(endpoint, request())).rejects.toThrow(/budget exhausted/);
    expect(send).toHaveBeenCalledTimes(4); expect(observed.attempts).toBe(4);
  });
  it("counts failed network sends against the same budget", async () => {
    const send = vi.fn<typeof fetch>(async () => { throw new Error("synthetic network failure"); });
    const observed = observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: true, maxRequests: 1, fetchImpl: send });
    await expect(observed.fetchImpl(endpoint, request())).rejects.toThrow(/network failure/);
    await expect(observed.fetchImpl(endpoint, request())).rejects.toThrow(/budget exhausted/);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("refuses a changed destination or forbidden image before network dispatch", async () => {
    const send = vi.fn<typeof fetch>(async () => good());
    const observed = observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: false, fetchImpl: send });
    await expect(observed.fetchImpl("https://other.example.test/llm/generate", request(false))).rejects.toThrow(/destination/);
    await expect(observed.fetchImpl(endpoint, request())).rejects.toThrow(/request shape/);
    await expect(observed.fetchImpl(endpoint, { ...request(false), body: "malformed" })).rejects.toThrow(/invalid request JSON/);
    expect(send).not.toHaveBeenCalled();
  });
  it.each([{ text: "unattributed" }, { via: "claude", text: "wrong provider" }, { via: "codex", text: "" }])
    ("rejects an unattributed/empty model response %j", async (body) => {
      const observed = observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: true,
        fetchImpl: async () => Response.json(body) });
      await expect(observed.fetchImpl(endpoint, request())).rejects.toThrow(/Codex result/);
    });
  it("rejects malformed response JSON without exposing the body", async () => {
    const observed = observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: true,
      fetchImpl: async () => new Response("synthetic confidential body") });
    await expect(observed.fetchImpl(endpoint, request())).rejects.toThrow(/^Native HTTP 200 returned invalid JSON$/);
  });
  it("preserves a real-shaped 401 for the production auth diagnostic without an image", async () => {
    const observed = observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: false, maxRequests: 1,
      fetchImpl: async () => Response.json({ error: "unauthorized" }, { status: 401 }) });
    expect((await observed.fetchImpl(endpoint, request(false))).status).toBe(401);
    expect(observed.observations).toEqual([{ status: 401, via: null, image: false }]);
  });
  it("bounds the production protocol's malformed-action repair with the same HTTP cap", async () => {
    const send = vi.fn<typeof fetch>(async () => Response.json({ via: "codex", text: "not an action" }));
    const observed = observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: false, maxRequests: 1, fetchImpl: send });
    const transport = createHermesComputerUseTransport({ baseUrl: env.HERMES_LLM_URL, fetchImpl: observed.fetchImpl });
    await expect(transport({ model: "unused", max_tokens: 128, tools: [],
      messages: [{ role: "user", content: [{ type: "text", text: "fixture" }] }] })).rejects.toThrow(/budget exhausted/);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
