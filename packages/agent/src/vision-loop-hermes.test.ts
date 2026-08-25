/**
 * @hypercrawl/agent — vision-loop-hermes.test.ts
 *
 * Proves the parser survives what a text model actually emits, and that the
 * loop terminates on every path that must terminate: `done`, the step cap, and
 * a model that never stops. A fake transport and a fake page mean no browser
 * and no network.
 */
import { describe, it, expect, vi } from "vitest";
import {
  buildVisionSystemPrompt,
  parseHermesVisionAction,
  runHermesVisionLoop,
  type HermesVisionTransport,
} from "./vision-loop-hermes.js";

describe("parseHermesVisionAction", () => {
  it("parses a bare click", () => {
    const r = parseHermesVisionAction('{"action":"click","x":1068,"y":37,"why":"open contact"}');
    expect(r.done).toBe(false);
    expect(r.action).toEqual({ action: "left_click", coordinate: [1068, 37] });
    expect(r.why).toBe("open contact");
  });

  it("ignores prose around the JSON", () => {
    const r = parseHermesVisionAction(
      'I can see the navigation bar. {"action":"click","x":10,"y":20} That should do it.',
    );
    expect(r.action).toEqual({ action: "left_click", coordinate: [10, 20] });
  });

  it("takes the LAST action object when a model narrates with braces", () => {
    // A model that thinks out loud puts its answer last.
    const r = parseHermesVisionAction(
      'Considering {"action":"scroll","dy":100} first... final: {"action":"click","x":5,"y":6}',
    );
    expect(r.action).toEqual({ action: "left_click", coordinate: [5, 6] });
  });

  it("survives a fenced code block", () => {
    const r = parseHermesVisionAction('```json\n{"action":"done","why":"finished"}\n```');
    expect(r.done).toBe(true);
  });

  it("rounds fractional coordinates", () => {
    const r = parseHermesVisionAction('{"action":"click","x":10.6,"y":20.2}');
    expect(r.action).toEqual({ action: "left_click", coordinate: [11, 20] });
  });

  it("maps Enter to the dispatcher's Return", () => {
    const r = parseHermesVisionAction('{"action":"key","key":"Enter"}');
    expect(r.action).toEqual({ action: "key", text: "Return" });
  });

  it("turns a pixel dy into scroll clicks, with direction", () => {
    expect(parseHermesVisionAction('{"action":"scroll","dy":250}').action).toEqual({
      action: "scroll",
      scroll_direction: "down",
      scroll_amount: 3,
    });
    expect(parseHermesVisionAction('{"action":"scroll","dy":-120}').action).toEqual({
      action: "scroll",
      scroll_direction: "up",
      scroll_amount: 1,
    });
  });

  it("never emits a zero-click scroll", () => {
    // Math.round(10/100) is 0, which would dispatch a scroll that does nothing
    // and read to the model as "scrolling does not work here".
    expect(parseHermesVisionAction('{"action":"scroll","dy":10}').action).toMatchObject({
      scroll_amount: 1,
    });
  });

  it("parses type and wait", () => {
    expect(parseHermesVisionAction('{"action":"type","text":"hello"}').action).toEqual({
      action: "type",
      text: "hello",
    });
    expect(parseHermesVisionAction('{"action":"wait","seconds":3}').action).toEqual({
      action: "wait",
      duration: 3,
    });
  });

  it("throws on no JSON, an unknown verb, and a click with no coordinates", () => {
    expect(() => parseHermesVisionAction("I will click the button.")).toThrow(/no action JSON/);
    expect(() => parseHermesVisionAction('{"action":"teleport","x":1,"y":2}')).toThrow(/unknown action/);
    expect(() => parseHermesVisionAction('{"action":"click"}')).toThrow(/numeric x and y/);
  });
});

describe("buildVisionSystemPrompt", () => {
  it("states the viewport it is describing", () => {
    // The coordinates are only meaningful against a known frame.
    expect(buildVisionSystemPrompt(1280, 900)).toContain("1280x900");
  });
});

/**
 * A fake Playwright page — the shape `createPlaywrightDriverPage` reads, since
 * an injected `page` is wrapped by that adapter. Records every motion.
 */
