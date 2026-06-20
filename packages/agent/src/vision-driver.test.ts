/**
 * @hypercrawl/agent — vision-driver dispatcher unit tests (Batch 3, Architecture §1-2).
 *
 * These tests pin the PURE Computer-Use action dispatcher (`createVisionDriver`) over a
 * minimal recording fake `DriverPage`: every `computer_20250124` action must map to the
 * right `DriverPage` motion call with the right arguments (coordinates, button, scroll
 * delta + direction, chord keys, drag from/to), `screenshot` must produce a base64 PNG
 * image payload, the locally-tracked cursor must follow moves/clicks/drags, and the
 * exported helpers (`scrollDelta`, `normalizeKeyChord`) must do their math. The dispatcher
 * imports no Anthropic client and no browser, so the whole surface is exercised with NO
 * model and NO real page — exactly the "unit (fakes)" coverage the spec's Testing section
 * calls for.
 *
 * The fake here is deliberately separate from `driver-loop.test.ts`'s fake: this one
 * records mouse/keyboard/screenshot calls verbatim so a dispatch is asserted exactly,
 * whereas the loop fake models the read_page/resolve surface. Keeping them apart means a
 * change to one suite's recording shape can't silently weaken the other.
 */

import { describe, it, expect } from "vitest";
import {
  createVisionDriver,
  scrollDelta,
  normalizeKeyChord,
  COMPUTER_TOOL_TYPE,
  COMPUTER_TOOL_NAME,
  COMPUTER_USE_BETA_HEADER,
  type ComputerAction,
} from "./vision-driver.js";
import type { DriverPage } from "@hypercrawl/core";

/**
 * A recording fake `DriverPage`. Only the surface the vision dispatcher touches is
 * meaningful (mouse*, keyboard*, screenshotPng); the rest throws if the dispatcher ever
 * reaches for it (it shouldn't — the dispatcher is mouse/keyboard/screenshot only), so a
 * regression that pulls in resolve/goto/etc. fails loudly rather than silently passing.
 * Every dispatched motion appends a single canonical string to `calls`, so a test asserts
 * the exact primitive + args the action produced.
 */
function recordingPage(opts: { png?: Buffer } = {}): DriverPage & { calls: string[] } {
  const calls: string[] = [];
  const unreachable = (name: string) => (): never => {
    throw new Error(`vision dispatcher must not call DriverPage.${name}`);
  };
  const dp: DriverPage = {
    // The dispatcher never reads these — guard them so a future regression is loud.
    url: () => "https://fake.test/",
    title: unreachable("title"),
    content: unreachable("content"),
    goto: unreachable("goto") as DriverPage["goto"],
    evaluate: unreachable("evaluate") as DriverPage["evaluate"],
    resolve: unreachable("resolve") as DriverPage["resolve"],
    newTab: unreachable("newTab") as DriverPage["newTab"],
    bringToFront: unreachable("bringToFront") as DriverPage["bringToFront"],
    isClosed: () => false,

    // The motion surface the dispatcher actually drives — each records one canonical line.
    mouseClick: async (x, y, button) => {
      // Mirror the adapters: a default-left click records bare coords; right/middle tags
      // the button. (The dispatcher passes the button explicitly for every click.)
      calls.push(button && button !== "left" ? `click:${x},${y}:${button}` : `click:${x},${y}`);
    },
    mouseMove: async (x, y) => {
      calls.push(`move:${x},${y}`);
    },
    mouseDoubleClick: async (x, y) => {
      calls.push(`dblclick:${x},${y}`);
    },
    mouseDrag: async (from, to) => {
      calls.push(`drag:${from.x},${from.y}->${to.x},${to.y}`);
    },
    mouseWheel: async (dx, dy) => {
      calls.push(`wheel:${dx},${dy}`);
    },
    keyboardType: async (t) => {
      calls.push(`type:${t}`);
    },
    keyboardPress: async (k) => {
      calls.push(`press:${k}`);
    },
    // PNG magic bytes by default; a test can override to assert the base64 round-trip.
    screenshotPng: async () => opts.png ?? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]),
  };
  return Object.assign(dp, { calls });
}

