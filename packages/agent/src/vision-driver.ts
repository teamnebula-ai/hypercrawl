/**
 * @hypercrawl/agent — vision-driver.ts (Batch 3).
 *
 * A PURE action dispatcher that maps each Anthropic Computer-Use action onto the
 * backend-neutral `DriverPage` motion surface (see
 * `@hypercrawl/core/backend/driver-types`). This is the "Architecture §2" piece of
 * the Batch 3 design: the screenshot->action->screenshot vision LOOP (the model
 * calls, the beta header, the SDK wiring) is built ON TOP of this in `vision-loop.ts`
 * — NOT here. Keeping the dispatcher pure over `DriverPage` (no Anthropic client, no
 * network, no global state beyond the locally-tracked cursor) is what makes it
 * unit-testable with a fake `DriverPage`.
 *
 * AUTHORITATIVE SURFACE (verified against the installed `@anthropic-ai/sdk` types and
 * the claude-api skill at implementation time, per the spec's "do NOT guess" note):
 *   - Computer-Use tool `type`: `computer_20250124`
 *   - `anthropic-beta` header: `computer-use-2025-01-24`
 *   - tool def params: `display_width_px`, `display_height_px`, `display_number?`
 *   - the action set below is the `computer_20250124` action vocabulary.
 * These constants are exported so the loop (next task) declares the tool consistently
 * with what this dispatcher actually handles, and so a drift between the two is a
 * single-source-of-truth change here.
 *
 * COORDINATE FIDELITY: the design pins the page viewport to `display_width_px` ×
 * `display_height_px`, so Computer-Use `[x, y]` coordinates map 1:1 onto page pixels
 * — this dispatcher does NO scaling. It forwards the model's coordinates straight to
 * the `DriverPage` mouse primitives.
 *
 * BROWSER-SCOPED (not desktop): every action dispatches to the page's mouse/keyboard
 * via `DriverPage`, never to the host desktop. There is intentionally no OS-level
 * action here.
 */

import type { DriverPage } from "@hypercrawl/core";

/**
 * The Computer-Use tool version this dispatcher targets. The loop declares the tool
 * with `{ type: COMPUTER_TOOL_TYPE, name: COMPUTER_TOOL_NAME, display_width_px, ... }`
 * and the `COMPUTER_USE_BETA_HEADER` beta flag.
 */
export const COMPUTER_TOOL_TYPE = "computer_20250124" as const;
/** The conventional tool name Claude expects for the computer tool. */
export const COMPUTER_TOOL_NAME = "computer" as const;
/** The `anthropic-beta` header value enabling the computer tool above. */
export const COMPUTER_USE_BETA_HEADER = "computer-use-2025-01-24" as const;

/**
 * A viewport coordinate as Computer-Use emits it: a `[x, y]` tuple in CSS pixels,
 * top-left origin. With the viewport pinned to the tool's display size these map 1:1
 * to page pixels.
 */
export type Coordinate = [x: number, y: number];

/** Scroll direction vocabulary for the `scroll` action (Computer-Use `scroll_direction`). */
export type ScrollDirection = "up" | "down" | "left" | "right";

/**
 * The Computer-Use (`computer_20250124`) action set, as a discriminated union keyed
 * by `action`. This mirrors the shapes the model emits inside a `computer` tool_use
 * block's `input`. It is defined HERE (rather than imported from the SDK) so the
 * dispatcher is a pure, self-contained function over its own value type — the loop
 * is responsible for parsing/validating raw model input into one of these before
 * dispatch. Only the actions this dispatcher meaningfully supports are modeled; the
 * dispatcher rejects anything else with a clear error (so an unhandled action is a
 * loud failure the loop can surface, not a silent no-op).
 */
export type ComputerAction =
  /** Capture the current viewport — returns a base64 PNG (no data: prefix). */
  | { action: "screenshot" }
  /** Move the cursor to `coordinate` without clicking. */
  | { action: "mouse_move"; coordinate: Coordinate }
  /** Left-click at `coordinate`. */
  | { action: "left_click"; coordinate: Coordinate }
  /** Right-click at `coordinate`. */
  | { action: "right_click"; coordinate: Coordinate }
  /** Middle-click at `coordinate`. */
  | { action: "middle_click"; coordinate: Coordinate }
  /** Double-click at `coordinate`. */
  | { action: "double_click"; coordinate: Coordinate }
  /** Press, drag from `start_coordinate` to `coordinate`, release. */
  | { action: "left_click_drag"; start_coordinate: Coordinate; coordinate: Coordinate }
  /** Type a literal string at the current focus. */
  | { action: "type"; text: string }
  /** Press a key or chord, e.g. "Return", "ctrl+a" (xdotool-style; normalized below). */
  | { action: "key"; text: string }
  /** Scroll `scroll_amount` clicks in `scroll_direction`, optionally after moving to `coordinate`. */
  | {
      action: "scroll";
      scroll_direction: ScrollDirection;
      scroll_amount: number;
      coordinate?: Coordinate;
    }
  /** Wait `duration` seconds (a plain timer — no page interaction). */
  | { action: "wait"; duration: number }
  /** Report the locally-tracked cursor position (no page interaction). */
  | { action: "cursor_position" };

