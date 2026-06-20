# HyperCrawl — Computer-use (vision) driver via Anthropic Computer Use — Batch 3 Design

- **Date:** 2026-06-20
- **Status:** Approved (design); pending implementation
- **Scope:** Batch 3 of the program. Stacked on Batch 2 (`feat/be-puppeteer-agent-learn-batch2`, PR #42).
- **Depends on:** Batch 1 headful mode + Batch 2 backend-neutral `DriverPage`.

## Why this pivoted from Vercept

The original Batch 3 named **Vercept** as the computer-use provider. Research (2026-06-20)
found Vercept has **no developer API** — its product Vy is a desktop, vision-first,
*no-API* agent by design — and Vercept is **being absorbed into Anthropic** (vercept.com
now shows the acquisition; Vy is winding down). There is nothing to integrate against.
The user approved pivoting to **Anthropic Computer Use**, which delivers the same goal
(a vision/screenshot driving modality for hard targets where DOM-driving fails), is
programmatic and available, and is the natural successor (Vercept is now Anthropic).

## Summary

Add a **vision driving modality** as a third driver alongside the DOM-driven agent
(Batch 2). It drives the **same headful live page** via **Anthropic Computer Use**
(a client-side tool): the loop screenshots the page, Claude returns computer-tool
actions (click at x/y, type, key, scroll, …), and we dispatch them onto the page's
mouse/keyboard, returning a fresh screenshot as the tool result — until the task is
done. Selected per job via `driver: "dom" | "vision"` on the agent tool (default `dom`).

## Goal & non-goals

**Goal:** for targets where DOM snapshots fail (canvas UIs, heavy obfuscation, visual-only
controls), Claude can operate the page like a human via screenshots + coordinate actions,
over the existing headful Puppeteer/Playwright page, selected per job. Default behavior
(DOM driver) unchanged.

**Non-goals (Batch 3):** OS-/desktop-scoped computer use (this is **browser-scoped** —
actions dispatch to the page, not the host desktop); form-submission orchestration
(Batch 4); any change to the DOM driver or learn mode.

## Authoritative API note (do NOT guess)

The exact Computer Use **tool `type`** (e.g. `computer_2025xxxx`), **`anthropic-beta`
header**, tool params (`display_width_px`/`display_height_px`/`display_number`), and the
**action set** (`screenshot`, `mouse_move`, `left_click`, `double_click`,
`left_click_drag`, `type`, `key`, `scroll` with `scroll_direction`/`scroll_amount`,
`wait`, `cursor_position`, …) and the supported **models** MUST be taken from the
**`claude-api` skill** (and the live `@anthropic-ai/sdk` types) at implementation time —
not from memory. Computer Use is a **client-side, beta** tool: Claude returns `tool_use`
blocks with actions; we execute them and return a `tool_result` containing a screenshot
image block. Use `model: "claude-opus-4-8"` (the repo default) unless the skill says a
different model is required for the chosen computer tool version.

## Architecture

### 1. Reuse the headful `DriverPage` (Batch 1 + 2)

The vision driver opens the page through the existing `withDrivablePage`
(`backend`/`headless` already wired) and drives the Batch 2 `DriverPage`. The computer-use
action dispatcher maps each Claude action onto `DriverPage` primitives:

| Computer action | DriverPage call |
|---|---|
| `screenshot` | `screenshotPng()` → base64 PNG image block |
| `mouse_move [x,y]` | (new) `mouseMove(x,y)` |
| `left_click [x,y]` | `mouseClick(x,y)` |
| `double_click [x,y]` | (new) `mouseDoubleClick(x,y)` |
| `right_click` / `middle_click` | (new) `mouseClick(x,y,{button})` |
| `left_click_drag [x,y]→[x,y]` | (new) `mouseDrag(from,to)` |
| `type "text"` | `keyboardType(text)` |
| `key "ctrl+a"` | `keyboardPress(combo)` (Batch 2 already splits chords) |
| `scroll dir amount` | `mouseWheel(dx,dy)` |
| `wait` | a plain timer |
| `cursor_position` | tracked locally |

`DriverPage` (frozen in Batch 2) gains a **small additive extension** —
`mouseMove`, `mouseDoubleClick`, `mouseDrag`, and a `button` option on click — implemented
on both the Playwright and Puppeteer adapters. Existing `DriverPage` consumers are
unaffected (additive only).

### 2. Coordinate fidelity

The page **viewport is pinned** to the computer tool's `display_width_px` ×
`display_height_px` (e.g. 1280×800) so Claude's coordinates map 1:1 to page pixels — no
scaling math. The driver sets the viewport when opening the page and passes the same
dimensions in the tool definition. If a target needs a different size, both move together.

### 3. The vision loop

A new module (`@hypercrawl/agent` `vision-driver.ts` + `vision-loop.ts`) mirroring the
DOM loop's shape but using Computer Use:

1. Open headful `DriverPage`; navigate to the start URL.
2. Send the goal + a first `screenshot` to Claude with the computer tool declared
   (beta header set), `model: claude-opus-4-8`.
3. On each `tool_use` action: dispatch via the action→DriverPage map, take a new
   screenshot, return it as the `tool_result`. Loop until `end_turn` / a max-steps /
   max-cost guard.
4. Honor the existing `withDrivablePage` `backend`/`headless` options (headful is the
   norm for vision; on the server it runs under the Batch 1 xvfb story).

Reuse the agent package's existing Anthropic client setup (`model.ts`); **bump
`@anthropic-ai/sdk`** from the pinned `^0.39.0` if the computer tool type / beta path
needs a newer SDK (verify against the claude-api skill).

### 4. Per-job selection

The `hypercrawl_agent` MCP tool gains `driver: "dom" | "vision"` (default `dom`) plus the
existing `backend`/`headless`. `dom` runs Batch 2's DOM agent; `vision` runs this loop.
A `maxSteps` / `maxUsd` guard bounds the vision loop (screenshots + model calls are the
cost driver).

## What stays shared / unchanged

`withDrivablePage`, both backends, the DOM driver and its loop, learn mode, capture, the
session store. Vision is purely additive: a new loop + a thin action dispatcher + the
small `DriverPage` motion extension.

## Testing

- **Unit (fakes):** the action→DriverPage dispatcher — every computer action maps to the
  right `DriverPage` call with correct args (coordinates, button, scroll delta, chord
  keys); screenshot → base64 image block; max-steps guard trips.
- **Loop (fake model):** a recorded/stubbed sequence of computer `tool_use` actions drives
  a fake `DriverPage` to completion; verifies tool_result screenshots are returned and the
  loop terminates on `end_turn`.
- **Gated real smoke (`skipIf(!puppeteerInstalled)`):** dispatch a synthetic computer
  `tool_use` (e.g. `left_click [x,y]`, `type`) against a real headful Puppeteer fixture
  page and assert the page state changed (no real model needed — the dispatcher is what's
  exercised). A full model-in-the-loop smoke is gated on `ANTHROPIC_API_KEY` and skipped
  by default.
- Full suite + typecheck stay green; DOM/learn/capture tests unchanged.

## File change map (Batch 3)

**New:** `packages/agent/src/vision-driver.ts` (action dispatcher over DriverPage),
`packages/agent/src/vision-loop.ts` (computer-use model loop), + tests.

**Edit:** `packages/core/src/backend/driver-types.ts` (additive `mouseMove`/
`mouseDoubleClick`/`mouseDrag`/click `button`), `agent/src/driver-playwright.ts` +
`driver-puppeteer.ts` (implement the new motions), `agent/src/index.ts` (exports),
`mcp-server` agent tool (+`driver` enum), `packages/agent/package.json` (bump
`@anthropic-ai/sdk` if required).

**Unchanged:** DOM driver loop, learn mode, capture path, both backends' open/openDrivable.

## Risks

- **SDK version / computer tool surface:** `@anthropic-ai/sdk ^0.39.0` is old; the computer
  tool type + beta header may need a bump. Verify against the claude-api skill; bump and
  re-run the suite. (Tool defs can also be passed structurally if a clean typed path
  isn't available — but prefer the typed SDK path.)
- **Cost/latency:** each step is a screenshot + a model call. The `maxSteps`/`maxUsd` guard
  is mandatory; default conservative.
- **Headful on the server:** vision wants a real display; relies on the Batch 1 xvfb story.
  The unit/dispatcher tests don't need a model; the model-in-the-loop smoke is opt-in.
