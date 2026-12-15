/**
 * @hypercrawl/agent — Playwright `DriverPage` adapter.
 *
 * Maps the backend-neutral `DriverPage`/`DriverHandle` surface (defined in
 * `@hypercrawl/core/backend/driver-types`) onto a live Playwright `Page`. Every
 * method here is a 1:1 lift of a call that used to live inline in `driver.ts`'s
 * `createPlaywrightDriver`, so the extracted backend-neutral loop (`createDriver`)
 * behaves BYTE-FOR-BYTE identically on the Playwright path:
 *  - `resolve(...)` reproduces the old `resolveLocator` precedence exactly
 *    (ref -> selector -> role+text -> text), returning a `DriverHandle` that wraps
 *    a Playwright `Locator` (`fill`/`type`/`press`/`click`); `null` -> x/y fallback.
 *  - `evaluate` / `mouseClick` / `mouseWheel` / `keyboardType` / `keyboardPress` /
 *    `content` / `title` / `url` / `goto` / `screenshotPng` are the same Playwright
 *    primitives the old driver called.
 *  - `newTab` opens a tab on the SAME BrowserContext (`context.newPage()`), matching
 *    the old `context.newPage()` tab seam, and wraps it as another `DriverPage` so the
 *    loop's tab tracking is backend-agnostic.
 *
 * This adapter owns NO loop state (refs map, active-tab index): that all lives in
 * `createDriver`. It is a pure translation layer over one page.
 */

import type { Locator, Page, Request } from "playwright";
import type { DriverHandle, MouseButton, NavigationResponseInfo } from "@hypercrawl/core";
import type { WaitUntil } from "@hypercrawl/core";
import type { AriaCapablePage, HumanHandle } from "./driver.js";
import { ACTIONABLE_AT, CARET_TO_END, PRESS_RECT, TARGET_STATE } from "./human-dom.js";

/** Ref-step probes (HYPERCRAWL_SNAPSHOT) wait this long for the element, not Playwright's 30 s. */
const PROBE_TIMEOUT_MS = 1500;

/** The network is idle once no request has been in flight for this long (as Puppeteer's idleTime). */
const NETWORK_IDLE_MS = 500;
const NETWORK_POLL_MS = 50;

/** In-flight requests of one page, counted live (Playwright's "networkidle" load state fires once per document). */
interface NetworkTracker {
  inFlight: Set<Request>;
  /** When the in-flight set last changed. */
  lastActivity: number;
  closed: boolean;
}

/** One tracker per page, shared by every adapter over it; its listeners come off when the page closes. */
const trackers = new WeakMap<Page, NetworkTracker>();

function networkTracker(page: Page): NetworkTracker | undefined {
  const known = trackers.get(page);
  if (known) return known;
  if (typeof (page as { on?: unknown }).on !== "function" || typeof (page as { off?: unknown }).off !== "function") return undefined;
  const t: NetworkTracker = { inFlight: new Set(), lastActivity: Date.now(), closed: false };
  const started = (r: Request) => {
    t.inFlight.add(r);
    t.lastActivity = Date.now();
  };
  const ended = (r: Request) => {
    if (t.inFlight.delete(r)) t.lastActivity = Date.now();
  };
  const close = () => {
    t.closed = true;
    t.inFlight.clear();
    page.off("request", started);
    page.off("requestfinished", ended);
    page.off("requestfailed", ended);
    page.off("close", close);
    trackers.delete(page);
  };
  page.on("request", started);
  page.on("requestfinished", ended);
  page.on("requestfailed", ended);
  page.on("close", close);
  trackers.set(page, t);
  return t;
}

/** True once no request has been in flight for NETWORK_IDLE_MS, within `timeoutMs`; false otherwise. */
async function waitForLiveNetworkIdle(t: NetworkTracker, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (t.closed) return false;
    const now = Date.now();
    if (t.inFlight.size === 0 && now - t.lastActivity >= NETWORK_IDLE_MS) return true;
    if (now >= deadline) return false;
    await new Promise((r) => setTimeout(r, Math.min(NETWORK_POLL_MS, Math.max(1, deadline - now))));
  }
}

