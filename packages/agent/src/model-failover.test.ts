import { describe, it, expect, vi } from "vitest";
import { classifyModelError, createFailoverAgentModel, FailoverError } from "./model-failover.js";
import type { AgentModel, AssistantTurn } from "@hypercrawl/browser";

const turn = (text: string): AssistantTurn =>
  ({ stop_reason: "end_turn", content: [{ type: "text", text }] }) as unknown as AssistantTurn;

const ok = (text: string): AgentModel => ({ step: vi.fn(async () => turn(text)) });
const dead = (msg = "ENOTFOUND"): AgentModel => ({
  step: vi.fn(async () => {
    throw new Error(msg);
  }),
});

describe("createFailoverAgentModel", () => {
  it("uses the primary while it works and never touches the fallback", async () => {
    const primary = ok("primary");
    const fallback = ok("fallback");
    const m = createFailoverAgentModel({ primary, fallback });

    await m.step([], []);
    await m.step([], []);

    expect(primary.step).toHaveBeenCalledTimes(2);
    expect(fallback.step).not.toHaveBeenCalled();
  });

  it("falls back when the primary throws", async () => {
    const m = createFailoverAgentModel({ primary: dead(), fallback: ok("fallback"), sleep: async () => {} });
    const out = await m.step([], []);
    expect(JSON.stringify(out)).toContain("fallback");
  });

  it("latches: a dead primary is not called again on later steps", async () => {
    // The regression this guards: a 25s DNS timeout per step across a
    // multi-step run is minutes of pure latency for a backend already known down.
    // ENOTFOUND is retryable (bounded retries on step 1), but once the wrapper
    // has failed over the primary is never called again.
    const primary = dead();
    const fallback = ok("fallback");
    const m = createFailoverAgentModel({ primary, fallback, sleep: async () => {} });

    await m.step([], []);
    await m.step([], []);
    await m.step([], []);

    expect(primary.step).toHaveBeenCalledTimes(3); // 1 try + 2 retries, then latched
    expect(fallback.step).toHaveBeenCalledTimes(3);
  });

  it("a fatal (auth) primary error fails over immediately, with no retry", async () => {
    const primary = dead("401 invalid x-api-key");
    const fallback = ok("fallback");
    const sleep = vi.fn(async () => {});
    const m = createFailoverAgentModel({ primary, fallback, sleep });

    await m.step([], []);
    await m.step([], []);

    expect(primary.step).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(fallback.step).toHaveBeenCalledTimes(2);
  });

  it("a 400 context-length error fails over immediately", async () => {
    const err = Object.assign(new Error("prompt is too long: 210000 tokens > 200000 maximum"), {
      status: 400,
    });
    const primary = { step: vi.fn().mockRejectedValue(err) };
    const fallback = ok("fallback");
    const m = createFailoverAgentModel({ primary, fallback, sleep: async () => {} });
    const out = await m.step([], []);
    expect(JSON.stringify(out)).toContain("fallback");
    expect(primary.step).toHaveBeenCalledTimes(1);
  });

  it("a transient 429/5xx on the primary is retried with backoff and does NOT fail over", async () => {
    const primary = {
      step: vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error("rate limited"), { status: 429 }))
        .mockRejectedValueOnce(new Error("hermes 503 from http://x/llm/generate"))
        .mockResolvedValue(turn("primary")),
    };
    const fallback = ok("fallback");
    const delays: number[] = [];
    const onFailover = vi.fn();
    const m = createFailoverAgentModel({
      primary,
      fallback,
      onFailover,
      baseDelayMs: 100,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    const out = await m.step([], []);
    expect(JSON.stringify(out)).toContain("primary");
    expect(primary.step).toHaveBeenCalledTimes(3);
    expect(fallback.step).not.toHaveBeenCalled();
    expect(onFailover).not.toHaveBeenCalled();
    // Exponential backoff with jitter: [100,200) then [200,400).
    expect(delays).toHaveLength(2);
    expect(delays[0]).toBeGreaterThanOrEqual(100);
    expect(delays[0]).toBeLessThan(200);
    expect(delays[1]).toBeGreaterThanOrEqual(200);
    expect(delays[1]).toBeLessThan(400);

    // Not latched: the next step still goes to the primary.
    await m.step([], []);
    expect(primary.step).toHaveBeenCalledTimes(4);
  });

  it("retries are bounded: a persistent 5xx fails over after maxRetries", async () => {
    const primary = dead("HTTP 502 Bad Gateway");
    const fallback = ok("fallback");
    const m = createFailoverAgentModel({ primary, fallback, maxRetries: 1, sleep: async () => {} });
    await m.step([], []);
    expect(primary.step).toHaveBeenCalledTimes(2);
    expect(fallback.step).toHaveBeenCalledTimes(1);
  });

  it("fires onFailover exactly once, with the primary's error", async () => {
    const onFailover = vi.fn();
    const m = createFailoverAgentModel({
      primary: dead("getaddrinfo ENOTFOUND neb-brain-hostinger"),
      fallback: ok("fallback"),
      onFailover,
      sleep: async () => {},
    });

    await m.step([], []);
    await m.step([], []);

    expect(onFailover).toHaveBeenCalledTimes(1);
    expect((onFailover.mock.calls[0]?.[0] as Error).message).toContain("ENOTFOUND");
  });

  it("reports BOTH errors when both backends are down", async () => {
    // Both-down is the realistic misconfiguration (dead URL + invalid key):
    // the primary's error names the backend being used, the fallback's says why
    // it could not cover. Reporting only one hid the other.
    const m = createFailoverAgentModel({
      primary: dead("400 bad request"),
      fallback: dead("401 API key is invalid"),
    });
    const err = await m.step([], []).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FailoverError);
    expect((err as Error).message).toContain("400 bad request");
    expect((err as Error).message).toContain("401 API key is invalid");
    expect((err as FailoverError).primaryError).toBeInstanceOf(Error);
    expect(((err as FailoverError).fallbackError as Error).message).toBe("401 API key is invalid");
  });

  it("after latching, a fallback failure still reports the original primary error", async () => {
    const fallback = {
      step: vi.fn().mockResolvedValueOnce(turn("fallback")).mockRejectedValue(new Error("fallback 500 oops")),
    };
    const m = createFailoverAgentModel({ primary: dead("403 forbidden"), fallback });
    await m.step([], []);
    const err = (await m.step([], []).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("403 forbidden");
    expect(err.message).toContain("fallback 500 oops");
  });

  it("chains: primary down, second down, third serves; then latches straight to third", async () => {
    // The three-leg shape provider.ts builds for auto + HERMES_LLM_FALLBACK_URL.
    const dead = (name: string) => ({
      step: vi.fn().mockRejectedValue(new Error(`${name} down`)),
    });
    const third = { step: vi.fn().mockResolvedValue({ text: "", toolCalls: [], stopReason: "end_turn", usdCost: 0 }) };
    const first = dead("first");
    const second = dead("second");

    const chain = createFailoverAgentModel({
      primary: first as never,
      fallback: createFailoverAgentModel({ primary: second as never, fallback: third as never }),
    });

    await chain.step([], []);
    expect(first.step).toHaveBeenCalledTimes(1);
    expect(second.step).toHaveBeenCalledTimes(1);
    expect(third.step).toHaveBeenCalledTimes(1);

    // Both latches engaged: the next step goes straight to the third leg
    // without re-paying either dead leg's cost.
    await chain.step([], []);
    expect(first.step).toHaveBeenCalledTimes(1);
    expect(second.step).toHaveBeenCalledTimes(1);
    expect(third.step).toHaveBeenCalledTimes(2);
  });

  it("chains: when ALL three legs are down, the OUTERMOST primary error surfaces", async () => {
    const dead = (name: string) => ({ step: vi.fn().mockRejectedValue(new Error(`${name} down`)) });
    const chain = createFailoverAgentModel({
      primary: dead("first") as never,
      fallback: createFailoverAgentModel({ primary: dead("second") as never, fallback: dead("third") as never }),
    });
    await expect(chain.step([], [])).rejects.toThrow("first down");
  });

  describe("classifyModelError", () => {
    it.each([
      [Object.assign(new Error("x"), { status: 429 }), "retryable"],
      [Object.assign(new Error("x"), { status: 503 }), "retryable"],
      [Object.assign(new Error("x"), { status: 529 }), "retryable"],
      [new Error("529 {\"type\":\"overloaded_error\"}"), "retryable"],
      [new Error("hermes 502 from http://h:5000/llm/generate"), "retryable"],
      [new Error("fetch failed", { cause: Object.assign(new Error("c"), { code: "ECONNRESET" }) }), "retryable"],
      [Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }), "retryable"],
      [new Error("getaddrinfo ENOTFOUND host"), "retryable"],
      [Object.assign(new Error("prompt is too long"), { status: 400 }), "fatal"],
      [new Error("401 invalid x-api-key"), "fatal"],
      [Object.assign(new Error("forbidden"), { statusCode: 403 }), "fatal"],
      [new Error("model returned garbage"), "unknown"],
    ])("%s -> %s", (err, expected) => {
      expect(classifyModelError(err)).toBe(expected);
    });
  });

});
