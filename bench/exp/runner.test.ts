import { describe, expect, it } from "vitest";
import { createClaudeRunner, isRateLimit, type ExecFn } from "./runner.js";

const ok = (text: string) => ({ code: 0, stderr: "", stdout: JSON.stringify({ is_error: false, result: text, total_cost_usd: 0.01, usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 10, output_tokens: 8 } }) });

function harness(responses: Array<ReturnType<typeof ok> | Error>) {
  const calls: Array<{ argv: string[]; stdin: string }> = [];
  const sleeps: number[] = [];
  const exec: ExecFn = async (a) => {
    calls.push({ argv: a.argv, stdin: a.stdin });
    const r = responses.shift()!;
    if (r instanceof Error) throw r;
    return r;
  };
  const runner = createClaudeRunner({ exec, sleep: async (ms) => void sleeps.push(ms), pauseMs: 600_000, backoffBaseMs: 1000, maxAttempts: 4 });
  return { runner, calls, sleeps };
}

describe("createClaudeRunner", () => {
  it("passes the documented flags, feeds the prompt on stdin and parses the result", async () => {
    const { runner, calls } = harness([ok("hello")]);
    const r = await runner.run({ model: "haiku", system: "SYS", prompt: "PROMPT" });
    expect(r).toEqual({ text: "hello", tokens: 120, notionalUsd: 0.01 });
    const argv = calls[0]!.argv;
    expect(argv).toEqual(expect.arrayContaining(["-p", "--model", "haiku", "--output-format", "json", "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--system-prompt", "SYS", "--no-session-persistence"]));
    expect(calls[0]!.stdin).toBe("PROMPT");
    expect(argv).not.toContain("PROMPT");
  });
  it("retries errors with exponential backoff", async () => {
    const { runner, sleeps, calls } = harness([{ code: 1, stdout: "", stderr: "boom" }, new Error("spawn failed"), ok("fine")]);
    const r = await runner.run({ model: "haiku", system: "s", prompt: "p" });
    expect(r.text).toBe("fine");
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([1000, 2000]);
  });
  it("gives up after maxAttempts", async () => {
    const { runner } = harness(Array.from({ length: 4 }, () => ({ code: 1, stdout: "", stderr: "x" })));
    await expect(runner.run({ model: "haiku", system: "s", prompt: "p" })).rejects.toThrow(/after 4 attempts/);
  });
  it("treats is_error as a failure", async () => {
    const bad = { code: 0, stderr: "", stdout: JSON.stringify({ is_error: true, result: "API Error: 500" }) };
    const { runner } = harness([bad, ok("recovered")]);
    expect((await runner.run({ model: "haiku", system: "s", prompt: "p" })).text).toBe("recovered");
  });
  it("pauses on a usage limit without spending an attempt", async () => {
    const limited = { code: 1, stderr: "", stdout: JSON.stringify({ is_error: true, result: "Claude usage limit reached. Your limit will reset at 3pm" }) };
    const { runner, sleeps } = harness([limited, limited, limited, limited, limited, ok("back")]);
    const r = await runner.run({ model: "sonnet", system: "s", prompt: "p" });
    expect(r.text).toBe("back");
    expect(sleeps).toEqual([600_000, 600_000, 600_000, 600_000, 600_000]);
  });
});

describe("isRateLimit", () => {
  it("recognises limit messages", () => {
    expect(isRateLimit("5-hour limit reached")).toBe(true);
    expect(isRateLimit("rate limit exceeded")).toBe(true);
    expect(isRateLimit("Syntax error")).toBe(false);
  });
});
