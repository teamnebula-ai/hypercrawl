/**
 * @hypercrawl/agent — vision-loop tests (Batch 3, Architecture §3).
 *
 * Covers the Computer-Use MODEL LOOP with a FAKE model (no network) driving a fake page
 * (no browser), exactly the "loop (fake model)" coverage the spec's Testing section calls
 * for:
 *   - a recorded sequence of `computer` tool_use blocks drives the page to completion;
 *     each non-final turn's tool_results carry the dispatched action's screenshot/text,
 *     and the loop terminates when the model ends its turn (no tool_use) -> `end_turn`;
 *   - the mandatory `maxSteps` / `maxUsd` guards trip and stop the loop with the right
 *     `stoppedReason`;
 *   - `parseComputerAction` is the validation boundary (valid shapes parse; malformed
 *     ones throw), and a malformed tool input inside the loop becomes an `is_error`
 *     tool_result the model can self-correct on (rather than crashing the run).
 *
 * The loop is injected with (a) a `transport` seam shaped like
 * `client.beta.messages.create` returning canned beta-message responses, and (b) a `page`
 * — a minimal fake Playwright `Page` that records every mouse/keyboard call. The injected
 * page is wrapped by the REAL `createPlaywrightDriverPage` adapter inside the loop, so this
 * suite also exercises that adapter's motion mapping end-to-end (move/click/type/screenshot)
 * with no browser.
 */

import { describe, it, expect } from "vitest";
import {
  runVisionLoop,
  parseComputerAction,
  type ComputerUseTransport,
} from "./vision-loop.js";

// ---------------------------------------------------------------------------
// A minimal fake Playwright `Page` — only the surface createPlaywrightDriverPage
// touches (url/goto/mouse.*/keyboard.*/screenshot). Every motion records a line.
// ---------------------------------------------------------------------------

interface FakePageRec {
  calls: string[];
  gotos: string[];
  currentUrl: string;
}

/** Build a fake Playwright page + a record of what the loop drove through it. */
function fakePlaywrightPage(startUrl = "https://fixture.test/"): {
  page: unknown;
  rec: FakePageRec;
} {
  const rec: FakePageRec = { calls: [], gotos: [], currentUrl: startUrl };
  // The shape createPlaywrightDriverPage reads: page.url(), page.goto(url,opts),
  // page.mouse.{move,click,wheel,down,up}, page.keyboard.{type,press}, page.screenshot().
  const page = {
    url: () => rec.currentUrl,
    goto: async (url: string) => {
      rec.gotos.push(url);
      rec.currentUrl = url;
      return null;
    },
    mouse: {
      move: async (x: number, y: number) => {
        rec.calls.push(`move:${x},${y}`);
      },
      click: async (x: number, y: number, opts?: { button?: string; clickCount?: number }) => {
        if (opts?.clickCount === 2) rec.calls.push(`dblclick:${x},${y}`);
        else if (opts?.button) rec.calls.push(`click:${x},${y}:${opts.button}`);
        else rec.calls.push(`click:${x},${y}`);
      },
      wheel: async (dx: number, dy: number) => {
        rec.calls.push(`wheel:${dx},${dy}`);
      },
      down: async () => {
        rec.calls.push("down");
      },
      up: async () => {
        rec.calls.push("up");
      },
    },
    keyboard: {
      type: async (t: string) => {
        rec.calls.push(`type:${t}`);
      },
      press: async (k: string) => {
        rec.calls.push(`press:${k}`);
      },
    },
    title: async () => "Fixture page",
    evaluate: async () => ({
      visibleText: "A visible fixture page",
      headings: ["Fixture"],
      interactiveLabels: ["Next"],
    }),
    // Distinct PNG bytes so a tool_result image-block round-trip is assertable.
    screenshot: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 7, 7, 7]),
  };
  return { page, rec };
}

// ---------------------------------------------------------------------------
// A scripted fake transport: returns the next canned beta-message response per call,
// and records the request messages it was sent so we can assert tool_results.
// ---------------------------------------------------------------------------

