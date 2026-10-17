import { describe, expect, it, vi } from "vitest";
import { codexLiveConfig, codexLiveEnabled, observeCodexFetch } from "./codex-live.js";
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
    expect(codexLiveEnabled({ HYPERCRAWL_E2E_ANTHROPIC: "1" })).toBe(false);
    expect(() => codexLiveConfig({ ...env, HYPERCRAWL_E2E_CODEX: "0" })).toThrow(/explicit opt-in/);
  });
  it.each([
    { HYPERCRAWL_LLM_PROVIDER: "auto" }, { HYPERCRAWL_VISION_PROVIDER: "anthropic" },
    { HERMES_LLM_API: "openai" }, { HERMES_LLM_URL: undefined }, { HERMES_LLM_TOKEN: undefined },
  ])("fails opted-in ambiguous routing without a fallback: %j", (override) => {
    expect(() => codexLiveConfig({ ...env, ...override })).toThrow();
  });
  it("preserves the configured route/model and requires its bearer even before a negative control", () => {
    expect(codexLiveConfig({ ...env, HERMES_LLM_URL: env.HERMES_LLM_URL + "/", HERMES_LLM_MODEL: "configured" }))
      .toEqual({ baseUrl: env.HERMES_LLM_URL, token: env.HERMES_LLM_TOKEN, model: "configured" });
    expect(() => codexLiveConfig({ ...env, HERMES_LLM_TOKEN: undefined })).toThrow(/configured bearer/);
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
    expect(observed.observations).toEqual([{ status: 200, via: "codex", image: true, authPresent: true }]);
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
    expect(observed.httpStatuses).toEqual([200]);
    expect(observed.diagnostics).toEqual([{ phase: "response-json", errorName: "SyntaxError", causeCode: null }]);
  });
  it("preserves the received unauthorized status even when its body is not JSON", async () => {
    const observed = observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: false,
      fetchImpl: async () => new Response("synthetic body", { status: 401 }) });
    await expect(observed.fetchImpl(endpoint, request(false))).rejects.toThrow(/^Native HTTP 401 returned invalid JSON$/);
    expect(observed.httpStatuses).toEqual([401]);
    expect(observed.observations).toEqual([]);
    expect(observed.diagnostics).toEqual([{ phase: "response-json", errorName: "SyntaxError", causeCode: null }]);
  });
  it.each(["ECONNRESET", "untrusted-protected-value"])("records only allowlisted transport diagnostics for %s", async (code) => {
    const error = new TypeError("synthetic protected message", { cause: { code, message: "synthetic protected cause" } });
    if (code !== "ECONNRESET") error.name = "synthetic protected error name";
    const observed = observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: false,
      fetchImpl: async () => { throw error; } });
    await expect(observed.fetchImpl(endpoint, request(false))).rejects.toBe(error);
    expect(observed.httpStatuses).toEqual([]);
    expect(observed.diagnostics).toEqual([{ phase: "fetch", errorName: code === "ECONNRESET" ? "TypeError" : "OtherError",
      causeCode: code === "ECONNRESET" ? code : null }]);
  });
  it("preserves a real-shaped 401 for the production auth diagnostic without an image", async () => {
    const observed = observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: false, maxRequests: 1,
      fetchImpl: async () => Response.json({ error: "unauthorized" }, { status: 401 }) });
    expect((await observed.fetchImpl(endpoint, request(false))).status).toBe(401);
    expect(observed.observations).toEqual([{ status: 401, via: null, image: false, authPresent: true }]);
  });
  it.each([
    { token: undefined, authorization: "absent" as const, authPresent: false },
    { token: "synthetic-invalid", authorization: "required" as const, authPresent: true }, // review-gate:allow synthetic test credential
  ])("observes $authorization authorization through the production DOM transport", async ({ token, authorization, authPresent }) => {
    const send = vi.fn<typeof fetch>(async (_input, init) => {
      expect(new Headers(init?.headers).has("authorization")).toBe(authPresent);
      return Response.json({ error: "unauthorized" }, { status: 401 });
    });
    const observed = observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: false,
      authorization, maxRequests: 1, fetchImpl: send });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = observed.fetchImpl;
    try {
      await expect(createHermesAgentModel({ baseUrl: env.HERMES_LLM_URL, token, apiShape: "native", retries: 0 })
        .step([{ role: "user", content: [{ type: "text", text: "fixture" }] }], [])).rejects.toThrow(/401.*unauthorized/);
      expect(send).toHaveBeenCalledTimes(1);
      expect(observed.observations).toEqual([{ status: 401, via: null, image: false, authPresent }]);
    } finally { globalThis.fetch = originalFetch; }
  });
  it.each([
    { authorization: "absent" as const, headers: new Headers({ authorization: "Bearer synthetic" }) },
    { authorization: "absent" as const, headers: new Headers({ authorization: "" }) },
    { authorization: "required" as const, headers: new Headers() },
    { authorization: "required" as const, headers: new Headers({ authorization: "Bearer " }) },
    { authorization: "required" as const, headers: new Headers({ authorization: "Basic synthetic" }) },
  ])("refuses an unexpected $authorization auth shape before dispatch: $headers", async ({ authorization, headers }) => {
    const send = vi.fn<typeof fetch>(async () => good());
    const observed = observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: false, authorization, fetchImpl: send });
    await expect(observed.fetchImpl(endpoint, { ...request(false), headers })).rejects.toThrow(/authorization header/);
    expect(send).not.toHaveBeenCalled();
    expect(observed.attempts).toBe(0);
  });
  it("records only safe live metadata for default fetch under the explicit opt-in", async () => {
    const originalFetch = globalThis.fetch;
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    globalThis.fetch = vi.fn<typeof fetch>(async () => good());
    vi.stubEnv("HYPERCRAWL_E2E_CODEX", "1");
    try {
      const observed = observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: true });
      await observed.fetchImpl(endpoint, request());
      expect(write.mock.calls.map(([line]) => JSON.parse(String(line).slice("LIVE_CODEX_HTTP ".length)))).toEqual([
        { event: "dispatch", attempt: 1, image: true, authPresent: true },
        { event: "http-response", attempt: 1, status: 200, image: true, authPresent: true },
        { event: "response", attempt: 1, status: 200, via: "codex", image: true, authPresent: true },
      ]);
      write.mockClear();
      await observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: true, fetchImpl: globalThis.fetch })
        .fetchImpl(endpoint, request());
      expect(write).not.toHaveBeenCalled();
      vi.stubEnv("HYPERCRAWL_E2E_CODEX", "0");
      await observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: true }).fetchImpl(endpoint, request());
      expect(write).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); globalThis.fetch = originalFetch; write.mockRestore(); }
  });
  it("bounds the production protocol's malformed-action repair with the same HTTP cap", async () => {
    const send = vi.fn<typeof fetch>(async () => Response.json({ via: "codex", text: "not an action" }));
    const observed = observeCodexFetch({ baseUrl: env.HERMES_LLM_URL, image: false, maxRequests: 1, fetchImpl: send });
    const transport = createHermesComputerUseTransport({ baseUrl: env.HERMES_LLM_URL,
      token: env.HERMES_LLM_TOKEN, fetchImpl: observed.fetchImpl });
    await expect(transport({ model: "unused", max_tokens: 128, tools: [],
      messages: [{ role: "user", content: [{ type: "text", text: "fixture" }] }] })).rejects.toThrow(/budget exhausted/);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
