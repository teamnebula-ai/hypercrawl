import { describe, it, expect } from "vitest";
import {
  parseSomReply,
  createSomVisionModel,
  runSomRungReal,
  somTurnUsd,
  toSomPage,
  type SomVisionTransport,
} from "./som-rung-real.js";
import type { SomRungPage } from "./som-rung.js";
import { captureWithMarks } from "./som-overlay.js";
import { buildMarks } from "./som.js";
import type { ElementRef } from "@hypercrawl/browser";

/** A raw Anthropic message with a single tool_use block. */
function toolUseMsg(name: string, input: unknown) {
  return { content: [{ type: "tool_use", id: "t1", name, input }] };
}

/** A fake SomRungPage: markable elements, dummy overlay/screenshot, recorded clicks. */
function fakePage(elements: ElementRef[]): { page: SomRungPage; clicks: string[] } {
  const clicks: string[] = [];
  const page: SomRungPage = {
    evaluate: async () => undefined,
    screenshotPng: async () => Buffer.from("fake-png"),
    snapshotElements: async () => elements,
    clickRef: async (ref) => {
      clicks.push(ref);
    },
  };
  return { page, clicks };
}

const TWO_ELEMENTS: ElementRef[] = [
  { ref: "e1", role: "button", name: "Show more", x: 50, y: 20, w: 80, h: 24 },
  { ref: "e2", role: "link", name: "Details", x: 50, y: 60, w: 80, h: 24 },
];

describe("toSomPage", () => {
  it("passes the marks through to the real page when the overlay is drawn", async () => {
    const args: unknown[] = [];
    const page = toSomPage(
      {
        evaluate: async <T>(_fn: string | ((arg: unknown) => T), arg?: unknown) => {
          args.push(arg);
          return undefined as T;
        },
        screenshotPng: async () => Buffer.from("png"),
      },
      { readPage: async () => ({ elements: TWO_ELEMENTS }), click: async () => undefined },
    );
    await captureWithMarks(page, buildMarks(await page.snapshotElements()));
    expect(args).toHaveLength(2);
    const drawn = args[0] as { id: string; marks: unknown[] };
    expect(drawn.marks).toHaveLength(2);
    expect(args[1]).toBe(drawn.id);
  });
});

describe("parseSomReply", () => {
  it("maps a finish tool_use to a finish reply carrying the data", () => {
    const reply = parseSomReply(toolUseMsg("finish", { data: { price: 9 } }));
    expect(reply).toEqual({ kind: "finish", data: { price: 9 } });
  });

  it("maps an act tool_use to an act reply carrying the mark number", () => {
    expect(parseSomReply(toolUseMsg("act", { mark: 3 }))).toEqual({ kind: "act", mark: 3 });
  });

  it("a text-only response (no tool_use) becomes an out-of-range act (-> fallthrough)", () => {
    const reply = parseSomReply({ content: [{ type: "text", text: "I see a price of $9" }] });
    expect(reply).toEqual({ kind: "act", mark: -1 });
  });

  it("a non-numeric mark coerces to -1 (-> fallthrough, never a wild click)", () => {
    expect(parseSomReply(toolUseMsg("act", { mark: "nope" }))).toEqual({ kind: "act", mark: -1 });
  });

  it("an unknown tool becomes an out-of-range act", () => {
    expect(parseSomReply(toolUseMsg("scroll", { dir: "down" }))).toEqual({ kind: "act", mark: -1 });
  });
});

describe("createSomVisionModel", () => {
  it("shows the model the marked image + the legend and forces a tool call", async () => {
    let captured: any;
    const transport: SomVisionTransport = async (params) => {
      captured = params;
      return toolUseMsg("finish", { data: { ok: true } });
    };
    const model = createSomVisionModel({ goal: "Find the price", transport });
    const reply = await model({ legend: "1: button 'Buy'", imageBase64: "AQID" });

    expect(reply).toEqual({ kind: "finish", data: { ok: true } });
    // Forced tool choice + both tools declared.
    expect(captured.tool_choice).toEqual({ type: "any" });
    expect(captured.tools.map((t: any) => t.name).sort()).toEqual(["act", "finish"]);
    // The single user turn carries the goal+legend text AND the base64 image.
    const content = captured.messages[0].content;
    const text = content.find((c: any) => c.type === "text").text;
    expect(text).toContain("Find the price");
    expect(text).toContain("1: button 'Buy'");
    const image = content.find((c: any) => c.type === "image");
    expect(image.source).toEqual({ type: "base64", media_type: "image/png", data: "AQID" });
  });

  it("passes an act tool_use straight through", async () => {
    const transport: SomVisionTransport = async () => toolUseMsg("act", { mark: 2 });
    const model = createSomVisionModel({ goal: "g", transport });
    expect(await model({ legend: "", imageBase64: "" })).toEqual({ kind: "act", mark: 2 });
  });
});