/** A canned assistant turn: text + computer tool_use blocks + a stop_reason + usage. */
function turn(opts: {
  text?: string;
  toolUses?: Array<{ id: string; input: unknown }>;
  stop?: string;
  inTok?: number;
  outTok?: number;
}): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = [];
  if (opts.text) content.push({ type: "text", text: opts.text });
  for (const t of opts.toolUses ?? []) {
    content.push({ type: "tool_use", id: t.id, name: "computer", input: t.input });
  }
  return {
    content,
    stop_reason: opts.stop ?? (opts.toolUses?.length ? "tool_use" : "end_turn"),
    usage: { input_tokens: opts.inTok ?? 0, output_tokens: opts.outTok ?? 0 },
  };
}

/** Build a transport that replays `turns` in order and records every request. */
function scriptedTransport(turns: Array<Record<string, unknown>>): {
  transport: ComputerUseTransport;
  requests: unknown[];
  callCount: () => number;
} {
  const requests: unknown[] = [];
  let i = 0;
  const transport: ComputerUseTransport = async (params: unknown) => {
    // SNAPSHOT the request at call time. The loop mutates its `messages` array in place
    // across turns (push assistant, push user tool_results), and the transport receives
    // that array BY REFERENCE — so without a deep copy, reading `requests[1].messages`
    // after the run would reflect the FINAL transcript, not what was sent on call 2. A
    // structured deep-clone freezes each request exactly as it was dispatched.
    requests.push(structuredClone(params));
    const t = turns[Math.min(i, turns.length - 1)];
    i += 1;
    return t;
  };
  return { transport, requests, callCount: () => i };
}

describe("vision-loop — parseComputerAction (validation boundary)", () => {
  it("parses each well-formed action shape", () => {
    expect(parseComputerAction({ action: "screenshot" })).toEqual({ action: "screenshot" });
    expect(parseComputerAction({ action: "left_click", coordinate: [3, 4] })).toEqual({
      action: "left_click",
      coordinate: [3, 4],
    });
    expect(
      parseComputerAction({
        action: "left_click_drag",
        start_coordinate: [1, 2],
        coordinate: [5, 6],
      }),
    ).toEqual({ action: "left_click_drag", start_coordinate: [1, 2], coordinate: [5, 6] });
    expect(parseComputerAction({ action: "type", text: "hi" })).toEqual({ action: "type", text: "hi" });
    expect(
      parseComputerAction({ action: "scroll", scroll_direction: "down", scroll_amount: 2 }),
    ).toEqual({ action: "scroll", scroll_direction: "down", scroll_amount: 2 });
    expect(parseComputerAction({ action: "wait", duration: 3 })).toEqual({ action: "wait", duration: 3 });
  });

  it("rejects malformed shapes loudly", () => {
    expect(() => parseComputerAction(null)).toThrow(/must be an object/);
    expect(() => parseComputerAction({})).toThrow(/missing string `action`/);
    expect(() => parseComputerAction({ action: "left_click" })).toThrow(/\[x, y\] number tuple/);
    expect(() => parseComputerAction({ action: "left_click", coordinate: [1] })).toThrow(
      /\[x, y\] number tuple/,
    );
    expect(() => parseComputerAction({ action: "type" })).toThrow(/string `text`/);
    expect(() =>
      parseComputerAction({ action: "scroll", scroll_direction: "sideways", scroll_amount: 1 }),
    ).toThrow(/scroll_direction/);
    expect(() => parseComputerAction({ action: "frobnicate" })).toThrow(/unsupported computer action/);
  });
});

