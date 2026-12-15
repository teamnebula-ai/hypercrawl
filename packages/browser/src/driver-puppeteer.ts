/**
 * @hypercrawl/agent — Puppeteer `DriverPage` adapter.
 *
 * Maps the backend-neutral `DriverPage`/`DriverHandle` surface onto a live Puppeteer
 * `Page`, so the SAME extracted loop (`createDriver`) drives a puppeteer-extra-stealth
 * page with no Playwright-specific calls. Puppeteer has no `locator`/`getByRole`/
 * `getByText`/`fill`, so the adapter bridges those:
 *
 *  - `resolve(...)` mirrors the Playwright precedence (ref -> selector -> role+text ->
 *    text). The agent's primary path is `ref`, and the shared read_page snapshot stamps
 *    every interactive element with a `data-hc-ref="hc-ref-N"` marker, so a ref resolves
 *    to an EXACT element via `page.$('[data-hc-ref="..."]')`. The role+text / text
 *    fallbacks have no Puppeteer query primitive, so they're resolved by an in-page
 *    `evaluate` that walks the interactive elements, matches accessible-name/role the
 *    same way the snapshot does, stamps the winner with a one-off marker, and returns its
 *    selector — which is then `page.$`'d into a real handle.
 *  - `DriverHandle` over a Puppeteer `ElementHandle`: `fill` = focus + select-all +
 *    `el.type` (no native fill); `type` = `el.type`; `pressEnter` = `el.press('Enter')`;
 *    `click` = `el.click`.
 *  - mouse/keyboard via `page.mouse`/`page.keyboard`; `newTab` inherits backend setup;
 *    `screenshotPng` via `page.screenshot({type:'png',encoding:'binary'})`.
 *
 * The adapter is a pure translation layer over one page; the loop owns refs/tab state.
 */

import type { ElementHandle, KeyInput, Page } from "puppeteer";
import type { DriverHandle, DriverPage, MouseButton, NavigationResponseInfo } from "@hypercrawl/core";
import type { WaitUntil } from "@hypercrawl/core";
import { newPuppeteerTab } from "@hypercrawl/core";
import type { AriaCapablePage, HumanHandle } from "./driver.js";
import { ACTIONABLE_AT, CARET_TO_END, PRESS_RECT, CONTROL_CHARS, SELECT_ALL_IN } from "./human-dom.js";

/**
 * Select-all chord keys per platform: a clear-before-type needs Meta+A on macOS and
 * Control+A elsewhere. Puppeteer's `keyboard.press` takes a single key (no chords), so
 * we hold the modifier down, press "a", and release — replacing the selection on `type`.
 * We read the engine UA isn't available here; default to Control+A (matches Linux/Windows
 * headless, the server target) and fall back is unnecessary because typing over a full
 * selection is what `fill` needs and Control+A selects-all in the headless chromium build.
 */
const SELECT_ALL_MODIFIER: KeyInput = "Control";