describe("vision-driver — exported tool constants (single source of truth)", () => {
  it("targets computer_20250124 / computer / computer-use-2025-01-24", () => {
    // These are the AUTHORITATIVE Computer-Use surface constants the loop declares the
    // tool + beta with. Pinning them here means a drift between the dispatcher's action
    // vocabulary and the tool the loop declares is a failing test, not a silent runtime
    // mismatch.
    expect(COMPUTER_TOOL_TYPE).toBe("computer_20250124");
    expect(COMPUTER_TOOL_NAME).toBe("computer");
    expect(COMPUTER_USE_BETA_HEADER).toBe("computer-use-2025-01-24");
  });
});

describe("vision-driver — scrollDelta (Computer-Use scroll click -> wheel pixels)", () => {
  it("maps each direction to the right signed (dx,dy) at 100px/click", () => {
    // down/right are positive deltas; up/left negative — browser wheel semantics. The
    // 100px/click factor is the dispatcher's SCROLL_PIXELS_PER_CLICK constant.
    expect(scrollDelta("down", 3)).toEqual({ dx: 0, dy: 300 });
    expect(scrollDelta("up", 2)).toEqual({ dx: 0, dy: -200 });
    expect(scrollDelta("right", 1)).toEqual({ dx: 100, dy: 0 });
    expect(scrollDelta("left", 4)).toEqual({ dx: -400, dy: 0 });
  });
});

describe("vision-driver — normalizeKeyChord (xdotool key vocab -> Playwright/Puppeteer)", () => {
  it("maps modifier + key aliases and preserves the + chord separator", () => {
    // ctrl->Control, cmd->Meta, Return->Enter, etc.; unknown parts pass through so
    // uncommon keys still reach keyboardPress unchanged.
    expect(normalizeKeyChord("ctrl+a")).toBe("Control+a");
    expect(normalizeKeyChord("cmd+shift+t")).toBe("Meta+Shift+t");
    expect(normalizeKeyChord("Return")).toBe("Enter");
    expect(normalizeKeyChord("alt+F4")).toBe("Alt+F4");
    expect(normalizeKeyChord("Escape")).toBe("Escape");
    // Pass-through: ArrowLeft has no alias and survives verbatim.
    expect(normalizeKeyChord("ArrowLeft")).toBe("ArrowLeft");
  });
});