describe("vision-loop — fake model + fake page drives to completion", () => {
  it("adds only a high-confidence checkpoint as advisory text", async () => {
    const { page } = fakePlaywrightPage();
    const { transport, requests } = scriptedTransport([turn({ text: "done" })]);
    const checkpointCalls: unknown[] = [];
    const result = await runVisionLoop({
      goal: "collect the visible records",
      url: "https://checkpoint.test/",
      transport,
      page,
      maxSteps: 3,
      maxUsd: 100,
      browserCheckpoint: {
        assess: async (state) => {
          checkpointCalls.push(state);
          return {
            recommendation: "extract_now",
            confidence: 0.92,
            probabilities: {
              extract_now: 0.92,
              continue_scroll: 0.02,
              open_next: 0.01,
              expand_content: 0.01,
              retry_capture: 0.01,
              stop_blocked: 0.01,
              needs_review: 0.02,
            },
            costUsd: 0.00001,
          };
        },
      },
    });

    expect(result.stoppedReason).toBe("end_turn");
    expect(result.checkpointUsdSpent).toBe(0.00001);
    expect(checkpointCalls).toHaveLength(1);
    expect(JSON.stringify(checkpointCalls[0])).not.toMatch(/base64|screenshot/);
    const first = requests[0] as { messages: Array<{ content: unknown }> };
    expect(JSON.stringify(first.messages[0]!.content)).toContain("extract_now");
  });

  it("navigates, screenshots, dispatches a recorded action sequence, ends on end_turn", async () => {
    const { page, rec } = fakePlaywrightPage("https://start.test/");
    // Turn 1: the model clicks at (100,200) and types "neo".
    // Turn 2: the model ends its turn with a final text and NO tool_use -> end_turn.
    const { transport, requests, callCount } = scriptedTransport([
      turn({
        toolUses: [
          { id: "tu_1", input: { action: "left_click", coordinate: [100, 200] } },
          { id: "tu_2", input: { action: "type", text: "neo" } },
        ],
        inTok: 1000,
        outTok: 200,
      }),
      turn({ text: "Done — submitted the form." }),
    ]);

    const result = await runVisionLoop({
      goal: "click the box and type neo",
      url: "https://start.test/app",
      transport,
      page,
      pageBackend: "playwright",
      maxSteps: 10,
      maxUsd: 100,
    });

    // The loop navigated to the start URL through the adapter (the dispatcher has no nav).
    expect(rec.gotos).toEqual(["https://start.test/app"]);
    // The recorded actions hit the page in order: click then type. (Default-left click
    // records bare coords via the real adapter.)
    expect(rec.calls).toEqual(["click:100,200", "type:neo"]);
    // Terminated because turn 2 had no tool_use.
    expect(result.stoppedReason).toBe("end_turn");
    expect(result.steps).toBe(2);
    expect(result.finalText).toContain("submitted the form");
    expect(result.finalUrl).toBe("https://start.test/app");
    // Two model turns were sent.
    expect(callCount()).toBe(2);

    // The SECOND request's transcript must carry the tool_results for turn 1's two
    // tool_uses, and the click result is a screenshot? No — only `screenshot` actions
    // carry an image; click/type carry text. Assert both tool_result ids are present and
    // that they are text (not image) results.
    const secondReq = requests[1] as { messages: Array<{ role: string; content: unknown }> };
    const lastUser = secondReq.messages[secondReq.messages.length - 1]!;
    expect(lastUser.role).toBe("user");
    const toolResults = lastUser.content as Array<{
      type: string;
      tool_use_id: string;
      content: Array<{ type: string; text?: string }>;
    }>;
    expect(toolResults.map((r) => r.tool_use_id)).toEqual(["tu_1", "tu_2"]);
    expect(toolResults.every((r) => r.type === "tool_result")).toBe(true);
    // The click + type results are text blocks (no screenshot image was requested).
    expect(toolResults[0]!.content[0]!.type).toBe("text");
  });

  it("a `screenshot` tool_use returns an image block in the tool_result", async () => {
    const { page } = fakePlaywrightPage();
    const { transport, requests } = scriptedTransport([
      turn({ toolUses: [{ id: "shot_1", input: { action: "screenshot" } }] }),
      turn({ text: "ok" }), // end_turn
    ]);

    const result = await runVisionLoop({
      goal: "look at the page",
      url: "https://shot.test/",
      transport,
      page,
      maxSteps: 5,
      maxUsd: 100,
    });
    expect(result.stoppedReason).toBe("end_turn");

    // The second request's last user message holds the screenshot tool_result as an image
    // block with a base64 PNG source (the canonical computer-use screenshot shape).
    const secondReq = requests[1] as { messages: Array<{ role: string; content: unknown }> };
    const lastUser = secondReq.messages[secondReq.messages.length - 1]!;
    const toolResults = lastUser.content as Array<{
      tool_use_id: string;
      content: Array<{ type: string; source?: { type: string; media_type: string; data: string } }>;
    }>;
    expect(toolResults[0]!.tool_use_id).toBe("shot_1");
    const img = toolResults[0]!.content[0]!;
    expect(img.type).toBe("image");
    expect(img.source?.type).toBe("base64");
    expect(img.source?.media_type).toBe("image/png");
    // base64 of the fake page's screenshot bytes.
    expect(img.source?.data).toBe(Buffer.from([0x89, 0x50, 0x4e, 0x47, 7, 7, 7]).toString("base64"));
  });

  it("the FIRST request seeds goal text + a screenshot image of the navigated page", async () => {
    const { page } = fakePlaywrightPage();
    const { transport, requests } = scriptedTransport([turn({ text: "nothing to do" })]);
    await runVisionLoop({
      goal: "MY GOAL HERE",
      url: "https://seed.test/",
      transport,
      page,
      maxSteps: 3,
      maxUsd: 100,
    });
    const firstReq = requests[0] as {
      messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
      tools: Array<{ type: string; name: string; display_width_px: number; display_height_px: number }>;
      betas: string[];
    };
    // The first user message: a text block (the goal) + an image block (first screenshot).
    const first = firstReq.messages[0]!;
    expect(first.role).toBe("user");
    expect(first.content[0]!.type).toBe("text");
    expect(first.content[0]!.text).toBe("MY GOAL HERE");
    expect(first.content[1]!.type).toBe("image");
    // The computer tool was declared with the default 1280x800 display + the beta header.
    expect(firstReq.tools[0]!.type).toBe("computer_20250124");
    expect(firstReq.tools[0]!.name).toBe("computer");
    expect(firstReq.tools[0]!.display_width_px).toBe(1280);
    expect(firstReq.tools[0]!.display_height_px).toBe(800);
    expect(firstReq.betas).toContain("computer-use-2025-01-24");
  });
});