/**
 * Type `text` into `el`, but insert control characters (newline, tab) as text rather
 * than pressing them: Puppeteer types "\n" as an Enter key press, which submits a form
 * or sends a message part-way through the text.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function typeWithoutControlKeys(page: Page, el: ElementHandle<any>, raw: string): Promise<void> {
  let text = raw;
  if (/[\r\n]/.test(text)) {
    // A line break inserted into a single-line input submits its form: there it becomes
    // a space (as pasting does); in a textarea or contenteditable it stays a newline.
    let multiLine = false;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      multiLine = (await el.evaluate((e: any) => e.tagName === "TEXTAREA" || e.isContentEditable === true)) === true;
    } catch {
      multiLine = false;
    }
    text = multiLine ? text.replace(/\r\n?/g, "\n") : text.replace(/\r\n|\r|\n/g, " ");
  }
  if (!CONTROL_CHARS.test(text)) {
    await el.type(text);
    return;
  }
  let run = "";
  for (const ch of text) {
    if (CONTROL_CHARS.test(ch)) {
      if (run) await el.type(run);
      run = "";
      await page.keyboard.sendCharacter(ch);
    } else run += ch;
  }
  if (run) await el.type(run);
}

/**
 * Wrap a resolved Puppeteer ElementHandle as a backend-neutral DriverHandle. The element
 * generic is left `any` (the package convention for browser-side DOM types — this tsconfig
 * has no "dom" lib, so naming `Element`/`Node` here would not resolve); the methods used
 * (`click`/`type`/`press`/`focus`) exist on every ElementHandle regardless.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function handleFor(page: Page, el: ElementHandle<any>): HumanHandle {
  return {
    // Human-pacer primitives: the element's viewport box, bring it on screen, focus.
    boundingBox: async () => {
      const box = await el.boundingBox();
      if (!box) return box;
      // A wrapped inline element: press its widest line box, not the box spanning the lines.
      let r: { dx: number; dy: number; width: number; height: number } | null = null;
      try {
        r = await el.evaluate(PRESS_RECT);
      } catch {
        r = null;
      }
      return r ? { x: box.x + r.dx, y: box.y + r.dy, width: r.width, height: r.height } : box;
    },
    scrollIntoView: () => el.scrollIntoView(),
    focus: () => el.focus(),
    actionable: (fx: number, fy: number) => el.evaluate(ACTIONABLE_AT, [fx, fy] as [number, number]),
    caretToEnd: () => el.evaluate(CARET_TO_END),
    click: () => el.click(),
    // No native fill in Puppeteer: focus, select the whole value in-page, delete it with
    // a real Backspace (so frameworks see an input event), then type the replacement.
    // A select-all chord was used before; Control+A does not select all on macOS, so
    // the old value survived there.
    fill: async (text: string): Promise<void> => {
      await el.focus();
      let selected = false;
      try {
        selected = (await el.evaluate(SELECT_ALL_IN)) === true;
      } catch {
        selected = false;
      }
      if (selected) await page.keyboard.press("Backspace");
      else {
        await page.keyboard.down(SELECT_ALL_MODIFIER);
        await page.keyboard.press("a" as KeyInput);
        await page.keyboard.up(SELECT_ALL_MODIFIER);
      }
      await typeWithoutControlKeys(page, el, text);
    },
    // Append keystrokes without clearing (parity with Playwright locator.type).
    type: (text: string) => typeWithoutControlKeys(page, el, text),
    pressEnter: () => el.press("Enter"),
    // Puppeteer's equivalent of setInputFiles. Same contract: the element must be
    // an <input type="file">, and it may be hidden.
    setInputFiles: (paths: string[]) => el.uploadFile(...paths),
  };
}

/**
 * Resolve a role+text (or text-only) target by walking the interactive elements in-page,
 * matching the accessible name the SAME way the read_page snapshot computes it, stamping
 * the first match with a one-off marker, and returning that marker's selector. Returns
 * null when nothing matches. Kept as a STRING expression body inside evaluate via a normal
 * function arg — Puppeteer's evaluateOnNewDocument shim (`__name`) is installed by the
 * backend so the named-function rewrite is safe at runtime.
 */
