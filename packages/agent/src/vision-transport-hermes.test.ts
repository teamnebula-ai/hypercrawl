import { describe, it, expect } from "vitest";
import {
  createHermesComputerUseTransport,
  createHermesSomTransport,
  parseHermesSomText,
  type HermesVisionGenerate,
} from "./vision-transport-hermes.js";
import { parseSomReply } from "./som-rung-real.js";

/** A 1x1 transparent PNG. */
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const visionReq = (messages: unknown[]) => ({
  model: "claude-sonnet-4-5",
  max_tokens: 4096,
  tools: [{ type: "computer_20250124", name: "computer", display_width_px: 1280, display_height_px: 800 }],
  messages,
});

const withScreenshot = [
  { role: "user", content: [{ type: "text", text: "Find the follower count" }] },
  {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "a",
        content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } }],
      },
    ],
  },
];

/** Records what the transport asked for and replies with a canned script. */
function scripted(replies: string[]) {
  const seen: Array<{ system: string; prompt: string; imageB64: string | null }> = [];
  let i = 0;
  const generate: HermesVisionGenerate = async (req) => {
    seen.push(req);
    return replies[Math.min(i++, replies.length - 1)]!;
  };
  return { generate, seen };
}

describe("createHermesComputerUseTransport", () => {
  it("sends the screenshot as imageB64 and returns a computer tool_use", async () => {
    const { generate, seen } = scripted(['{"action":"left_click","coordinate":[10,20]}']);
    const transport = createHermesComputerUseTransport({ baseUrl: "http://shim", generate });

    const raw = (await transport(visionReq(withScreenshot))) as {
      stop_reason: string;
      content: Array<{ type: string; name?: string; input?: unknown }>;
    };

    // The screenshot rides as base64, NOT a path: the shim materializes it.
    expect(seen[0]!.imageB64).toBe(PNG_B64);
    expect(seen[0]!.prompt).toContain("Find the follower count");
    expect(seen[0]!.prompt).toContain("./screenshot.png");
    expect(seen[0]!.system).toContain("1280x800");
    expect(raw.stop_reason).toBe("tool_use");
    expect(raw.content[0]).toMatchObject({
      type: "tool_use",
      name: "computer",
      input: { action: "left_click", coordinate: [10, 20] },
    });
  });

  it("passes imageB64 null before the first screenshot exists", async () => {
    const { generate, seen } = scripted(['{"action":"screenshot"}']);
    const transport = createHermesComputerUseTransport({ baseUrl: "http://shim", generate });

    await transport(visionReq([{ role: "user", content: [{ type: "text", text: "go" }] }]));

    expect(seen[0]!.imageB64).toBeNull();
    expect(seen[0]!.prompt).toContain("No screenshot is available yet");
  });

  it("ends the turn on {done:true}", async () => {
    const { generate } = scripted(['{"done":true,"summary":"12.4k followers"}']);
    const transport = createHermesComputerUseTransport({ baseUrl: "http://shim", generate });

    const raw = (await transport(visionReq(withScreenshot))) as {
      stop_reason: string;
      content: Array<{ type: string; text?: string }>;
    };

    expect(raw.stop_reason).toBe("end_turn");
    expect(raw.content[0]!.text).toBe("12.4k followers");
  });

  it("retries ONCE on an unparseable reply, then throws", async () => {
    const { generate, seen } = scripted(["not json at all"]);
    const transport = createHermesComputerUseTransport({ baseUrl: "http://shim", generate });

    await expect(transport(visionReq(withScreenshot))).rejects.toThrow(/hermes \(vision\)/);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.prompt).toContain("was rejected");
  });

  it("recovers when the retry produces a valid action", async () => {
    const { generate, seen } = scripted(["garbage", '{"action":"scroll","scroll_direction":"down","scroll_amount":3}']);
    const transport = createHermesComputerUseTransport({ baseUrl: "http://shim", generate });

    const raw = (await transport(visionReq(withScreenshot))) as { stop_reason: string };

    expect(raw.stop_reason).toBe("tool_use");
    expect(seen).toHaveLength(2);
  });
});

describe("parseHermesSomText", () => {
  it("maps finish to the finish tool with its data", () => {
    expect(parseHermesSomText('{"tool":"finish","data":{"followers":1200}}')).toEqual({
      name: "finish",
      input: { data: { followers: 1200 } },
    });
  });

  it("maps act to the act tool with its mark", () => {
    expect(parseHermesSomText('{"tool":"act","mark":7}')).toEqual({ name: "act", input: { mark: 7 } });
  });

  it("strips code fences the model adds anyway", () => {
    expect(parseHermesSomText('```json\n{"tool":"act","mark":3}\n```')).toEqual({
      name: "act",
      input: { mark: 3 },
    });
  });

  it("reads the one JSON reply when the model writes a sentence around it", () => {
    // Grok's reply in production, 2026-12-16: the right mark, lost to the sentence before it.
    expect(
      parseHermesSomText(
        "I'll read the screenshot and return only the JSON the prompt asks for." + '{"tool":"act","mark":3}',
      ),
    ).toEqual({ name: "act", input: { mark: 3 } });
    expect(parseHermesSomText('Here it is: {"tool":"finish","data":{"note":"a {b} \\"c\\""}} Done.')).toEqual({
      name: "finish",
      input: { data: { note: 'a {b} "c"' } },
    });
  });

  it("does not guess when prose surrounds two usable replies or a finish without data", () => {
    const unusable = { name: "act", input: { mark: -1 } };
    expect(parseHermesSomText('Either {"tool":"act","mark":1} or {"tool":"act","mark":2}')).toEqual(unusable);
    expect(parseHermesSomText('I would send {"tool":"finish"} next')).toEqual(unusable);
  });

  it("degrades an unusable reply to an out-of-range mark, never a fabricated finish", () => {
    // -1 is rejected by resolveMark, so the rung falls through to pure vision —
    // the same behavior the Anthropic path has for a text-only turn.
    expect(parseHermesSomText("I think you should click the second one")).toEqual({
      name: "act",
      input: { mark: -1 },
    });
    expect(parseHermesSomText('{"tool":"explode"}')).toEqual({ name: "act", input: { mark: -1 } });
  });
});

describe("createHermesSomTransport", () => {
  const somReq = {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Extract the follower count\n\n1: Show more" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } },
        ],
      },
    ],
  };

  it("forwards prompt + image and returns a block parseSomReply understands", async () => {
    const { generate, seen } = scripted(['{"tool":"finish","data":{"followers":"12.4k"}}']);
    const transport = createHermesSomTransport({ baseUrl: "http://shim", generate });

    const raw = await transport(somReq);

    expect(seen[0]!.imageB64).toBe(PNG_B64);
    expect(seen[0]!.prompt).toContain("1: Show more");
    expect(parseSomReply(raw)).toEqual({ kind: "finish", data: { followers: "12.4k" } });
  });

  it("round-trips an act reply through parseSomReply", async () => {
    const { generate } = scripted(['{"tool":"act","mark":4}']);
    const transport = createHermesSomTransport({ baseUrl: "http://shim", generate });

    expect(parseSomReply(await transport(somReq))).toEqual({ kind: "act", mark: 4 });
  });
});