describe("vision-loop — mandatory guards", () => {
  it("maxSteps trips and stops with stoppedReason 'max_steps'", async () => {
    const { page, rec } = fakePlaywrightPage();
    // The model NEVER ends its turn — it always asks for one more click. Only the step cap
    // can stop this; with maxSteps:2 the loop must take exactly 2 turns then stop.
    const { transport } = scriptedTransport([
      turn({ toolUses: [{ id: "a", input: { action: "left_click", coordinate: [1, 1] } }] }),
    ]);
    const result = await runVisionLoop({
      goal: "infinite",
      url: "https://loop.test/",
      transport,
      page,
      maxSteps: 2,
      maxUsd: 1000,
    });
    expect(result.stoppedReason).toBe("max_steps");
    expect(result.steps).toBe(2);
    // Two turns, each dispatched one click.
    expect(rec.calls).toEqual(["click:1,1", "click:1,1"]);
  });

  it("maxUsd trips before the next paid call and stops with 'max_usd'", async () => {
    const { page } = fakePlaywrightPage();
    // Every turn reports cost via usage; with a tiny budget the loop stops after the first
    // turn pushes usdSpent over maxUsd (the guard is checked BEFORE the next paid call).
    const { transport, callCount } = scriptedTransport([
      turn({
        toolUses: [{ id: "a", input: { action: "left_click", coordinate: [2, 2] } }],
        // 1,000,000 input tokens @ $5/MTok = $5 — well over the $0.01 budget.
        inTok: 1_000_000,
        outTok: 0,
      }),
    ]);
    const result = await runVisionLoop({
      goal: "spendy",
      url: "https://cost.test/",
      transport,
      page,
      maxSteps: 100,
      maxUsd: 0.01,
    });
    expect(result.stoppedReason).toBe("max_usd");
    // Exactly one paid call happened; the guard stopped the loop before a second.
    expect(callCount()).toBe(1);
    expect(result.usdSpent).toBeGreaterThanOrEqual(0.01);
  });
});