async function resolveByRoleText(
  page: Page,
  role: string | undefined,
  text: string,
): Promise<string | null> {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const selector = await page.evaluate(
    (args: { role?: string; text: string }) => {
      const doc: any = (globalThis as any).document;
      const want = (args.text || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (!want) return null;
      function roleOf(el: any): string {
        const explicit = el.getAttribute("role");
        if (explicit) return explicit;
        const tag = el.tagName.toLowerCase();
        if (tag === "a" && el.hasAttribute("href")) return "link";
        if (tag === "button") return "button";
        if (tag === "select") return "combobox";
        if (tag === "textarea") return "textbox";
        if (tag === "input") {
          const t = (el.getAttribute("type") || "text").toLowerCase();
          if (t === "checkbox") return "checkbox";
          if (t === "radio") return "radio";
          if (t === "button" || t === "submit" || t === "reset" || t === "image") return "button";
          return "textbox";
        }
        if (el.getAttribute("contenteditable") === "true") return "textbox";
        return tag;
      }
      function nameOf(el: any): string {
        const aria = el.getAttribute("aria-label");
        if (aria && aria.trim()) return aria.trim();
        const labelledby = el.getAttribute("aria-labelledby");
        if (labelledby) {
          const parts = labelledby
            .split(/\s+/)
            .map((id: string) => (el.ownerDocument.getElementById(id)?.textContent || "").trim())
            .filter(Boolean);
          if (parts.length) return parts.join(" ");
        }
        const id = el.getAttribute("id");
        if (id) {
          const escaped = String(id).replace(/["\\]/g, "\\$&");
          const lbl = el.ownerDocument.querySelector(`label[for="${escaped}"]`);
          if (lbl && (lbl.textContent || "").trim()) return (lbl.textContent || "").trim();
        }
        const placeholder = el.getAttribute("placeholder");
        if (placeholder && placeholder.trim()) return placeholder.trim();
        const value = el.value;
        const tag = el.tagName.toLowerCase();
        if (
          tag === "input" &&
          ["button", "submit", "reset"].includes((el.getAttribute("type") || "").toLowerCase()) &&
          value
        ) {
          return String(value).trim();
        }
        const t = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (t) return t;
        const title = el.getAttribute("title");
        if (title && title.trim()) return title.trim();
        return "";
      }
      // Clear any data-hc-rt left by a PRIOR resolve call: this resolver stamps exactly one
      // element and returns its `[data-hc-rt="..."]` selector, so a stale marker from an
      // earlier call must not survive — otherwise the selector could match two elements and
      // `page.$` would return the wrong (stale) one in DOM order. We stamp a fresh unique
      // marker below, but wiping first keeps the attribute single-occupant regardless.
      const prior = Array.from(doc.querySelectorAll("[data-hc-rt]")) as any[];
      for (const el of prior) el.removeAttribute("data-hc-rt");
      // role+text restricts to elements of that role; text-only matches any element with
      // matching visible/accessible text (parity with Playwright getByRole / getByText).
      const nodes = Array.from(doc.querySelectorAll("*")) as any[];
      let i = 0;
      for (const el of nodes) {
        if (args.role && roleOf(el) !== args.role) continue;
        const name = nameOf(el).toLowerCase();
        if (!name) continue;
        // getByText/getByRole match on containment (name includes the wanted text).
        if (name === want || name.includes(want)) {
          const marker = `hc-rt-${i}`;
          el.setAttribute("data-hc-rt", marker);
          return `[data-hc-rt="${marker}"]`;
        }
        i++;
      }
      return null;
    },
    { ...(role !== undefined ? { role } : {}), text },
  );
  /* eslint-enable @typescript-eslint/no-explicit-any */
  return selector;
}

/**
 * Adapt a live Puppeteer `Page` to the `DriverPage` surface. Behavior matches the
 * Playwright adapter so the shared loop drives either backend identically; the
 * differences (no fill/locator/getByRole, tab-via-newPage) are encapsulated here.
 */
export function createPuppeteerDriverPage(page: Page): AriaCapablePage {
  let navigationResponse: NavigationResponseInfo | undefined;
  return {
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
      // Puppeteer's waitUntil uses the same lifecycle strings as Playwright
      // ("load"|"domcontentloaded"|"networkidle0"/"networkidle2"). The agent only ever
      // passes load/domcontentloaded/networkidle; map "networkidle" -> "networkidle0".
      const waitUntil = opts.waitUntil === "networkidle" ? "networkidle0" : opts.waitUntil;
      navigationResponse = undefined;
      const response = await page.goto(url, { waitUntil });
      if (response) {
        navigationResponse = {
          status: response.status(),
          contentType: response.headers()["content-type"],
        };
      }
    },
    navigationResponse: () => navigationResponse,
    // Puppeteer tracks network activity outside the page; nothing runs in the page for this.
    waitForNetworkIdle: (timeoutMs: number): Promise<boolean> =>
      page.waitForNetworkIdle({ idleTime: 500, timeout: timeoutMs }).then(() => true, () => false),
    // Puppeteer's page.evaluate accepts a (arg) => T callback plus a serializable arg,
    // same shape as the agent's read_page snapshot. The __name shim is installed by the
    // backend so esbuild's named-function rewrite is safe in-page.
    evaluate<T>(fn: string | ((arg: unknown) => T), arg?: unknown): Promise<T> {
      // Puppeteer types page.evaluate's overloads tightly; the DriverPage contract is
      // intentionally looser (string | fn). Cast at this single boundary, same as the
      // Playwright adapter.
      return page.evaluate(fn as never, arg as never) as Promise<T>;
    },
    async resolve(
      p: { ref?: string; selector?: string; role?: string; text?: string },
      refs: Map<string, { selector: string }>,
    ): Promise<DriverHandle | null> {
      // ref -> selector -> role+text -> text, matching the Playwright adapter precedence.
      if (p.ref) {
        const entry = refs.get(p.ref);
        if (entry) {
          const el = await page.$(entry.selector);
          if (el) return handleFor(page, el);
        }
      }
      if (p.selector) {
        const el = await page.$(p.selector);
        if (el) return handleFor(page, el);
      }
      if (p.text) {
        // role+text and text-only have no Puppeteer query primitive; resolve in-page and
        // re-`$` the stamped selector into a real handle (role undefined => text-only).
        const sel = await resolveByRoleText(page, p.role, p.text);
        if (sel) {
          const el = await page.$(sel);
          if (el) return handleFor(page, el);
        }
      }
      // No resolvable target (or only x/y) -> the loop uses the mouse fallback.
      return null;
    },
    mouseClick(x: number, y: number, button: MouseButton = "left"): Promise<void> {
      // Default "left" path issues the bare two-arg click — byte-for-byte the call the
      // DOM driver always made — so the Puppeteer path stays unchanged. Only a non-left
      // button (vision right/middle click) passes the { button } option; Puppeteer's
      // default button is already "left".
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
    keyDown: (key: string): Promise<void> => page.keyboard.down(key as KeyInput),
    keyUp: (key: string): Promise<void> => page.keyboard.up(key as KeyInput),
    insertText: (text: string): Promise<void> => page.keyboard.sendCharacter(text),
    mouseDoubleClick(x: number, y: number): Promise<void> {
      // count: 2 issues a native double-click (matching the Computer-Use action).
      return page.mouse.click(x, y, { count: 2 });
    },
    async mouseDrag(
      from: { x: number; y: number },
      to: { x: number; y: number },
    ): Promise<void> {
      // Press at the origin, move to the target, release. Puppeteer's mouse is
      // position-stateful: move(from) sets the cursor, down() presses at that point,
      // move(to) drags, up() releases — so drag/pointer handlers see a real path.
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y);
      await page.mouse.up();
    },
    mouseWheel(dx: number, dy: number): Promise<void> {
      // Puppeteer's wheel takes a delta object; map dx/dy onto it.
      return page.mouse.wheel({ deltaX: dx, deltaY: dy });
    },
    keyboardType(text: string): Promise<void> {
      return page.keyboard.type(text);
    },
    async keyboardPress(key: string): Promise<void> {
      // The loop passes Playwright-style keys ("Enter", "Control+A"). Puppeteer's
      // keyboard.press takes a SINGLE KeyInput (no chords), so split a "Mod+Key" chord
      // into down(mod...) / press(key) / up(mod...) to reproduce the chord.
      const parts = key.split("+");
      if (parts.length <= 1) {
        await page.keyboard.press(key as KeyInput);
        return;
      }
      const mods = parts.slice(0, -1) as KeyInput[];
      const last = parts[parts.length - 1] as KeyInput;
      for (const m of mods) await page.keyboard.down(m);
      await page.keyboard.press(last);
      for (const m of [...mods].reverse()) await page.keyboard.up(m);
    },
    async newTab(): Promise<AriaCapablePage> {
      // Keep the context's cookies and prepare proxy auth/fingerprint before navigation.
      const newPage = await newPuppeteerTab(page);
      return createPuppeteerDriverPage(newPage);
    },
    bringToFront(): Promise<void> {
      return page.bringToFront();
    },
    isClosed(): boolean {
      return page.isClosed();
    },
    async screenshotPng(): Promise<Buffer> {
      // encoding:'binary' returns a Buffer (matching Playwright's screenshot Buffer).
      const shot = await page.screenshot({ type: "png", encoding: "binary" });
      return Buffer.from(shot);
    },
  };
}