describe("vision-driver — dispatch() action -> DriverPage call mapping", () => {
  it("screenshot -> screenshotPng() returned as base64 (no data: prefix), no motion call", async () => {
    // PNG bytes the test can decode back to assert the exact base64.
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const page = recordingPage({ png });
    const driver = createVisionDriver(page);

    const res = await driver.dispatch({ action: "screenshot" });
    expect(res.screenshot).toBe(png.toString("base64"));
    expect(res.screenshot?.startsWith("data:")).toBe(false);
    expect(res.text).toBeUndefined();
    // screenshot is not a motion — no mouse/keyboard call recorded.
    expect(page.calls).toEqual([]);
  });

  it("mouse_move -> mouseMove(x,y) and advances the tracked cursor", async () => {
    const page = recordingPage();
    const driver = createVisionDriver(page);
    const res = await driver.dispatch({ action: "mouse_move", coordinate: [12, 34] });
    expect(page.calls).toEqual(["move:12,34"]);
    expect(res.text).toContain("12");
    expect(driver.cursor()).toEqual([12, 34]);
  });

  it("left_click -> mouseClick(x,y,'left') (default-left, bare-coord record)", async () => {
    const page = recordingPage();
    const driver = createVisionDriver(page);
    await driver.dispatch({ action: "left_click", coordinate: [5, 6] });
    // Left button records WITHOUT a button tag (the default-left path the DOM driver uses).
    expect(page.calls).toEqual(["click:5,6"]);
    expect(driver.cursor()).toEqual([5, 6]);
  });

  it("right_click / middle_click -> mouseClick(x,y,button) with the button tagged", async () => {
    const page = recordingPage();
    const driver = createVisionDriver(page);
    await driver.dispatch({ action: "right_click", coordinate: [7, 8] });
    await driver.dispatch({ action: "middle_click", coordinate: [9, 10] });
    expect(page.calls).toEqual(["click:7,8:right", "click:9,10:middle"]);
  });

  it("double_click -> mouseDoubleClick(x,y)", async () => {
    const page = recordingPage();
    const driver = createVisionDriver(page);
    await driver.dispatch({ action: "double_click", coordinate: [20, 21] });
    expect(page.calls).toEqual(["dblclick:20,21"]);
    expect(driver.cursor()).toEqual([20, 21]);
  });

  it("left_click_drag -> mouseDrag(from,to); cursor ends at the drop point", async () => {
    const page = recordingPage();
    const driver = createVisionDriver(page);
    await driver.dispatch({
      action: "left_click_drag",
      start_coordinate: [1, 2],
      coordinate: [3, 4],
    });
    expect(page.calls).toEqual(["drag:1,2->3,4"]);
    // The drag ends at `coordinate` (the drop point), not at `start_coordinate`.
    expect(driver.cursor()).toEqual([3, 4]);
  });

  it("type -> keyboardType(text) verbatim", async () => {
    const page = recordingPage();
    const driver = createVisionDriver(page);
    const res = await driver.dispatch({ action: "type", text: "hello world" });
    expect(page.calls).toEqual(["type:hello world"]);
    expect(res.text).toContain("11"); // 11 chars
  });

  it("key -> keyboardPress(normalizeKeyChord(text)) (chord normalized)", async () => {
    const page = recordingPage();
    const driver = createVisionDriver(page);
    await driver.dispatch({ action: "key", text: "ctrl+a" });
    await driver.dispatch({ action: "key", text: "Return" });
    // ctrl->Control, Return->Enter — the dispatcher normalizes BEFORE pressing.
    expect(page.calls).toEqual(["press:Control+a", "press:Enter"]);
  });

  it("scroll with no coordinate -> mouseWheel(delta) only", async () => {
    const page = recordingPage();
    const driver = createVisionDriver(page);
    await driver.dispatch({ action: "scroll", scroll_direction: "down", scroll_amount: 3 });
    // 3 clicks down = +300px on dy; no preceding move (no coordinate given).
    expect(page.calls).toEqual(["wheel:0,300"]);
  });

  it("scroll WITH coordinate -> mouseMove(x,y) THEN mouseWheel(delta), in order", async () => {
    const page = recordingPage();
    const driver = createVisionDriver(page);
    await driver.dispatch({
      action: "scroll",
      scroll_direction: "up",
      scroll_amount: 2,
      coordinate: [50, 60],
    });
    // Move to the target first (so the wheel event hits that element), then scroll up = -200.
    expect(page.calls).toEqual(["move:50,60", "wheel:0,-200"]);
    expect(driver.cursor()).toEqual([50, 60]);
  });

  it("wait -> the injected timer with the right ms; no page interaction", async () => {
    const slept: number[] = [];
    const page = recordingPage();
    // Inject a recording, instant sleep so the test is fast AND asserts the duration.
    const driver = createVisionDriver(page, {
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    const res = await driver.dispatch({ action: "wait", duration: 2 });
    // 2 seconds -> 2000ms; no mouse/keyboard call.
    expect(slept).toEqual([2000]);
    expect(page.calls).toEqual([]);
    expect(res.text).toContain("2s");
  });

  it("cursor_position -> reports the tracked cursor; no page interaction", async () => {
    const page = recordingPage();
    const driver = createVisionDriver(page);
    // Move first so there's a non-origin position to report back.
    await driver.dispatch({ action: "mouse_move", coordinate: [11, 22] });
    page.calls.length = 0; // ignore the move; assert cursor_position alone
    const res = await driver.dispatch({ action: "cursor_position" });
    expect(page.calls).toEqual([]);
    expect(res.text).toContain("(11, 22)");
  });

  it("cursor() starts at the origin before any move", async () => {
    const page = recordingPage();
    const driver = createVisionDriver(page);
    expect(driver.cursor()).toEqual([0, 0]);
  });

  it("an out-of-union action throws a loud unsupported-action error", async () => {
    const page = recordingPage();
    const driver = createVisionDriver(page);
    // Force a value outside the ComputerAction union past the type system to prove the
    // exhaustiveness/default guard rejects it (rather than silently no-op'ing).
    await expect(
      driver.dispatch({ action: "teleport" } as unknown as ComputerAction),
    ).rejects.toThrow(/unsupported computer action/);
  });
});