/**
 * The outcome of dispatching one action. The loop turns this into the model-facing
 * `tool_result`:
 *  - `screenshot` (base64 PNG, no prefix) is present for the `screenshot` action and
 *    is what the loop wraps in an image block;
 *  - `text` is a short human/model-readable note for non-screenshot actions (e.g. the
 *    cursor position, or "scrolled down 3"). Either field may be absent.
 *
 * This deliberately mirrors the existing `DriverResult` spirit (text + optional
 * screenshot) but is its own type so the dispatcher stays decoupled from the DOM
 * driver's tool-result conventions.
 */
export interface VisionActionResult {
  /** Base64 PNG (no `data:` prefix) — set only for the `screenshot` action. */
  screenshot?: string;
  /** Short outcome text — set for non-screenshot actions. */
  text?: string;
}

/**
 * Pixels scrolled per Computer-Use "scroll click". Computer-Use expresses scroll as a
 * direction + an integer `scroll_amount` of clicks; `DriverPage.mouseWheel` takes a
 * pixel delta. A click ≈ a typical wheel notch; 100px is a reasonable, deterministic
 * mapping (tunable in one place). Kept as a constant so tests can assert the exact
 * delta and a future tweak is one edit.
 */
const SCROLL_PIXELS_PER_CLICK = 100;

/**
 * Translate a Computer-Use key/chord spec (xdotool-style, e.g. "Return", "ctrl+a",
 * "cmd+shift+t") into the `+`-joined chord `DriverPage.keyboardPress` consumes. The
 * Batch 2 `keyboardPress` already splits a "Mod+Key" chord into down/press/up on
 * Puppeteer and uses Playwright's native chord on Playwright, so the only job here is
 * to normalize the separator and common modifier aliases.
 *
 * Computer-Use uses `+` to join chord parts (it is xdotool-derived), which is already
 * the separator `keyboardPress` expects, so the main normalization is mapping aliases
 * ("ctrl"->"Control", "cmd"/"super"->"Meta", "alt"/"option"->"Alt") and a few key
 * names ("Return"->"Enter") to the Playwright/Puppeteer key vocabulary. Unknown parts
 * pass through unchanged so uncommon keys still work.
 */
export function normalizeKeyChord(text: string): string {
  const aliasFor = (part: string): string => {
    const p = part.trim();
    switch (p.toLowerCase()) {
      case "ctrl":
      case "control":
        return "Control";
      case "cmd":
      case "command":
      case "super":
      case "meta":
        return "Meta";
      case "alt":
      case "option":
        return "Alt";
      case "shift":
        return "Shift";
      case "return":
      case "enter":
        return "Enter";
      case "esc":
      case "escape":
        return "Escape";
      case "tab":
        return "Tab";
      case "space":
        return " ";
      case "backspace":
        return "Backspace";
      case "delete":
      case "del":
        return "Delete";
      // Pass anything else through unchanged (single letters, ArrowLeft, F5, etc.).
      default:
        return p;
    }
  };
  return text
    .split("+")
    .map(aliasFor)
    .join("+");
}

/**
 * Map a scroll direction + click count to a `(dx, dy)` wheel delta. Down/right are
 * positive deltas, up/left negative — matching browser wheel semantics. Exported for
 * direct unit testing of the delta math.
 */
export function scrollDelta(
  direction: ScrollDirection,
  amount: number,
): { dx: number; dy: number } {
  const px = amount * SCROLL_PIXELS_PER_CLICK;
  switch (direction) {
    case "up":
      return { dx: 0, dy: -px };
    case "down":
      return { dx: 0, dy: px };
    case "left":
      return { dx: -px, dy: 0 };
    case "right":
      return { dx: px, dy: 0 };
  }
}

/**
 * A stateful dispatcher over ONE `DriverPage`. The only state it owns is the locally-
 * tracked cursor position (Computer-Use's `cursor_position` action expects the client
 * to report where the cursor is, and the page itself exposes no read-back), which is
 * updated on every action that moves the mouse. Everything else is delegated to the
 * `DriverPage` motion primitives.
 *
 * Construct one per vision run via {@link createVisionDriver}; the loop calls
 * `dispatch(action)` for each model-emitted Computer-Use action and returns the result
 * as the tool_result.
 */
