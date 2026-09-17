import { describe, it, expect, vi } from "vitest";
import {
  createClaudeCliSomTransport,
  createShimSomTransport,
  createFailoverSomTransport,
  type SomCliExec,
} from "./som-transport.js";
import { createSomVisionModel } from "./som-rung-real.js";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

/** A 1x1 transparent PNG. */
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** The Anthropic-shaped request createSomVisionModel builds: one user turn,
 *  text (goal + legend + contract) + the marked screenshot. */
const req = (text = "Find the CEO's name\n\n1. button \"Show more\"\n2. link \"About\"") => ({
  model: "claude-opus-4-8",
  max_tokens: 1024,
  tools: [{ name: "act" }, { name: "finish" }],
  tool_choice: { type: "any" },
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text },
        { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } },
      ],
    },
  ],
});

describe("createClaudeCliSomTransport", () => {
  it("returns an act tool_use for a mark reply, with the screenshot written to disk for the CLI", async () => {
    let seenPath: string | null = null;
    let bytesOnDisk: Buffer | null = null;
    let seenSystem = "";
    let seenPrompt = "";
    const exec: SomCliExec = async ({ prompt, system, imagePath }) => {
      seenPath = imagePath;
      seenSystem = system;
      seenPrompt = prompt;
      if (imagePath) bytesOnDisk = await readFile(imagePath);
      return '{"act": 2}';
    };
    const t = createClaudeCliSomTransport({ exec });

    const raw = (await t(req())) as { content: Array<Record<string, unknown>>; stop_reason: string };

    expect(raw.stop_reason).toBe("tool_use");
    expect(raw.content[0]).toMatchObject({ type: "tool_use", name: "act", input: { mark: 2 } });
    expect(seenPath).toBeTruthy();
    // The screenshot must actually be the decoded PNG the model call sent.
    expect(bytesOnDisk!.equals(Buffer.from(PNG_B64, "base64"))).toBe(true);
    // Temp dir is cleaned up after the call: the file must be gone.
    expect(existsSync(seenPath!)).toBe(false);
    // The contract travels as SYSTEM text (never folded into the user prompt);
    // the user prompt carries the goal + legend and points at the image file.
    expect(seenSystem).toContain('{"act": <number>}');
    expect(seenPrompt).toContain("Find the CEO's name");
    expect(seenPrompt).toContain("./screenshot.png");
    expect(seenPrompt).not.toContain("EXACTLY ONE JSON object");
  });

  it("maps a finish reply to a finish tool_use carrying the data", async () => {
    const exec: SomCliExec = async () => '{"finish": {"ceo": "Jane Doe"}}';
    const t = createClaudeCliSomTransport({ exec });
    const raw = (await t(req())) as { content: Array<Record<string, unknown>> };
    expect(raw.content[0]).toMatchObject({
      type: "tool_use",
      name: "finish",
      input: { data: { ceo: "Jane Doe" } },
    });
  });

  it("retries ONCE on garbage, quoting the rejection, then succeeds", async () => {
    const exec = vi
      .fn<SomCliExec>()
      .mockResolvedValueOnce("I think mark 2 looks promising")
      .mockResolvedValueOnce('{"act": 2}');
    const t = createClaudeCliSomTransport({ exec });
    const raw = (await t(req())) as { stop_reason: string };
    expect(raw.stop_reason).toBe("tool_use");
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec.mock.calls[1]?.[0]?.prompt).toContain("rejected");
  });

  it("throws after the retry also fails — the rung runner maps it to a clean fallthrough", async () => {
    const exec = vi.fn<SomCliExec>().mockResolvedValue('{"jump": 3}');
    const t = createClaudeCliSomTransport({ exec });
    await expect(t(req())).rejects.toThrow(/unusable reply/);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("accepts a fenced or string-mark reply (coerced), rejects a non-numeric mark", async () => {
    const fenced: SomCliExec = async () => '```json\n{"act": "3"}\n```';
    const t = createClaudeCliSomTransport({ exec: fenced });
    const raw = (await t(req())) as { content: Array<Record<string, unknown>> };
    expect(raw.content[0]).toMatchObject({ name: "act", input: { mark: 3 } });

    const nan = vi.fn<SomCliExec>().mockResolvedValue('{"act": "the second one"}');
    await expect(createClaudeCliSomTransport({ exec: nan })(req())).rejects.toThrow(/non-numeric/);
  });
});

describe("createShimSomTransport", () => {
  const okJson = (text: string) =>
    ({ ok: true, status: 200, json: async () => ({ text }) }) as unknown as Response;

  it("POSTs the marked screenshot as imageB64 with bearer auth and parses the act", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okJson('{"act": 1}'));
    const t = createShimSomTransport({ url: "https://shim.test/llm", token: "tk", fetchImpl });

    const raw = (await t(req())) as { content: Array<Record<string, unknown>>; stop_reason: string };

    expect(raw.stop_reason).toBe("tool_use");
    expect(raw.content[0]).toMatchObject({ type: "tool_use", name: "act", input: { mark: 1 } });
    const [calledUrl, init] = fetchImpl.mock.calls[0]!;
    expect(calledUrl).toBe("https://shim.test/llm/llm/generate");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tk");
    const body = JSON.parse(init.body as string);
    expect(body.imageB64).toBe(PNG_B64);
    expect(body.system).toContain('{"finish": <data>}');
    expect(body.prompt).toContain("Find the CEO's name");
  });

  it("maps finish to a finish tool_use, non-2xx and empty text to thrown errors", async () => {
    const done = createShimSomTransport({
      url: "https://s/llm",
      fetchImpl: vi.fn().mockResolvedValue(okJson('{"finish": [1, 2, 3]}')),
    });
    const turn = (await done(req())) as { content: Array<Record<string, unknown>> };
    expect(turn.content[0]).toMatchObject({ name: "finish", input: { data: [1, 2, 3] } });

    const dead = createShimSomTransport({
      url: "https://s/llm",
      fetchImpl: vi.fn().mockResolvedValue({ ok: false, status: 502, json: async () => ({}) } as unknown as Response),
    });
    await expect(dead(req())).rejects.toThrow("HTTP 502");

    const empty = createShimSomTransport({
      url: "https://s/llm",
      fetchImpl: vi.fn().mockResolvedValue(okJson("")),
    });
    await expect(empty(req())).rejects.toThrow("empty text");
  });

  it("retries ONCE through the shim on garbage, then throws", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(okJson("narration, not JSON"))
      .mockResolvedValueOnce(okJson('{"act": 4}'));
    const t = createShimSomTransport({ url: "https://s/llm", fetchImpl });
    const raw = (await t(req())) as { content: Array<Record<string, unknown>> };
    expect(raw.content[0]).toMatchObject({ input: { mark: 4 } });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const retryBody = JSON.parse(fetchImpl.mock.calls[1]![1].body as string);
    expect(retryBody.prompt).toContain("rejected");

    const stuck = createShimSomTransport({
      url: "https://s/llm",
      fetchImpl: vi.fn().mockResolvedValue(okJson("still narration")),
    });
    await expect(stuck(req())).rejects.toThrow(/unusable reply/);
  });
});

