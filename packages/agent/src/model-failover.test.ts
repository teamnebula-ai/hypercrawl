import { describe, it, expect, vi } from "vitest";
import { createFailoverAgentModel } from "./model-failover.js";
import type { AgentModel, AssistantTurn } from "./types.js";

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
    const m = createFailoverAgentModel({ primary: dead(), fallback: ok("fallback") });
    const out = await m.step([], []);
    expect(JSON.stringify(out)).toContain("fallback");
  });

  it("latches: a dead primary is called ONCE, not once per step", async () => {
    // The regression this guards: a 25s DNS timeout per step across a
    // multi-step run is minutes of pure latency for a backend already known down.
    const primary = dead();
    const fallback = ok("fallback");
    const m = createFailoverAgentModel({ primary, fallback });

    await m.step([], []);
    await m.step([], []);
    await m.step([], []);

    expect(primary.step).toHaveBeenCalledTimes(1);
    expect(fallback.step).toHaveBeenCalledTimes(3);
  });

  it("fires onFailover exactly once, with the primary's error", async () => {
    const onFailover = vi.fn();
    const m = createFailoverAgentModel({
      primary: dead("getaddrinfo ENOTFOUND neb-brain-hostinger"),
      fallback: ok("fallback"),
      onFailover,
    });

    await m.step([], []);
    await m.step([], []);

    expect(onFailover).toHaveBeenCalledTimes(1);
    expect((onFailover.mock.calls[0]?.[0] as Error).message).toContain("ENOTFOUND");
  });

  it("rethrows the PRIMARY error when both backends are down", async () => {
    // Both-down is the realistic misconfiguration (dead URL + invalid key), and
    // the primary's error is the one naming the backend actually being used.
    const m = createFailoverAgentModel({
      primary: dead("hermes unreachable"),
      fallback: dead("401 API key is invalid"),
    });
    await expect(m.step([], [])).rejects.toThrow("hermes unreachable");
  });
});