export interface VisionDriver {
  /** Execute one Computer-Use action against the page. */
  dispatch(action: ComputerAction): Promise<VisionActionResult>;
  /** The last cursor position this dispatcher tracked (Computer-Use coordinate). */
  cursor(): Coordinate;
}

/**
 * Build a {@link VisionDriver} over a `DriverPage`. PURE in the sense that matters for
 * testing: it touches nothing but the supplied `DriverPage` (and an injectable timer
 * for `wait`), so a fake `DriverPage` fully exercises every branch with no browser and
 * no model.
 *
 * @param page  the backend-neutral page to drive.
 * @param opts.sleep  injectable delay (ms -> Promise) for the `wait` action; defaults
 *   to a real `setTimeout`. Tests pass a no-op/recording fake to keep them instant and
 *   to assert the requested duration.
 */
export function createVisionDriver(
  page: DriverPage,
  opts: { sleep?: (ms: number) => Promise<void> } = {},
): VisionDriver {
  const sleep =
    opts.sleep ?? ((ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)));

  // Locally-tracked cursor; Computer-Use starts the run with the cursor at the origin
  // and updates it on every move/click/drag. `cursor_position` reads this back.
  let cursorX = 0;
  let cursorY = 0;

  const setCursor = (x: number, y: number): void => {
    cursorX = x;
    cursorY = y;
  };

  return {
    cursor(): Coordinate {
      return [cursorX, cursorY];
    },

    async dispatch(action: ComputerAction): Promise<VisionActionResult> {
      switch (action.action) {
        case "screenshot": {
          // screenshotPng() returns PNG bytes; the loop wraps the base64 in an image
          // block (no data: prefix), matching the DOM driver's screenshot convention.
          const buf = await page.screenshotPng();
          return { screenshot: buf.toString("base64") };
        }

        case "mouse_move": {
          const [x, y] = action.coordinate;
          await page.mouseMove(x, y);
          setCursor(x, y);
          return { text: `moved to (${x}, ${y})` };
        }

        case "left_click": {
          const [x, y] = action.coordinate;
          await page.mouseClick(x, y, "left");
          setCursor(x, y);
          return { text: `left_click at (${x}, ${y})` };
        }

        case "right_click": {
          const [x, y] = action.coordinate;
          await page.mouseClick(x, y, "right");
          setCursor(x, y);
          return { text: `right_click at (${x}, ${y})` };
        }

        case "middle_click": {
          const [x, y] = action.coordinate;
          await page.mouseClick(x, y, "middle");
          setCursor(x, y);
          return { text: `middle_click at (${x}, ${y})` };
        }

        case "double_click": {
          const [x, y] = action.coordinate;
          await page.mouseDoubleClick(x, y);
          setCursor(x, y);
          return { text: `double_click at (${x}, ${y})` };
        }

        case "left_click_drag": {
          const [fx, fy] = action.start_coordinate;
          const [tx, ty] = action.coordinate;
          await page.mouseDrag({ x: fx, y: fy }, { x: tx, y: ty });
          // The cursor ends at the drop point.
          setCursor(tx, ty);
          return { text: `left_click_drag (${fx}, ${fy}) -> (${tx}, ${ty})` };
        }

        case "type": {
          await page.keyboardType(action.text);
          return { text: `typed ${action.text.length} chars` };
        }

        case "key": {
          const chord = normalizeKeyChord(action.text);
          await page.keyboardPress(chord);
          return { text: `pressed ${chord}` };
        }

        case "scroll": {
          // Computer-Use optionally positions the cursor before scrolling; honor it so
          // the wheel event targets the intended element.
          if (action.coordinate) {
            const [x, y] = action.coordinate;
            await page.mouseMove(x, y);
            setCursor(x, y);
          }
          const { dx, dy } = scrollDelta(action.scroll_direction, action.scroll_amount);
          await page.mouseWheel(dx, dy);
          return { text: `scrolled ${action.scroll_direction} ${action.scroll_amount}` };
        }

        case "wait": {
          // A plain timer (seconds -> ms). No page interaction; lets the model pause
          // for a transition/animation before its next screenshot.
          await sleep(action.duration * 1000);
          return { text: `waited ${action.duration}s` };
        }

        case "cursor_position": {
          // Report the locally-tracked cursor; no page interaction.
          return { text: `cursor at (${cursorX}, ${cursorY})` };
        }

        default: {
          // Exhaustiveness guard: a new action variant added to ComputerAction without
          // a case here is a compile error (never reached at runtime). The cast keeps
          // the message useful if an out-of-union value is forced through at runtime.
          const _exhaustive: never = action;
          throw new Error(
            `vision-driver: unsupported computer action ${JSON.stringify(_exhaustive)}`,
          );
        }
      }
    },
  };
}
