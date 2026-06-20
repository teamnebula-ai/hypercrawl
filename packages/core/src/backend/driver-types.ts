/**
 * Backend-neutral driving surface.
 *
 * The capture pipeline (Batch 1) only ever needed structural read/navigate surfaces
 * (`ActionablePage`/`NavigablePage`/`ChallengePage`/`ResponseEmitter`). The DOM-driven
 * LLM agent needs MORE than that: it resolves model-supplied targets (ref / selector /
 * role+text) to a concrete element and clicks/types it, falls back to raw x/y mouse +
 * keyboard, manages tabs, and takes screenshots. Those calls are Playwright-specific in
 * `@hypercrawl/agent`'s `driver.ts` today (`page.locator`, `getByRole`, `mouse`,
 * `keyboard`, `context.newPage`, `page.screenshot`, ...), which is why the agent has
 * been Playwright-only.
 *
 * `DriverPage` / `DriverHandle` factor that surface out so the agent's loop logic (the
 * ref-snapshot, resolve->x/y fallback, tab tracking) can run over EITHER backend. Both
 * the Playwright `Page` and the Puppeteer `Page` are adapted to this surface — the full
 * adapters live in `@hypercrawl/agent` (`createPlaywrightDriverPage` /
 * `createPuppeteerDriverPage`), but the INTERFACE lives here in core so both core's
 * `openDrivable` seam and the agent's `createDriver` reference one shared contract
 * without `@hypercrawl/agent` having to own a type `@hypercrawl/core` also needs.
 *
 * Default behavior is unchanged: the agent still runs on Playwright unless a job asks
 * for `backend: "puppeteer"`, and the Playwright adapter is a 1:1 mapping of today's
 * calls.
 */

import type { WaitUntil } from "../browser.js";
import type { EnginePage } from "./types.js";

/**
 * A resolved, live element the agent can act on. Produced by `DriverPage.resolve(...)`
 * from a ref / selector / role+text target; `null` resolution means "no element — use
 * the x/y mouse fallback instead". The fill-vs-type split mirrors the agent's existing
 * Playwright semantics: `fill` clears then sets (a single value replacement), `type`
 * appends keystrokes (e.g. into an already-populated field).
 */
export interface DriverHandle {
  /** Click the element (Playwright `locator.click` / Puppeteer `el.click`). */
  click(): Promise<void>;
  /** Clear the field and set its value (Playwright `fill`; Puppeteer focus+select-all+type). */
  fill(text: string): Promise<void>;
  /** Append keystrokes without clearing (Playwright `type`; Puppeteer `el.type`). */
  type(text: string): Promise<void>;
  /** Press Enter on the element (submit). */
  pressEnter(): Promise<void>;
}

/**
 * A live page normalized to the surface the agent driver needs. Satisfied by both
 * backends via their adapters in `@hypercrawl/agent`. The methods map 1:1 onto today's
 * Playwright-specific calls in `driver.ts` so the extracted (backend-neutral) loop logic
 * behaves identically on the Playwright path.
 */
export interface DriverPage {
  /** Current URL of the active page (sync, like Playwright's `page.url()`). */
  url(): string;
  /** Document title. */
  title(): Promise<string>;
  /** Full rendered HTML (for the markdown snapshot). */
  content(): Promise<string>;
  /** Navigate, waiting for the given lifecycle event. */
  goto(url: string, opts: { waitUntil: WaitUntil }): Promise<void>;
  /**
   * Run a function (or string expression) in the page. The function is passed as a
   * STRING or a `(arg) => T` callback so the same call works across runtimes; `arg`
   * is serialized to the page. Used by the agent's `read_page` ref-snapshot.
   */
  evaluate<T>(fn: string | ((arg: unknown) => T), arg?: unknown): Promise<T>;
  /**
   * Resolve a model-supplied target to a live element, preferring ref -> selector ->
   * role+text. `refs` maps a ref id (e.g. "e3") to the stable selector the last
   * snapshot assigned it, so a ref resolves to an exact element. Returns `null` when
   * only x/y coordinates were supplied (the caller then uses the mouse fallback).
   */
  resolve(
    p: { ref?: string; selector?: string; role?: string; text?: string },
    refs: Map<string, { selector: string }>,
  ): Promise<DriverHandle | null>;
  /** Raw mouse click at viewport coordinates (the x/y fallback). */
  mouseClick(x: number, y: number): Promise<void>;
  /** Scroll by a wheel delta (the agent's scroll action). */
  mouseWheel(dx: number, dy: number): Promise<void>;
  /** Type into the focused element via the keyboard (x/y fallback typing). */
  keyboardType(text: string): Promise<void>;
  /** Press a single key via the keyboard (e.g. "Enter", "Control+A"). */
  keyboardPress(key: string): Promise<void>;
  /** Open a new tab on the same browser/context and return it as a DriverPage. */
  newTab(): Promise<DriverPage>;
  /** Bring this page to the foreground (tab switch). */
  bringToFront(): Promise<void>;
  /** Whether this page has been closed out from under us. */
  isClosed(): boolean;
  /** Screenshot the page as PNG bytes (the agent base64-encodes for an image block). */
  screenshotPng(): Promise<Buffer>;
}

/**
 * What a backend's `openDrivable` hands back: the concrete live page plus a teardown
 * handle. `close()` tears down the context (and the browser, when `openDrivable` launched
 * it) — symmetric with `OpenedPage.close` on the capture path.
 *
 * SPEC DEVIATION (deliberate, layering-driven): the design's `openDrivable` signature is
 * `Promise<{ driver: DriverPage; close }>`, but the FULL `DriverPage` adapters
 * (`createPlaywrightDriverPage` / `createPuppeteerDriverPage`) are assigned to
 * `@hypercrawl/agent` in the same design (file change map), and `@hypercrawl/core` must NOT
 * depend on `@hypercrawl/agent`. So core cannot build the `DriverPage` here without either
 * duplicating those adapters in core or inverting the dependency. Instead, per the task's
 * explicit allowance ("if the adapter belongs in agent, core.openDrivable should expose the
 * concrete page + close"), core surfaces:
 *   - `page`: the live page typed as `EnginePage` (the engine's structural surface —
 *     `content`/`goto`/`on(...)`/etc.), kept so a future structural drive path can read it
 *     without a cast, and
 *   - `rawPage`: the same object typed `unknown`, which the agent layer wraps with its
 *     package-owned `createPlaywrightDriverPage`/`createPuppeteerDriverPage` into a
 *     `DriverPage`.
 * Today the only consumer (`withDrivablePage`) reads `rawPage` (casting it to the Playwright
 * `Page` so its `DrivablePage.page: Page` contract stays unchanged); `page` is the
 * structurally-typed twin of the same object, exercised by the contract test and available
 * for a structural consumer. The `DriverPage`/`DriverHandle` interfaces above are still
 * defined here in core so both packages share one contract.
 */
export interface OpenedDrivablePage {
  /**
   * The live page, normalized to the engine's structural surface (`EnginePage`). Backed by
   * a real Playwright `Page` or Puppeteer `Page`. This is the same underlying object as
   * `rawPage`, structurally typed; current consumers read `rawPage`, and the agent driver
   * wraps `rawPage` into a `DriverPage`.
   */
  page: EnginePage;
  /**
   * The same underlying page typed `unknown`, so core stays runtime-agnostic at this seam.
   * `withDrivablePage` casts it to the Playwright `Page` on the default path; the agent
   * adapter casts it to the matching runtime page for the puppeteer path.
   */
  rawPage: unknown;
  /** Tear down the context (and the browser when `openDrivable` launched it). */
  close(): Promise<void>;
}