function fakePage(startUrl = "https://example.com/") {
  const calls: string[] = [];
  let currentUrl = startUrl;
  const page = {
    url: () => currentUrl,
    goto: async (u: string) => {
      calls.push(`goto(${u})`);
      currentUrl = u;
      return null;
    },
    mouse: {
      move: async (x: number, y: number) => {
        calls.push(`move(${x},${y})`);
      },
      click: async (x: number, y: number, opts?: { clickCount?: number }) => {
        calls.push(opts?.clickCount === 2 ? `dblclick(${x},${y})` : `click(${x},${y})`);
      },
      wheel: async (dx: number, dy: number) => {
        calls.push(`wheel(${dx},${dy})`);
      },
      down: async () => {},
      up: async () => {},
    },
    keyboard: {
      type: async (t: string) => {
        calls.push(`type(${t})`);
      },
      press: async (k: string) => {
        calls.push(`press(${k})`);
      },
    },
    screenshot: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
  };
  return { page, calls };
}

/** Replies in order; repeats the last one forever. */
function scriptedTransport(replies: string[]): HermesVisionTransport {
  let i = 0;
  return async () => replies[Math.min(i++, replies.length - 1)]!;
}

const base = (over: Record<string, unknown> = {}) => ({
  goal: "do the thing",
  url: "https://example.com/",
  maxSteps: 5,
  maxUsd: 1,
  display: { width: 1280, height: 900 },
  // No real sleeping in unit tests. Both settles have their own cases.
  settleMs: 0,
  actionSettleMs: 0,
  ...over,
});

describe("runHermesVisionLoop", () => {
  it("dispatches actions then stops on done", async () => {
    const { page, calls } = fakePage();
    const r = await runHermesVisionLoop({
      ...base(),
      page: page as never,
      visionTransport: scriptedTransport([
        '{"action":"click","x":100,"y":200,"why":"focus the field"}',
        '{"action":"type","text":"hello","why":"fill it"}',
        '{"action":"done","why":"submitted"}',
      ]),
    } as never);

    expect(r.stoppedReason).toBe("end_turn");
    expect(r.steps).toBe(3);
    expect(r.usdSpent).toBe(0);
    expect(calls).toContain("click(100,200)");
    expect(calls).toContain("type(hello)");
    expect(r.finalText).toContain("submitted");
  });

  it("stops at maxSteps when the model never says done", async () => {
    const { page } = fakePage();
    const r = await runHermesVisionLoop({
      ...base({ maxSteps: 3 }),
      page: page as never,
      visionTransport: scriptedTransport(['{"action":"scroll","dy":100,"why":"look"}']),
    } as never);

    expect(r.stoppedReason).toBe("max_steps");
    expect(r.steps).toBe(3);
  });

  it("keeps going after an unparseable reply, and tells the model why", async () => {
    // One bad reply must cost a step, not the run.
    const seen: string[] = [];
    const transport: HermesVisionTransport = async ({ text }) => {
      seen.push(text);
      return seen.length === 1 ? "I think I should click something" : '{"action":"done","why":"ok"}';
    };
    const { page } = fakePage();
    const r = await runHermesVisionLoop({
      ...base(),
      page: page as never,
      visionTransport: transport,
    } as never);

    expect(r.stoppedReason).toBe("end_turn");
    expect(r.steps).toBe(2);
    expect(seen[1]).toMatch(/could not be used/);
  });

  it("feeds the previous action's outcome into the next turn", async () => {
    // A model that cannot see its own last action repeats it.
    const seen: string[] = [];
    const transport: HermesVisionTransport = async ({ text }) => {
      seen.push(text);
      return seen.length === 1
        ? '{"action":"click","x":7,"y":8,"why":"first"}'
        : '{"action":"done","why":"ok"}';
    };
    const { page } = fakePage();
    await runHermesVisionLoop({ ...base(), page: page as never, visionTransport: transport } as never);

    expect(seen[0]).toContain("This is the first step.");
    expect(seen[1]).toContain("left_click at (7,8)");
  });

  it("reports a dispatch failure to the model rather than ending the run", async () => {
    const { page } = fakePage();
    page.mouse.click = async () => {
      throw new Error("outside the viewport");
    };
    const seen: string[] = [];
    const transport: HermesVisionTransport = async ({ text }) => {
      seen.push(text);
      return seen.length === 1
        ? '{"action":"click","x":9999,"y":9999,"why":"try"}'
        : '{"action":"done","why":"gave up"}';
    };
    const r = await runHermesVisionLoop({
      ...base(),
      page: page as never,
      visionTransport: transport,
    } as never);

    expect(r.stoppedReason).toBe("end_turn");
    expect(seen[1]).toMatch(/failed: outside the viewport/);
  });

  it("refuses without a URL or an injected transport", async () => {
    await expect(
      runHermesVisionLoop({ ...base(), page: fakePage().page as never } as never),
    ).rejects.toThrow(/hermesUrl is required/);
  });

  it("propagates a transport failure rather than hanging", async () => {
    const { page } = fakePage();
    await expect(
      runHermesVisionLoop({
        ...base(),
        page: page as never,
        visionTransport: async () => {
          throw new Error("hermes 500");
        },
      } as never),
    ).rejects.toThrow(/hermes 500/);
  });
});