describe("vision-loop — a malformed tool input becomes a recoverable is_error result", () => {
  it("answers the bad tool_use with is_error, then continues to end_turn", async () => {
    const { page } = fakePlaywrightPage();
    // Turn 1: a malformed left_click (coordinate is not an [x,y] tuple). The loop must NOT
    // crash — it answers that tool_use with an is_error result so the model self-corrects.
    // Turn 2: the model ends its turn.
    const { transport, requests } = scriptedTransport([
      turn({ toolUses: [{ id: "bad_1", input: { action: "left_click", coordinate: "nope" } }] }),
      turn({ text: "fixed it, done" }),
    ]);
    const result = await runVisionLoop({
      goal: "recover from a bad action",
      url: "https://recover.test/",
      transport,
      page,
      maxSteps: 5,
      maxUsd: 100,
    });
    // The run survived the malformed input and ended cleanly.
    expect(result.stoppedReason).toBe("end_turn");
    expect(result.steps).toBe(2);

    // The second request carries an is_error tool_result for the malformed tool_use id.
    const secondReq = requests[1] as { messages: Array<{ role: string; content: unknown }> };
    const lastUser = secondReq.messages[secondReq.messages.length - 1]!;
    const toolResults = lastUser.content as Array<{
      tool_use_id: string;
      is_error?: boolean;
      content: Array<{ type: string; text?: string }>;
    }>;
    const bad = toolResults.find((r) => r.tool_use_id === "bad_1");
    expect(bad).toBeTruthy();
    expect(bad!.is_error).toBe(true);
    expect(bad!.content[0]!.text).toMatch(/error:/);
  });

  it("answers EVERY malformed tool_use (not just the first) so no tool_use is stranded", async () => {
    const { page } = fakePlaywrightPage();
    // Turn 1 batches THREE computer tool_uses: two malformed (bad coordinate / bad scroll)
    // straddling one VALID click. The Anthropic API requires every assistant tool_use block
    // to be answered by a matching tool_result in the next user turn; if only the FIRST
    // malformed one is answered, the second malformed tool_use is stranded and the next
    // request is a 400. The loop must answer all three (two is_error + one dispatched).
    const { transport, requests } = scriptedTransport([
      turn({
        toolUses: [
          { id: "bad_1", input: { action: "left_click", coordinate: "nope" } },
          { id: "ok_1", input: { action: "left_click", coordinate: [10, 20] } },
          { id: "bad_2", input: { action: "scroll", scroll_direction: "sideways", scroll_amount: 1 } },
        ],
      }),
      turn({ text: "recovered, done" }),
    ]);
    const result = await runVisionLoop({
      goal: "recover from multiple bad actions in one turn",
      url: "https://recover-multi.test/",
      transport,
      page,
      pageBackend: "playwright",
      maxSteps: 5,
      maxUsd: 100,
    });
    expect(result.stoppedReason).toBe("end_turn");
    expect(result.steps).toBe(2);

    // INVARIANT: in the second request's transcript, every assistant tool_use block has a
    // matching tool_result in the immediately-following user message. Pre-fix, bad_2 is
    // stranded (only bad_1 + ok_1 answered) and this fails.
    const secondReq = requests[1] as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const msgs = secondReq.messages;
    for (let m = 0; m < msgs.length - 1; m++) {
      const cur = msgs[m]!;
      if (cur.role !== "assistant" || !Array.isArray(cur.content)) continue;
      const toolUseIds = (cur.content as Array<Record<string, unknown>>)
        .filter((b) => b.type === "tool_use")
        .map((b) => String(b.id));
      if (toolUseIds.length === 0) continue;
      const next = msgs[m + 1]!;
      expect(next.role).toBe("user");
      const answered = new Set(
        (next.content as Array<{ type: string; tool_use_id?: string }>)
          .filter((b) => b.type === "tool_result")
          .map((b) => String(b.tool_use_id)),
      );
      for (const id of toolUseIds) expect(answered.has(id)).toBe(true);
    }

    // Both malformed ids are answered as is_error; the valid one dispatched normally.
    const lastUser = msgs[msgs.length - 1]!;
    const toolResults = lastUser.content as Array<{
      tool_use_id: string;
      is_error?: boolean;
    }>;
    const byId = new Map(toolResults.map((r) => [r.tool_use_id, r]));
    expect(byId.get("bad_1")?.is_error).toBe(true);
    expect(byId.get("bad_2")?.is_error).toBe(true);
    expect(byId.get("ok_1")?.is_error).toBeUndefined();
  });
});

describe("runVisionLoop — missing Anthropic credential", () => {
  it("throws a message naming the driver and the alternative, before opening a browser", async () => {
    // The vision loop is the one path that still needs Anthropic, so a
    // Hermes-configured install hits this legitimately. Failing here beats
    // launching Chromium and throwing an SDK error at the first call.
    await expect(
      runVisionLoop({ url: "https://example.com", goal: "look" } as never),
    ).rejects.toThrow(/ANTHROPIC_API_KEY is required[\s\S]*driver: "dom"/);
  });

  it("does not throw when a transport is injected", async () => {
    // Tests inject a transport and never need a key.
    const r = runVisionLoop({
      url: "https://example.com",
      goal: "look",
      transport: async () => ({ content: [], stop_reason: "end_turn" }),
      page: {} as never,
    } as never);
    await expect(r).rejects.not.toThrow(/ANTHROPIC_API_KEY is required/);
  });
});