describe("createFailoverSomTransport", () => {
  it("fails over, latches, and rethrows the PRIMARY error when both are down", async () => {
    const primary = vi.fn().mockRejectedValue(new Error("shim down"));
    const fallback = vi.fn().mockResolvedValue({ content: [] });
    const onFailover = vi.fn();
    const t = createFailoverSomTransport({ primary, fallback, onFailover });

    await t({});
    await t({});
    expect(primary).toHaveBeenCalledTimes(1); // latched after the first throw
    expect(fallback).toHaveBeenCalledTimes(2);
    expect(onFailover).toHaveBeenCalledTimes(1);

    const bothDead = createFailoverSomTransport({
      primary: vi.fn().mockRejectedValue(new Error("shim down")),
      fallback: vi.fn().mockRejectedValue(new Error("cli down")),
    });
    await expect(bothDead({})).rejects.toThrow("shim down");
  });
});

describe("end to end through createSomVisionModel", () => {
  it("a shim-backed transport's fabricated reply parses into the SomModel act/finish contract", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        ({ ok: true, status: 200, json: async () => ({ text: '{"act": 7}' }) }) as unknown as Response,
      )
      .mockResolvedValueOnce(
        ({ ok: true, status: 200, json: async () => ({ text: '{"finish": {"price": 9}}' }) }) as unknown as Response,
      );
    const model = createSomVisionModel({
      goal: "Find the price",
      transport: createShimSomTransport({ url: "https://s/llm", fetchImpl }),
    });

    const first = await model({ legend: '1. button "Load"', imageBase64: PNG_B64 });
    expect(first).toEqual({ kind: "act", mark: 7 });
    const second = await model({ legend: '1. button "Load"', imageBase64: PNG_B64 });
    expect(second).toEqual({ kind: "finish", data: { price: 9 } });
  });
});