describe("runSomRungReal", () => {
  it("falls through when there is no API key and no injected transport", async () => {
    const { page } = fakePage(TWO_ELEMENTS);
    const result = await runSomRungReal({ url: "https://x.test", goal: "g", somPage: page });
    expect(result).toEqual({ kind: "fallthrough", reason: "no_api_key", steps: 0 });
  });

  it("finishes on the first step when the model returns finish", async () => {
    const { page, clicks } = fakePage(TWO_ELEMENTS);
    const transport: SomVisionTransport = async () => toolUseMsg("finish", { data: { price: 42 } });
    const result = await runSomRungReal({ url: "https://x.test", goal: "g", somPage: page, transport });
    expect(result).toEqual({ kind: "finished", data: { price: 42 }, steps: 1, usdSpent: 0 });
    expect(clicks).toEqual([]); // finished without clicking
  });

  it("clicks the chosen mark, then finishes (act -> finish across steps)", async () => {
    const { page, clicks } = fakePage(TWO_ELEMENTS);
    const replies = [toolUseMsg("act", { mark: 1 }), toolUseMsg("finish", { data: { done: true } })];
    let i = 0;
    const transport: SomVisionTransport = async () => replies[i++]!;
    const result = await runSomRungReal({ url: "https://x.test", goal: "g", somPage: page, transport });
    expect(result).toEqual({ kind: "finished", data: { done: true }, steps: 2, usdSpent: 0 });
    expect(clicks).toEqual(["e1"]); // mark 1 resolved to element e1 and was clicked
  });

  it("an out-of-range mark falls through (to the pure-vision rung)", async () => {
    const { page } = fakePage(TWO_ELEMENTS);
    const transport: SomVisionTransport = async () => toolUseMsg("act", { mark: 99 });
    const result = await runSomRungReal({ url: "https://x.test", goal: "g", somPage: page, transport });
    expect(result.kind).toBe("fallthrough");
  });
});

describe("SoM per-step cost (W4)", () => {
  const withUsage = (msg: object, input: number, output: number) => ({
    ...msg,
    usage: { input_tokens: input, output_tokens: output },
  });

  it("prices a turn from its usage block (Opus-class $5/$25 per MTok)", () => {
    expect(somTurnUsd(withUsage({}, 1_000_000, 0))).toBeCloseTo(5);
    expect(somTurnUsd(withUsage({}, 0, 1_000_000))).toBeCloseTo(25);
    expect(somTurnUsd({})).toBe(0);
  });

  it("reports usdSpent across steps and honours maxUsd", async () => {
    const { page } = fakePage(TWO_ELEMENTS);
    // Each act turn: 10k in + 1k out = 0.05 + 0.025 = $0.075.
    const transport: SomVisionTransport = async () => withUsage(toolUseMsg("act", { mark: 1 }), 10_000, 1_000);
    const result = await runSomRungReal({
      url: "https://x.test", goal: "g", somPage: page, transport, maxSteps: 10, maxUsd: 0.2,
    });
    expect(result).toMatchObject({ kind: "blocked", reason: "max_usd", steps: 3 });
    expect(result.usdSpent).toBeCloseTo(0.225);
  });

  it("keeps partial spend when the loop errors (fallthrough carries usdSpent)", async () => {
    const { page } = fakePage(TWO_ELEMENTS);
    let i = 0;
    const transport: SomVisionTransport = async () => {
      if (i++ === 0) return withUsage(toolUseMsg("act", { mark: 1 }), 10_000, 1_000);
      throw new Error("529 overloaded");
    };
    const result = await runSomRungReal({ url: "https://x.test", goal: "g", somPage: page, transport });
    expect(result).toMatchObject({ kind: "fallthrough", reason: "loop_error" });
    expect(result.usdSpent).toBeCloseTo(0.075);
  });
});