describe("runHermesVisionLoop — a slow first navigation", () => {
  it("keeps going when goto times out, and tells the model what happened", async () => {
    // DriverPage.goto has no timeout option, so a heavy authenticated SPA can
    // exceed the driver's 30s default while the page is in fact usable. Ending
    // the run there loses a page that would have loaded.
    const { page } = fakePage();
    page.goto = async () => {
      throw new Error("page.goto: Timeout 30000ms exceeded");
    };
    const seen: string[] = [];
    const transport: HermesVisionTransport = async ({ text }) => {
      seen.push(text);
      return '{"action":"done","why":"had a look"}';
    };
    const r = await runHermesVisionLoop({
      ...base(),
      page: page as never,
      visionTransport: transport,
    } as never);

    expect(r.stoppedReason).toBe("end_turn");
    expect(seen[0]).toMatch(/did not finish loading/);
    expect(r.finalText).toMatch(/did not finish loading/);
  });

  it("says nothing about navigation when it went fine", async () => {
    const { page } = fakePage();
    const r = await runHermesVisionLoop({
      ...base(),
      page: page as never,
      visionTransport: scriptedTransport(['{"action":"done","why":"ok"}']),
    } as never);
    expect(r.finalText).not.toMatch(/did not finish loading/);
  });
});

describe("runHermesVisionLoop — settling before the first screenshot", () => {
  it("waits the configured settle, so the model is not shown a splash screen", async () => {
    // An authenticated facebook.com serves a splash for ~35s headless while its
    // DOM already holds a feed and a composer. Without a settle the model reads
    // the splash, answers `wait`, and spends the step budget watching a logo.
    const { page } = fakePage();
    const started = Date.now();
    await runHermesVisionLoop({
      ...base({ settleMs: 250 }),
      page: page as never,
      visionTransport: scriptedTransport(['{"action":"done","why":"ok"}']),
    } as never);
    expect(Date.now() - started).toBeGreaterThanOrEqual(240);
  });

  it("does not wait when the settle is zero", async () => {
    const { page } = fakePage();
    const started = Date.now();
    await runHermesVisionLoop({
      ...base({ settleMs: 0 }),
      page: page as never,
      visionTransport: scriptedTransport(['{"action":"done","why":"ok"}']),
    } as never);
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe("runHermesVisionLoop — repeating an action that appears to do nothing", () => {
  it("tells the model when it has repeated itself, so it stops fighting the UI", async () => {
    // On LinkedIn this was five consecutive clicks on "Start a post", every one
    // on target: each screenshot was taken before the composer could animate
    // in, so the model concluded nothing happened and clicked again. The
    // repeated clicks then toggled the dialog open and shut.
    const seen: string[] = [];
    const transport: HermesVisionTransport = async ({ text }) => {
      seen.push(text);
      return seen.length < 4
        ? '{"action":"click","x":100,"y":100,"why":"open it"}'
        : '{"action":"done","why":"stopping"}';
    };
    const { page } = fakePage();
    await runHermesVisionLoop({
      ...base({ maxSteps: 6 }),
      page: page as never,
      visionTransport: transport,
    } as never);

    // First repeat is not flagged; by the third identical action it is.
    expect(seen[1]).not.toMatch(/tried that/);
    expect(seen[3]).toMatch(/tried that 2 times with no visible change/);
  });

  it("does not flag a genuinely different action", async () => {
    const seen: string[] = [];
    const transport: HermesVisionTransport = async ({ text }) => {
      seen.push(text);
      const n = seen.length;
      return n === 1 ? '{"action":"click","x":1,"y":1,"why":"a"}'
        : n === 2 ? '{"action":"click","x":2,"y":2,"why":"b"}'
        : '{"action":"done","why":"ok"}';
    };
    const { page } = fakePage();
    await runHermesVisionLoop({ ...base(), page: page as never, visionTransport: transport } as never);
    expect(seen.join("\n")).not.toMatch(/tried that/);
  });

  it("waits after an action before the next screenshot", async () => {
    const { page } = fakePage();
    const started = Date.now();
    await runHermesVisionLoop({
      ...base({ actionSettleMs: 250 }),
      page: page as never,
      visionTransport: scriptedTransport([
        '{"action":"click","x":1,"y":1,"why":"go"}',
        '{"action":"done","why":"ok"}',
      ]),
    } as never);
    expect(Date.now() - started).toBeGreaterThanOrEqual(240);
  });
});