/** Wrap a resolved Playwright Locator as a backend-neutral DriverHandle. */
function handleFor(loc: Locator): HumanHandle {
  return {
    // Human-pacer primitives: the element's viewport box, bring it on screen, focus.
    boundingBox: async () => {
      const box = await loc.boundingBox();
      if (!box) return box;
      // A wrapped inline element: press its widest line box, not the box spanning the lines.
      let r: { dx: number; dy: number; width: number; height: number } | null = null;
      try {
        r = await loc.evaluate(PRESS_RECT);
      } catch {
        r = null;
      }
      return r ? { x: box.x + r.dx, y: box.y + r.dy, width: r.width, height: r.height } : box;
    },
    scrollIntoView: () => loc.scrollIntoViewIfNeeded(),
    focus: () => loc.focus(),
    actionable: (fx: number, fy: number) => loc.evaluate(ACTIONABLE_AT, [fx, fy] as [number, number]),
    caretToEnd: () => loc.evaluate(CARET_TO_END),
    // Ref-step probes and select (HYPERCRAWL_SNAPSHOT); short timeouts so a stale ref fails fast.
    state: (scroll: boolean) => loc.evaluate(TARGET_STATE, scroll, { timeout: PROBE_TIMEOUT_MS }),
    hitTest: () => loc.evaluate(ACTIONABLE_AT, [0.5, 0.5] as [number, number], { timeout: PROBE_TIMEOUT_MS }),
    selectOption: async (value: string) => {
      await loc.selectOption(value, { timeout: 5000 });
    },
    click: () => loc.click(),
    // fill = clear + set value (single value replacement); type = append keystrokes.
    fill: (text: string) => loc.fill(text),
    type: (text: string) => loc.type(text),
    pressEnter: () => loc.press("Enter"),
    setInputFiles: (paths: string[]) => loc.setInputFiles(paths),
  };
}

/**
 * Adapt a live Playwright `Page` to the `DriverPage` surface. Identical behavior to
 * the inline calls in today's `createPlaywrightDriver` — this is the seam that keeps
 * the Playwright path unchanged after the loop logic was extracted into `createDriver`.
 */
export function createPlaywrightDriverPage(page: Page): AriaCapablePage {
  let navigationResponse: NavigationResponseInfo | undefined;
  const network = networkTracker(page);
  // AI-mode aria snapshots (Playwright >= 1.5x) carry [ref=eN] refs that resolve via
  // the `aria-ref=` selector engine. Absent on older Playwright: the driver keeps DOM.
  const ariaSnapshot = typeof (page as { ariaSnapshot?: unknown }).ariaSnapshot === "function"
    ? { ariaSnapshot: (): Promise<string> => page.ariaSnapshot({ mode: "ai" }) }
    : {};
  return {
    ...ariaSnapshot,
    url(): string {
      return page.url();
    },
    title(): Promise<string> {
      return page.title();
    },
    content(): Promise<string> {
      return page.content();
    },
    async goto(url: string, opts: { waitUntil: WaitUntil }): Promise<void> {
      navigationResponse = undefined;
      const response = await page.goto(url, { waitUntil: opts.waitUntil });
      if (response) {
        navigationResponse = {
          status: response.status(),
          contentType: response.headers()["content-type"],
        };
      }
    },
    navigationResponse: () => navigationResponse,
    // A live count of the page's in-flight requests, kept outside the page: nothing runs in
    // the page for this. (The "networkidle" load state fires once per document, so a page
    // that polls after it would still read as idle.)
    waitForNetworkIdle: (timeoutMs: number): Promise<boolean> =>
      network
        ? waitForLiveNetworkIdle(network, timeoutMs)
        : page.waitForLoadState("networkidle", { timeout: timeoutMs }).then(() => true, () => false),
    // Playwright's page.evaluate accepts a (arg) => T callback and a serializable arg,
    // exactly the shape the agent's read_page snapshot uses. The DriverPage signature
    // also permits a string expression; both are valid Playwright evaluate inputs.
    evaluate<T>(fn: string | ((arg: unknown) => T), arg?: unknown): Promise<T> {
      // Playwright types page.evaluate's overloads tightly; the DriverPage contract is
      // intentionally looser (string | fn) so both runtimes satisfy it. Cast at this
      // single boundary to bridge the two without leaking Playwright types upward.
      return page.evaluate(fn as never, arg as never) as Promise<T>;
    },
    async resolve(
      p: { ref?: string; selector?: string; role?: string; text?: string },
      refs: Map<string, { selector: string }>,
    ): Promise<DriverHandle | null> {
      // Exact precedence from the old resolveLocator: ref -> selector -> role+text -> text.
      if (p.ref) {
        const entry = refs.get(p.ref);
        if (entry) return handleFor(page.locator(entry.selector).first());
      }
      if (p.selector) return handleFor(page.locator(p.selector).first());
      if (p.role && p.text) {
        // role is an aria role string; getByRole with an accessible name.
        return handleFor(
          page
            .getByRole(p.role as Parameters<Page["getByRole"]>[0], { name: p.text })
            .first(),
        );
      }
      if (p.text) return handleFor(page.getByText(p.text).first());
      // No targeting fields -> the loop uses the x/y mouse fallback.
      return null;
    },
    mouseClick(x: number, y: number, button: MouseButton = "left"): Promise<void> {
      // Default "left" path issues the bare two-arg click — byte-for-byte the call the
      // DOM driver always made — so the Playwright path stays unchanged. Only a non-left
      // button (from the vision dispatcher's right/middle click) passes the { button }
      // option, since Playwright's default button is already "left".
      return button === "left"
        ? page.mouse.click(x, y)
        : page.mouse.click(x, y, { button });
    },
    mouseMove(x: number, y: number): Promise<void> {
      return page.mouse.move(x, y);
    },
    // Raw primitives for the human pacer (press hold times, per-key down/up).
    mouseDown: (): Promise<void> => page.mouse.down(),
    mouseUp: (): Promise<void> => page.mouse.up(),
    keyDown: (key: string): Promise<void> => page.keyboard.down(key),
    keyUp: (key: string): Promise<void> => page.keyboard.up(key),
    insertText: (text: string): Promise<void> => page.keyboard.insertText(text),
    mouseDoubleClick(x: number, y: number): Promise<void> {
      // clickCount: 2 issues a native double-click (matching the Computer-Use action).
      return page.mouse.click(x, y, { clickCount: 2 });
    },
    async mouseDrag(
      from: { x: number; y: number },
      to: { x: number; y: number },
    ): Promise<void> {
      // Press at the origin, move to the target along a real path, then release — so
      // the page's dragstart/dragover/drop (and pointer) handlers fire as for a human
      // drag, rather than a teleport. Left button only (the Computer-Use drag action).
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y);
      await page.mouse.up();
    },
    mouseWheel(dx: number, dy: number): Promise<void> {
      return page.mouse.wheel(dx, dy);
    },
    keyboardType(text: string): Promise<void> {
      return page.keyboard.type(text);
    },
    keyboardPress(key: string): Promise<void> {
      return page.keyboard.press(key);
    },
    async newTab(): Promise<AriaCapablePage> {
      // Tabs open on the SAME BrowserContext as the initial page (the old seam), so
      // they share the realistic context/session and the driver can drive many pages.
      const newPage = await page.context().newPage();
      return createPlaywrightDriverPage(newPage);
    },
    bringToFront(): Promise<void> {
      return page.bringToFront();
    },
    isClosed(): boolean {
      return page.isClosed();
    },
    async screenshotPng(): Promise<Buffer> {
      return page.screenshot({ type: "png" });
    },
  };
}
